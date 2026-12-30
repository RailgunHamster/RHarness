import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CursorConnector } from '../src/app/federation-cursor.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { existingCoordinator, startTeam } from '../src/server/rteam.ts'
import { ServerCore } from '../src/server/server-core.ts'
import { teamProfile } from '../src/server/server-profile.ts'

const headers = { 'x-orchestrator-request': '1' }
afterEach(() => vi.unstubAllGlobals())

it('checks bridge health without returning configuration or treating desktop access as CLI access', async()=>{
  const {codexBridgeStatus,grokBridgeStatus}=await import('../src/app/desktop-status.ts')
  const home=mkdtempSync(join(tmpdir(),'team-probes-'))
  try {
    const http=vi.fn()
    vi.stubGlobal('fetch',http)
    expect(await codexBridgeStatus('')).toEqual({state:'unsupported'})
    expect(await codexBridgeStatus(home)).toEqual({state:'conflict'})
    const path=join(home,'bridge.json')
    const service='RHarness.CodexBridge'
    writeFileSync(path,JSON.stringify({service,port:4328,path:'/invalid'}))
    expect(await codexBridgeStatus(home)).toEqual({state:'conflict'})
    expect(http).not.toHaveBeenCalled()
    writeFileSync(path,JSON.stringify({service,port:4328,path:'/'+ 'a'.repeat(64)}))
    http.mockRejectedValueOnce(Error('unreachable'))
    expect(await codexBridgeStatus(home)).toEqual({state:'offline'})
    for (const connected of [0,1]) {
      http.mockResolvedValueOnce(Response.json({service,connected,private:'excluded'}))
      expect(await codexBridgeStatus(home)).toEqual({state:connected?'connected':'waiting'})
    }
    expect(grokBridgeStatus([],home,true).state).toBe('disabled')
    writeFileSync(join(home,'.rharness-grok-bridge.enabled'),'')
    expect(grokBridgeStatus([],home,true).state).toBe('waiting')
    const cli=new URL('../scripts/rteam.mjs',import.meta.url)
    const {setupBridges,summarize}=await import(cli.href)
    const install=vi.fn(), confirm=vi.fn(), inspect=vi.fn(async()=>({state:'waiting'}))
    const input={states:{codex:{state:'missing'},grok:{state:'disabled'}},detected:()=>true,interactive:false,install,confirm,inspect}
    expect(await setupBridges(input)).toEqual({codex:'pending',grok:'pending'})
    expect(confirm).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(await setupBridges({...input,selected:['codex','grok']})).toEqual({codex:'enabled',grok:'enabled'})
    expect(await setupBridges({...input,states:{codex:{state:'connected'},grok:{state:'offline'}}})).toEqual({codex:'reused',grok:'repair'})
    expect(install.mock.calls).toEqual([['codex'],['grok']])
    const row={runtime:'cursor',deviceId:'l',available:true,desktopBridge:{state:'connected',send:true}}
    expect(summarize({devices:[{local:true,deviceId:'l'}],runtimes:[row,{...row,deviceId:'peer'}]}))
      .toMatchObject([{runtime:'cursor',send:false,desktop:{state:'connected',send:true}}])
  } finally { rmSync(home,{recursive:true,force:true}) }
})

