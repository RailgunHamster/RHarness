// Optional integration check. Run after node scripts/build-managed.mjs, with playwright-core and local Chromium installed.
// Network requests from every tab in the throwaway profile are fulfilled from fixtures.
import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'

const temp = mkdtempSync(join(tmpdir(),'rh-social-smoke-'))
const rid = ({win32:'win',darwin:'osx',linux:'linux'})[process.platform]+'-'+process.arch
const bin = join('.artifacts/native/assistant',rid,'RHarness.Assistant'+(process.platform === 'win32'?'.exe':''))
const requests=[]
const model=createHttpServer(async(req,res)=>{
  const chunks=[]
  for await (const chunk of req)chunks.push(chunk)
  const input=JSON.parse(JSON.parse(Buffer.concat(chunks).toString()).messages[1].content)
  requests.push(input)
  const content=JSON.stringify({picks:[{index:0,reason:'Only the benchmark matches the requested filter.'}]})
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({message:{content}}))
})
model.listen(0,'127.0.0.1')
await once(model,'listening')
const child = spawn(bin, ['--discovery'], { windowsHide:true, env:{...process.env, RHARNESS_STATE_DIR:temp,
  RHARNESS_DISCOVERY_MODEL_DISABLED:'0', RHARNESS_PROACTIVE_DISCOVERY:'0',
  RHARNESS_OLLAMA_URL:'http://127.0.0.1:'+model.address().port} })
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
const call = async(method,body={})=>{
  child.stdin.write(JSON.stringify({method:'discovery.'+method,params:{body}})+'\n')
  const reply = JSON.parse((await lines.next()).value)
  assert.ok(!reply.error,JSON.stringify(reply.error))
  return reply.result
}
const portProbe = createServer()
portProbe.listen(0,'127.0.0.1')
await once(portProbe,'listening')
const {port} = portProbe.address()
await new Promise(resolve=>portProbe.close(resolve))
const visits=[]
let profile, challenge = false
try {
  profile = await chromium.launchPersistentContext(join(temp,'browser'),{
    channel:process.env.CHROME_CHANNEL || 'chrome', headless:true,
    serviceWorkers:'block',args:['--remote-debugging-port='+port,'--disable-background-networking']})
  await profile.route('**/*',route=>{
    const url=new URL(route.request().url())
    if (route.request().resourceType()!=='document') return route.abort()
    visits.push(url)
    const bili=url.hostname.endsWith('.bilibili.com')
    const id=String(visits.length).padStart(bili?10:24,'0')
    const href=bili?'https://www.bilibili.com/video/BV'+id:'https://www.xiaohongshu.com/explore/'+id
    const html=challenge?'安全限制 当前网络存在风险':url.pathname.startsWith('/video/')
      ? '<div id="v_desc"><div class="desc-info-text">Battery benchmark 6 hours</div></div>'
      : '<article><a href="'+href+'?xsec_token=fixture"><h3>Rust '+id.slice(-2)+'</h3></a><span class="author">Example</span></article>'
    return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
  })
  const settings=await call('settings')
  const opts={port,recommend:true,following:true,search:true,track:true}
  const sources={...settings.sources,web:false,enabled:true,notify:true,includePersonalAssistant:false,interests:['Rust'],
    dailyLimit:16,social:{bilibili:opts,xiaohongshu:opts},tasks:[
      {id:'author',platform:'bilibili',kind:'author',value:'123456',once:true},
      {id:'keyword',platform:'xiaohongshu',kind:'keyword',value:'定向测试',once:true}]}
  const saved=await call('configure',{revision:settings.revision,sources})
  async function run() {
    await call('run')
    for(let i=0;i<320;i++) {
      const data=await call('status')
      if (!data.running) return data
      await delay(300)
    }
    throw Error('Timed out')
  }
  const data=await run()
  console.log(JSON.stringify(data.reports))
  assert.equal(data.candidates.length,8)
  assert.equal(visits.length,8)
  assert.ok(visits.some(u=>u.hostname==='space.bilibili.com' && u.pathname==='/123456'))
  assert.ok(visits.some(u=>u.searchParams.get('keyword')==='定向测试'))
  assert.ok(!JSON.stringify(data).includes('xsec_token'))
  assert.equal(data.reports.filter(r=>r.completed).length,2)
  const id=data.candidates[0].id
  await call('feedback',{id,action:'save'})
  assert.equal((await call('status')).saved[0].id,id)
  await call('feedback',{id,action:'clear'})
  challenge=true
  const next=await call('configure',{revision:saved.revision,sources:{...sources,social:{bilibili:{port,track:true},xiaohongshu:{port,following:true,track:true}}}})
  const second=await run()
  assert.equal(visits.length,9)
  assert.equal(second.candidates.length,8)
  assert.equal(second.reports.find(r=>r.mode==='following').status,'verify')
  assert.equal(profile.pages().length,1)
  challenge=false
  const directed={...sources, social:{bilibili:{port,track:true,details:true}},tasks:[
    {id:'custom',platform:'bilibili',kind:'keyword',value:'laptop',brief:'Only benchmarks',once:true}]}
  const filtered=await call('configure',{revision:next.revision,sources:directed})
  const pending=await run()
  assert.equal(pending.reports[0].status,'needsModel')
  assert.equal(pending.candidates.length,8)
  const db=new DatabaseSync(join(temp,'orchestrator.sqlite'))
  db.prepare('INSERT INTO kv (key,value) VALUES(?,?)').run('model-profiles-config',JSON.stringify({
    profiles:[{id:'fixture',eval:{defaultModel:{provider:'ollama-local',model:'fixture'}}}]}))
  db.close()
  const matched=await run()
  assert.equal(matched.candidates[0].reason,'Only the benchmark matches the requested filter.')
  assert.equal(requests.length,1)
  assert.equal(requests[0].cards[0].filter,'Only benchmarks')
  assert.equal(requests[0].cards[0].excerpt,'Battery benchmark 6 hours')
  assert.equal(visits.at(-2).searchParams.get('keyword'),'laptop')
  assert.equal(visits.at(-2).href.includes('benchmarks'),false)
  assert.equal(visits.at(-1).search,'')
  assert.equal((await call('settings')).completedTasks.includes('custom'),true)
  await call('configure',{revision:filtered.revision,sources:{...sources,enabled:false}})
  const beforePreview=await call('status')
  const beforeSettings=await call('settings')
  const page=profile.pages()[0]
  await page.route('http://localhost/**',async route=>{
    const url=new URL(route.request().url())
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width"><rh-discovery lang="zh"></rh-discovery>'})
    const method=({'discovery':'status','config':route.request().method()==='POST'?'configure':'settings','preview':'preview','feedback':'feedback'})[url.pathname.split('/').pop()]
    return method?route.fulfill({json:await call(method,route.request().postDataJSON()??{})}):route.abort()
  })
  await page.goto('http://localhost/')
  for(const ext of ['css','js']){
    const content=readFileSync('native/plugins/Assistant/UI/discovery.'+ext,'utf8')
    if(ext==='css')await page.addStyleTag({content})
    else await page.addScriptTag({content})
  }
  await page.locator('rh-discovery > button').click()
  await page.locator('dialog article').first().waitFor({timeout:5000})
  await page.locator('.disc-trial summary').click()
  const count=visits.length
  for(const platform of ['bilibili','xiaohongshu']){
    await page.getByLabel('试搜平台').selectOption(platform)
    await page.getByLabel('试搜关键词').fill('掌机续航')
    await page.getByRole('button',{name:'试搜一次',exact:true}).click()
    const link=page.locator('.disc-trial a')
    await link.waitFor({timeout:10000})
    assert.equal(new URL(await link.getAttribute('href')).hostname,'www.'+platform+'.com')
    assert.equal(visits.at(-1).searchParams.get('keyword'),'掌机续航')
    assert.ok(!String(await link.getAttribute('href')).includes('xsec_token'))
  }
  assert.equal(visits.length,count+2)
  assert.equal(requests.length,1)
  assert.deepEqual(await call('settings'),beforeSettings)
  assert.deepEqual(await call('status'),beforePreview)
  console.log('Both previews returned canonical links, without ranking, saving picks or enabling the schedule')
  for(const width of [1280,390]){
    await page.setViewportSize({width,height:844})
    for(const name of ['精选','定向搜集','平台与兴趣']){
      await page.getByRole('button',{name,exact:true}).first().click({timeout:4000})
      assert.ok(await page.locator('dialog[open]').evaluate(d=>d.scrollWidth<=d.clientWidth+1),name+' overflow')
      await page.screenshot({path:'.artifacts/discovery-'+width+'-'+name+'.png'})
    }
  }
  await page.getByRole('button',{name:'定向搜集',exact:true}).click()
  await page.getByRole('button',{name:'＋ 新建搜集任务'}).click()
  await page.getByLabel('要搜集的内容').last().fill('coffee')
  await page.getByLabel('筛选说明').last().fill('Only comparisons')
  await page.getByRole('button',{name:'保存设置'}).click()
  await page.getByRole('status').filter({hasText:'已保存'}).waitFor({timeout:5000})
  assert.equal((await call('settings')).sources.tasks.at(-1).brief,'Only comparisons')
  console.log('Passed 8 platform modes, one-off replay, verification stop, model filtering, feedback, task editing and 6 responsive views')
} finally {
  model.close()
  child.stdin.end()
  if(child.exitCode===null) await once(child,'close')
  await profile?.close()
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
