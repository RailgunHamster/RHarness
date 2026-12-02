import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'
import type { DiscoveryServices } from '../src/app/proactive-discovery.ts'

it.each([false, true])('persists a conversation-driven candidate with notify=%s', async notify => {
  const dir = mkdtempSync(join(tmpdir(), 'rharness-discovery-'))
  const date = new Date().toISOString()
  const search = vi.fn<DiscoveryServices['search']>(async () => [{
    title: 'Fixture publishes agent integration', url: 'https://fixture.example/news', source: 'test',
    snippet: 'The integration works with existing subscriptions.', publishedAt: date,
  }])
  const model = vi.fn<DiscoveryServices['model']>(async stage => stage === 'interests'
    ? '{"topics":[{"query":"Fixture official integration news","why":"Agent integration for an ongoing project"}]}'
    : '{"picks":[{"index":0,"event":"fixture-agent-integration","evidence":"works with existing subscriptions","reason":"Can reuse the plan","nextStep":"Try with a sample"}]}')
  let server: Awaited<ReturnType<typeof startStandaloneServer>> | undefined
  const start = () => startStandaloneServer({ stateDir: dir, port: 0, host: '127.0.0.1', liveAgents: false, discoveryServices: { model, search } })
  const get = async (path: string) => {
    const res = await fetch(server!.url + '/orchestrator/standalone/' + path, { headers: { 'x-orchestrator-request': '1' } })
    expect(res.status).toBe(200)
    return res.json()
  }
  try {
    vi.stubEnv('RHARNESS_PROACTIVE_DISCOVERY', '0')
    vi.stubEnv('RHARNESS_PROACTIVE_DISCOVERY_NOTIFY', notify ? '1' : '0')
    server = await start()
    expect(await get('discovery')).toMatchObject({ enabled: false, notify: false, candidates: [] })
    server.runtime.store.set(KV.assistant.messages, [{ id: 'chat', at: date, sender: 'operator', text: 'Can my Fixture subscription support agent access?' }])
    const path = join(dir, 'selected.jsonl')
    writeFileSync(path, JSON.stringify({ at: date, role: 'user', text: 'Does the selected agent have a Fixture plugin?' }))
    writeFileSync(join(dir, 'discovery-sources.json'), JSON.stringify({
      includePersonalAssistant: false, platforms: [{ provider: 'cursor', root: dir }],
    }))
    await server.stop()
    server = undefined
    vi.stubEnv('RHARNESS_PROACTIVE_DISCOVERY', '1')
    server = await start()
    await vi.waitFor(async () => expect((await get('discovery')).candidates).toHaveLength(1), { timeout: 4000 })
    const first = await get('discovery')
    expect(first).toMatchObject({ enabled: true, notify })
    expect(model.mock.calls[0]?.[1]).toEqual({ history: ['Does the selected agent have a Fixture plugin?'] })
    expect((await get('clawfeed')).items).toHaveLength(notify ? 1 : 0)
    const visible = (await get('personal-notices')).items.filter((item:{type?:string}) => item.type === 'discovery.news')
    expect(visible).toHaveLength(notify ? 1 : 0)
    expect(server.runtime.store.db.prepare('SELECT count(*) AS n FROM outbox').get()?.n).toBe(0)
    await server.stop()
    server = undefined
    server = await start()
    expect(await get('discovery')).toEqual(first)
    expect((await get('clawfeed')).items).toHaveLength(notify ? 1 : 0)
    expect(search).toHaveBeenCalledTimes(1)
  } finally {
    await server?.stop()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('configures sources on the local node, rejects stale settings and can run without restarting', async () => {
  const stateDir=mkdtempSync(join(tmpdir(),'rh-discovery-settings-'))
  vi.stubEnv('RHARNESS_PROACTIVE_DISCOVERY','0')
  const model=vi.fn<DiscoveryServices['model']>(async ()=>'{"topics":[]}')
  const server=await startStandaloneServer({stateDir,port:0,host:'127.0.0.1',liveAgents:false,discoveryServices:{model,search:async()=>[]}})
  const request = (path:string, data?:unknown, headers:Record<string,string>={})=>fetch(server.url+'/orchestrator/standalone/'+path,{
    method:data===undefined?'GET':'POST',headers:{'x-orchestrator-request':'1','content-type':'application/json',...headers},
    ...(data===undefined?{}:{body:JSON.stringify(data)})})
  try {
    const initial=await (await request('discovery/config')).json()
    expect((await request('discovery/config',undefined,{'x-forwarded-for':'192.0.2.1'})).status).toBe(403)
    const now=new Date().toISOString()
    writeFileSync(join(stateDir,'turn.jsonl'),JSON.stringify({role:'user',at:now,text:'Fixture release notes'}))
    const selected = {provider:'custom',format:'messages',root:stateDir}
    const preview = await (await request('discovery/inspect',selected)).json()
    expect(preview).toMatchObject({provider:'custom',messages:1,unavailable:0})
    expect(JSON.stringify(preview)).not.toContain('Fixture')
    expect((await request('discovery/inspect',selected,{'x-forwarded-for':'192.0.2.1'})).status).toBe(403)
    expect(model).not.toHaveBeenCalled()
    const body={revision:initial.revision,sources:{...initial.sources,enabled:true,notify:false,
      platforms:[{provider:'custom',format:'messages',root:stateDir}],includePersonalAssistant:false}}
    expect((await request('discovery/config',body)).status).toBe(200)
    expect((await request('discovery/config',body)).status).toBe(409)
    expect((await request('discovery/run',{})).status).toBe(202)
    await vi.waitFor(()=>expect(model).toHaveBeenCalledTimes(1))
    expect(model.mock.calls[0]?.[1]).toEqual({history:['Fixture release notes']})
    const latest=await (await request('discovery/config')).json()
    expect((await request('discovery/config',{revision:latest.revision,sources:{...latest.sources,enabled:false}})).status).toBe(200)
    expect((await request('discovery/run',{})).status).toBe(409)
  } finally { await server.stop();vi.unstubAllEnvs();rmSync(stateDir,{recursive:true,force:true}) }
})