it('lists Grok Build desktop chats once and reads migrated archives without exposing internal prompts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'grok-desktop-'))
  const base = join(home, '.grok', 'agent-host-daemon')
  const live = 'aaaa0000-1111-2222-3333-444444444444'
  const archived = 'bbbb0000-1111-2222-3333-444444444444'
  const child = 'cccc0000-1111-2222-3333-444444444444'
  const connector = new CursorConnector(home, undefined, () => undefined, () => undefined)
  try {
    for (const id of [live, archived, child, 'task-' + child]) {
      const dir = join(base, 'sessions', id)
      mkdirSync(dir, {recursive:true})
      writeFileSync(join(dir,'meta.json'),JSON.stringify({
        schemaVersion:1, sessionId:id, title:id, workspacePaths:[home], isArchived:id===archived,
        createdAtMs:1000, updatedAtMs:2000, origin:id===live?'host-native':'migrated-from-renderer-cas',
      }))
      writeFileSync(join(dir,'session.sqlite'),'')
    }
    const folder = join(base,'projects','example','agent-transcripts',live)
    mkdirSync(join(folder,'subagents'),{recursive:true})
    writeFileSync(join(folder,'subagents',child+'.jsonl'),'{}')
    writeFileSync(join(folder,live+'.jsonl'),[
      {role:'user',message:{content:[{type:'text',text:'hello'}]}},
      {role:'assistant',message:{content:[{type:'text',text:'partial [RH:DELIVER]'}]}},
      {type:'turn_ended',status:'error'},
    ].map(r=>JSON.stringify(r)).join('\n'))
    const file = join(base,'sessions',archived,'session.sqlite')
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value BLOB)')
      db.prepare('INSERT INTO ItemTable VALUES (?,?)').run('agentHost:sessionManifest',JSON.stringify({
        manifestVersion:2, sessionId:archived, listHeads:{prompt:4},
      }))
      const items = [
        {role:'user',content:'context'},
        {role:'user',content:[{type:'text',text:'context'},{type:'text',text:'<user_query>hello</user_query>'}]},
        {role:'tool',content:[{type:'text',text:'internal'}]},
        {role:'assistant',content:[{type:'text',text:'private',hidden:true},{type:'text',text:'reply'}]},
        {role:'assistant',content:[{type:'text',text:'obsolete'}]},
      ]
      const insert = db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)')
      for (const [i,item] of items.entries()) {
        const ref = Buffer.alloc(32,i+1)
        insert.run('agentHost:prompt:'+String(i).padStart(12,'0'),ref)
        insert.run('agentKv:blob:'+ref.toString('hex'),Buffer.from(JSON.stringify(item)))
      }
    } finally { db.close() }
    const before = readFileSync(file)
    const {sessions} = await connector.index()
    expect(sessions.map(s=>s.id).sort()).toEqual([live,archived])
    expect(sessions.every(s=>s.runtime==='cursor' && s.cwd===home && !s.capabilities?.send)).toBe(true)
    expect(await connector.view(live)).toMatchObject({lastEnd:'failed',delivered:undefined})
    expect((await connector.view(archived)).messages.map(m=>m.text)).toEqual(['hello','reply'])
    expect(readFileSync(file).equals(before)).toBe(true)
    await expect(connector.send(live,'test','test')).rejects.toMatchObject({notSent:true})
  } finally {
    connector.close()
    rmSync(home,{recursive:true,force:true})
  }
})

it('uses the signed-in Agent CLI without requiring an API key or attaching to a desktop session', async () => {
  const home = mkdtempSync(join(tmpdir(),'grok-auth-'))
  const cli = join(home,'agent.cjs')
  const connector = new CursorConnector(home, undefined, () => ({nodeExe:process.execPath,indexJs:cli,version:'qa'}), () => undefined)
  try {
    writeFileSync(cli, "if(process.argv.slice(2).join(' ')==='status --format json') console.log(JSON.stringify({isAuthenticated:true}))")
    expect((await connector.probe()).available).toBe(true)
    expect(connector.capabilities.create).toBe(true)
    await expect(connector.send('desktop','hello','test')).rejects.toMatchObject({notSent:true})
  } finally {
    connector.close()
    rmSync(home,{recursive:true,force:true})
  }
})

