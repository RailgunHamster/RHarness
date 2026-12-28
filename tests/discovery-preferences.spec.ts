import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startStandaloneServer } from '../src/server/standalone.ts'
import { KV } from '../src/kv.ts'

const dir = mkdtempSync(join(tmpdir(),'discovery-settings-'))
let server: Awaited<ReturnType<typeof startStandaloneServer>>
const platforms = ['bilibili','xiaohongshu']
const modes = ['recommend','following','search','track','guest']
const extractor=readFileSync(new URL('../native/plugins/Assistant/Social/cards.js',import.meta.url),'utf8')
const pageState=(title:string,innerText:string,readyState='complete')=>{
  const location=new URL('https://www.xiaohongshu.com/search_result?keyword=test')
  const document={title,readyState,body:{innerText},querySelector:()=>null,querySelectorAll:()=>[]}
  return runInNewContext('('+extractor+')("xiaohongshu","track",location.href,false)',{document,location,URL}).state
}
it('recognizes title-only verification and distinguishes optional sign-in prompts from hard login gates',()=>{
  expect(pageState('验证码_哔哩哔哩','','loading')).toBe('verify')
  expect(pageState('验证码教程_哔哩哔哩','')).toBe('unknown')
  expect(pageState('搜索','登录后搜索更多笔记')).toBe('login')
  expect(pageState('搜索','登录后推荐更懂你的笔记')).toBe('guest')
  expect(pageState('搜索','登录后推荐更懂你的笔记 暂无相关结果')).toBe('empty')
})
const request = (path: string, body?: unknown, extra = {}) => fetch(server.url+'/orchestrator/standalone/discovery'+path,{
  method:body === undefined?'GET':'POST',
  headers:{'x-orchestrator-request':'1','content-type':'application/json',...extra},
  body:body === undefined ? undefined : JSON.stringify(body),
})
const config = async () => (await request('/config')).json()
const save = async (sources:unknown) => request('/config',{revision:(await config()).revision,sources})
beforeAll(async()=>{
  vi.stubEnv('RHARNESS_PROACTIVE_DISCOVERY','0')
  writeFileSync(join(dir,'discovery-sources.json'),JSON.stringify({enabled:false,includePersonalAssistant:false,noteFolders:[dir]}))
  server=await startStandaloneServer({stateDir:dir,host:'127.0.0.1',port:0,liveAgents:false})
})
afterAll(async()=>{
  await server?.stop()
  vi.unstubAllEnvs()
  rmSync(dir,{recursive:true,force:true,maxRetries:3})
})