it('serves versioned UI bundles and only the companion APK for the active product', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'team-release-'))
  const core = new ServerCore(teamProfile())
  const bundle = join(dir, 'rteam-web.js')
  try {
    writeFileSync(bundle, 'version1')
    mkdirSync(join(dir, 'client-updates'))
    for (const file of ['RHarness.apk','RTeam.apk','RTeam.json','unrelated.txt']) {
      writeFileSync(join(dir, 'client-updates', file), file)
    }
    await core.coordination(bundle)
    const port = await core.listen('127.0.0.1', 0, async (req, res) => {
      if (!await core.route(req, res, new URL(req.url!, 'http://localhost'), true)) res.writeHead(404).end()
    })
    const base = 'http://127.0.0.1:' + port
    const url = base + '/rteam-web.js'
    const head = await fetch(url, { method: 'HEAD' })
    const rev = head.headers.get('x-client-revision')
    expect(rev).toMatch(/^[a-f0-9]{64}$/)
    expect(await (await fetch(base + '/rteam/')).text()).toContain('/rteam-web.js?v=' + rev)
    const version = await fetch(url + '?v=' + rev)
    expect(version.headers.get('cache-control')).toContain('immutable')
    expect(await version.text()).toBe('version1')
    writeFileSync(bundle, 'next version')
    const changed = await fetch(url + '?v=' + rev)
    expect(changed.headers.get('cache-control')).toBe('no-store')
    expect(changed.headers.get('x-client-revision')).not.toBe(rev)
    expect(await changed.text()).toBe('next version')
    const prefix = base + '/client-updates/'
    expect(await (await fetch(prefix + 'RTeam.json')).text()).toBe('RTeam.json')
    const pkg = await fetch(prefix + 'RTeam.apk')
    expect(pkg.headers.get('content-type')).toContain('package-archive')
    expect(await pkg.text()).toBe('RTeam.apk')
    for (const file of ['RHarness.apk','unrelated.txt','RTeam%2f.apk','RTeam.apk.bak']) {
      expect((await fetch(prefix + file)).status).toBe(404)
    }
  } finally {
    await core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('accepts explicit diagnostic reports only, safely retries and never serves the saved JSON', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'team-bug-'))
  const app = await startTeam({ stateDir, port: 0 })
  try {
    const url = app.url + '/orchestrator/standalone/federation/diagnostics/report'
    const payload = { schema: 1, capturedAt: 42, product: 'RTeam', description: 'test', includeText: false,
      client: 'browser', events: [{ at: 40, kind: 'input', data: { length: 7, text: 'private', html: 'private' } }] }
    const request = { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(payload) }
    expect((await fetch(url, { ...request, headers: { 'content-type': 'application/json' } })).status).toBe(403)
    expect((await fetch(url, { ...request, headers: { ...request.headers, origin: 'https://other.invalid' } })).status).toBe(403)
    expect((await fetch(url, { ...request, body: '{}' })).status).toBe(400)
    expect((await fetch(url, { ...request, body: 'x'.repeat(800000) })).status).toBe(413)
    const destination = url.replace(/report$/, 'target')
    expect((await fetch(destination)).status).toBe(403)
    expect(await (await fetch(destination, { headers })).json()).toEqual({ id: 'local', name: '', local: true })
    expect((await fetch(url, { ...request, headers: { ...request.headers, 'x-report-target': 'stale' } })).status).toBe(409)
    const response = await fetch(url, request)
    expect(response.status).toBe(200)
    const { file } = await response.json() as { file: string }
    expect(file).toMatch(/^bug-[0-9a-f]{32}\.json$/)
    expect(await (await fetch(url, request)).json()).toEqual({ file, target: '' })
    const dir = join(stateDir, 'bug-reports')
    expect(readdirSync(dir)).toEqual([file])
    const stored = readFileSync(join(dir, file), 'utf8')
    expect(stored).not.toContain('private')
    expect(JSON.parse(stored)).toMatchObject({ description: 'test', events: [{ data: { length: 7 } }] })
    expect((await fetch(url, { headers })).status).toBe(405)
    expect((await fetch(app.url + '/bug-reports/' + file)).ok).toBe(false)
  } finally {
    await app.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('mounts the same coordinator without unrelated RHarness routes and reuses its listener', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'team-node-'))
  const app = await startTeam({ stateDir, port: 0 })
  try {
    const base = app.url + '/orchestrator/standalone/'
    const status = await fetch(app.url + '/rteam/status')
    expect(await status.json()).toEqual({ product: 'RTeam', protocol: 1, coordinator: true })
    expect(await (await fetch(base + 'server-profile', { headers })).json()).toEqual({
      preset: 'rteam', source: 'distribution', modules: ['coordinator', 'team-web', 'http'],
    })
    expect(await existingCoordinator(Number(new URL(app.url).port))).toBe(app.url + '/rteam/')
    const page = await (await fetch(app.url)).text()
    expect(page).toContain('/rteam-web.js')
    expect(page).not.toContain('/standalone-web.js')
    expect((await fetch(base + 'federation/index')).status).toBe(403)
    expect((await fetch(base + 'federation/index', { headers: { ...headers, origin: 'https://outside.invalid' } })).status).toBe(403)
    for (const route of ['diagnostics', 'assistant/messages', 'storage/peer', 'cluster-update/status']) {
      expect((await fetch(base + route, { headers })).status).toBe(404)
    }
    const path = join(stateDir, 'report.htm')
    writeFileSync(path, '<p>Report</p>')
    const read = base + 'markdown/read?path=' + encodeURIComponent(path)
    expect((await fetch(read)).status).toBe(404)
    expect(await (await fetch(read, { headers })).json()).toMatchObject({ content: '<p>Report</p>' })
    expect((await fetch(read.replace('/read?', '/asset?'), { headers })).status).toBe(415)
  } finally {
    await app.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('reuses RHarness and only falls back when there is no listener', async () => {
  const probe = vi.fn()
  vi.stubGlobal('fetch', probe)
  probe.mockResolvedValueOnce(Response.json({ product: 'RHarness', coordinator: true, protocol: 1 }))
  await expect(existingCoordinator()).resolves.toBe('http://127.0.0.1:4318/rteam/')
  probe.mockResolvedValueOnce(Response.json({ product: 'RHarness', coordinator: false, protocol: 1 }))
  await expect(existingCoordinator()).rejects.toThrow('未启用')
  probe.mockRejectedValueOnce(new Error('timeout'))
  await expect(existingCoordinator()).rejects.toThrow('未启动第二个')
  probe.mockRejectedValueOnce(new Error('no service', { cause: { code: 'ECONNREFUSED' } }))
  await expect(existingCoordinator()).resolves.toBeUndefined()
})