it('reads existing config without enabling any browser access',async()=>{
  const {sources}=await config()
  expect(sources).toMatchObject({enabled:false,web:true,interests:[],exclude:[],tasks:[],includePersonalAssistant:false,noteFolders:[dir]})
  for(const platform of platforms) for(const mode of modes) expect(sources.social[platform][mode]).toBe(false)
  for(const platform of platforms) expect(sources.social[platform].autoGuest).toBe(false)
  expect(sources.social.bilibili.accountBrowser).toBe(false)
})
it('keeps dedicated Bilibili sign-in exclusive to that platform and never accepts a supplied profile path',async()=>{
  const cfg={enabled:false,web:false,social:{bilibili:{accountBrowser:true,profile:'ignored',port:9001}}}
  expect((await save(cfg)).ok).toBe(true)
  const {sources}=await config()
  expect(sources.social.bilibili).toMatchObject({accountBrowser:true,guest:false,autoGuest:false,port:9001})
  expect(sources.social.bilibili.profile).toBeUndefined()
  for(const bad of [{xiaohongshu:{accountBrowser:true}}, {bilibili:{accountBrowser:true,autoGuest:true}},
    {bilibili:{accountBrowser:true,guest:true}}, {bilibili:{accountBrowser:'yes'}}]){
    expect((await save({social:bad})).status).toBe(400)
  }
  expect((await config()).sources).toEqual(sources)
})
it('isolates automatic guest browsing and rejects non-boolean opt-ins',async()=>{
  const cfg={enabled:false,web:false,social:{bilibili:{autoGuest:true,guest:false}}}
  expect((await save(cfg)).ok).toBe(true)
  const {sources}=await config()
  expect(sources.social.bilibili).toMatchObject({autoGuest:true,guest:true,details:false,track:false})
  expect(sources.social.xiaohongshu).toMatchObject({autoGuest:false,guest:false})
  expect((await save({social:{bilibili:{autoGuest:'yes'}}})).status).toBe(400)
  expect((await config()).sources).toEqual(sources)
})
it.each(platforms.flatMap(p=>modes.map(m=>[p,m] as const)))('isolates %s.%s across platforms and modes',async(platform,mode)=>{
  const res=await save({enabled:false,web:false,social:{[platform]:{[mode]:true}}})
  expect(res.status).toBe(200)
  const {sources}=await config()
  expect(sources.web).toBe(false)
  for(const p of platforms) for(const m of modes) expect(sources.social[p][m]).toBe(p===platform && m===mode)
})
it.each([
  {model:'test'},{model:{provider:'codex',model:'tool'}},
  {model:{provider:'provider',model:'test',endpoint:'https://example.test'}},
  {model:{provider:'provider',model:'https://example.test'}},
  {social:{other:{track:true}}},{social:{bilibili:{port:65536}}},{social:{xiaohongshu:{track:1}}},
  {web:'true'},{interests:['token sk-aaaaaaaaaaaaaaa']},{dailyLimit:0},{exclude:[123]},{intervalHours:-1},
  {tasks:[{id:'bad',kind:'keyword',platform:'bilibili',value:'password abc'}]},
  ...platforms.flatMap(platform=>['file:///tmp/file','https://invalid.test/u/123','https://space.bilibili.com.evil.test/123',
    'javascript:alert(1)'].map(value=>({tasks:[{id:'bad',kind:'author',platform,value}]}))),
])('invalid settings leave the previous version intact %#',async bad=>{
  const previous=await config()
  expect((await save({...bad,enabled:false})).status).toBe(400)
  expect(await config()).toEqual(previous)
})
it('normalizes profile links, removes tracking parameters and rejects duplicate IDs',async()=>{
  const tasks=[{id:'b1',platform:'bilibili',kind:'author',value:'https://space.bilibili.com/123456?ref=fixture',once:true},
    {id:'x2',platform:'xiaohongshu',kind:'author',value:'https://www.xiaohongshu.com/user/profile/123456789abcdef123456789?xsec_token=fixture'},
    {id:'x3',platform:'xiaohongshu',kind:'keyword',value:'手冲咖啡',brief:'只看评测，不要广告'}]
  expect((await save({tasks,enabled:false})).status).toBe(200)
  const saved=await config()
  expect(saved.sources.tasks.map((t:{value:string})=>t.value)).toEqual(['123456','123456789abcdef123456789','手冲咖啡'])
  expect((await save({tasks:[...tasks,tasks[0]],enabled:false})).status).toBe(400)
  expect(await config()).toEqual(saved)
})
const observation={id:'watch',platform:'bilibili',kind:'observe',value:'有可复现实测的掌机功耗对比',channels:['search'],brief:'要有对照组',once:true}
it.each([{channels:[]},{channels:['external']},{channels:['author'],author:'not a profile'},
  {queries:['https://example.test']},{depth:'download'},{limit:0},{limit:6},{intervalHours:0},{intervalHours:169},
  {value:'password = foo'},{cover:'yes'},{context:1}])('refuses invalid observation options %#',async fields=>{
  const previous=await config()
  expect((await save({tasks:[{...observation,...fields}]})).status).toBe(400)
  expect(await config()).toEqual(previous)
})
it('keeps semantic goals separate from search phrases and cannot turn missing models into successful recommendations',async()=>{
  const cfg={enabled:false,web:false,social:{bilibili:{track:true,details:true}},tasks:[observation]}
  expect((await save(cfg)).ok).toBe(true)
  const before=await config()
  expect(before.sources.tasks[0]).toMatchObject({...observation,queries:[],depth:'read',cover:false,context:false})
  expect((await request('/trial',{task:observation})).status).toBe(400)
  const submit=await request('/trial',{task:observation,openDetails:true})
  expect(submit.ok).toBe(true)
  const {ticket}=await submit.json()
  expect((await request('/trial',{ticket:'unknown'})).status).toBe(404)
  await vi.waitFor(async()=>{
    expect(await (await request('/trial',{ticket})).json()).toMatchObject({running:false,report:{status:'needsModel'},cards:[]})
  })
  expect(await config()).toEqual(before)
  expect((await request('/run',{})).status).toBe(409)
  expect((await save({...cfg,enabled:true})).ok).toBe(true)
  const started=await request('/run',{})
  expect(await started.json()).toMatchObject({running:true})
  await vi.waitFor(async()=>{
    const current=await (await request('')).json()
    expect(current,JSON.stringify(current)).toMatchObject({running:false,reports:[{status:'needsModel',taskId:'watch'}],candidates:[]})
  },{timeout:4000})
  expect((await config()).completedTasks).toEqual([])
  await save({enabled:false})
})
it('respects browser takeover, unsupported model, local feedback access and daily budget',async()=>{
  server.runtime.store.set(KV.browser.paused,true)
  const cfg={enabled:true,web:false,social:{bilibili:{recommend:true},xiaohongshu:{search:true,following:true}}}
  expect((await save(cfg)).status).toBe(200)
  const run=async()=>{
    expect((await request('/run',{})).status).toBe(202)
    await vi.waitFor(async()=>expect((await (await request('')).json()).running).toBe(false))
    return (await request('')).json()
  }
  const first=await run()
  expect(first.modelUnavailable).toBe(true)
  expect(first.reports.map((r:{status:string})=>r.status)).toEqual(['paused','paused','noTopics'])
  const card={id:'fixture',title:'Demo',sources:['https://example.test'],firstSeenAt:new Date().toISOString(),
    publishedAt:new Date().toISOString(),reason:'test',nextStep:'read'}
  const prior=server.runtime.store.get(KV.discovery.state)!
  expect(first.day).toMatch(/^\d{4}-\d\d-\d\d$/)
  server.runtime.store.set(KV.discovery.state,{...prior,day:first.day,delivered:8,candidates:[card]})
  expect((await (await request('')).json()).delivered).toBe(8)
  const body={id:card.id,action:'dismiss'}
  expect((await request('/feedback',body,{'x-forwarded-for':'192.0.2.4'})).status).toBe(403)
  expect((await request('/feedback',{...body,id:'missing'})).status).toBe(404)
  expect((await request('/feedback',body)).status).toBe(200)
  expect(await run()).toMatchObject({limited:true,reports:[],candidates:[{feedback:'dismiss'}]})
  expect((await request('/feedback',{...body,action:'clear'})).status).toBe(200)
  expect((await (await request('')).json()).candidates[0].feedback).toBeUndefined()
})
