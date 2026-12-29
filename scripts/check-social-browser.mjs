// Optional integration check. Run after node scripts/build-managed.mjs, with playwright-core and local Chromium installed.
// Network requests from every tab in the throwaway profile are fulfilled from fixtures.
import { chromium } from 'playwright-core'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
let observing=false, forged=false, video=false, audioCalls=0, malformed=false
const media=process.argv.includes('--media')
// With --media --slow-review, cross the old 210s/240s/270s deadlines in real time.
const slowReview=process.argv.includes('--slow-review')
let watchLease=false, beforeVerify, partialChecks=0
function readLease(){
  const db=new DatabaseSync(join(temp,'orchestrator.sqlite'),{readOnly:true})
  try{return JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get('proactive-discovery-run-v1').value)}
  finally{db.close()}
}
const clip=join(temp,'test.webm')
// Each second needs a distinct frame even after a repeat skips the first five shots.
const markers=Array.from({length:12},(_,s)=>
  `drawbox=x=${s*12}:y=20:w=12:h=28:c=yellow:t=fill:enable='between(t,${Math.max(0,s-.15)},${s+.8})'`).join(',')
if(media)execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',`color=c=blue:s=160x90:r=6,${markers}`,'-f','lavfi','-i','sine=frequency=440:sample_rate=16000','-t','12','-c:v','libvpx','-c:a','libopus',clip],{windowsHide:true})
const phases=[]
let citedImage
const framesOnly=()=>malformed==='frameQuote'||malformed==='frameOnly'
const model=createHttpServer(async(req,res)=>{
  const chunks=[]
  for await (const chunk of req)chunks.push(chunk)
  if(req.url==='/asr'){
    const bytes=Buffer.concat(chunks)
    assert.ok(bytes.length>500 && bytes.includes('audio/webm'))
    audioCalls++
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:framesOnly()?'':'语音实测续航六小时'}))
    return
  }
  const packet=JSON.parse(Buffer.concat(chunks).toString())
  const input=JSON.parse(packet.messages[1].content)
  if(observing){
    const phase=packet.messages[0].content.split(' ')[0]
    if(watchLease&&phase==='Judge'){
      beforeVerify=readLease()
      if(slowReview)await delay(119000)
    }
    if(watchLease&&phase==='Verify'){
      const current=readLease()
      assert.equal(current.id,beforeVerify.id)
      assert.equal(current.history,beforeVerify.history)
      assert.ok(current.until>beforeVerify.until)
      if(slowReview){
        await delay(Math.max(0,beforeVerify.until+5000-Date.now()))
        assert.equal(readLease().id,beforeVerify.id)
        assert.ok(readLease().until>Date.now())
      }
      console.log('Verified single renewal at independent frame review, original lease elapsed:',Date.now()>beforeVerify.until)
    }
    phases.push({phase,input,model:packet.model,images:packet.messages[1].images?.length||0})
    let answer
    if(phase==='Generate')answer={queries:malformed==='emptyPlan'?[]:['掌机 功耗','便携设备 测试']}
    if(phase==='Select')answer={indices:input.cards.some(c=>c.title==='我最近折腾的小工具')?[1]:[]}
    if(phase==='Select' && malformed==='feedBatch')answer={indices:input.cards.length===3?[1,0,2]:[]}
    if(phase==='Select' && malformed==='partialReview')answer={indices:[1,2]}
    // Leave the second HTTP response open until the real review timeout cancels it.
    if(phase==='Verify' && malformed==='partialReview' && ++partialChecks===2)return
    if(phase==='Rank'){
      assert.deepEqual(Object.keys(input).sort(),['count','criteria','goal','visualTarget'])
      assert.equal(packet.messages[1].images.length,input.count)
      assert.ok(input.count>2&&input.count<=5)
      answer={indices:[2,0]}
    }
    if(phase==='Verify'){
      assert.deepEqual(Object.keys(input).sort(),['criteria','goal','visualTarget'])
      assert.equal(packet.messages[1].images.length,1)
      assert.equal(packet.messages.length,2)
      const partial=malformed==='possible'||malformed==='nearby'&&phases.at(-2).phase==='Judge'
      const strength=partial?'possible':malformed==='invalidCheck'?'maybe':'clear'
      answer={strength,visible:!partial&&malformed!=='invisible',observation:'独立判断画面中的色块',reason:'描述取自单独的一帧'}
      answer.needsHeight=malformed==='above'||malformed==='profile'
      answer.view=malformed==='above'?'above':'side'
      answer.profile=answer.needsHeight?'侧面上端与底部之间有完整竖线':null
    }
    if(phase==='Judge'){
      const ev=input.cards[0].evidence.find(e=>e.type==='caption')
      answer={picks:[{index:0,evidence:ev?.index??0,quote:forged?'虚构的实验数据':'实测续航六小时',reason:'有续航对比和实测数据'}]}
    }
    if(phase==='Judge' && video && input.cards[0].evidence.some(e=>e.type==='frame')){
      const choice=malformed==='savedFrame'?1:0
      const ev=input.cards[0].evidence.filter(e=>e.type==='frame')[choice]
      if(choice===1){
        citedImage=packet.messages[1].images[choice]
        assert.ok(citedImage && citedImage!==packet.messages[1].images[0],JSON.stringify({
          times:input.cards[0].evidence.filter(e=>e.type==='frame').map(e=>e.second),sizes:packet.messages[1].images.map(i=>i.length)}))
      }
      const prompt=packet.messages[0].content
      assert.ok(prompt.includes('"observation":'))
      assert.equal(prompt.includes('"quote":'),!framesOnly()&&!input.visualTarget)
      if(input.visualTarget)assert.ok(input.cards[0].evidence.every(e=>e.type==='frame'))
      answer={picks:[{index:0,evidence:ev?.index,observation:'纯蓝色的测试画面',reason:'模拟采样判断'}]}
      if(malformed==='frameQuote')answer={picks:[{index:0,evidence:ev.index,quote:'这是文字引用',reason:'不能把引文当作画面'}]}
    }
    if(malformed==='offline' && phase==='Select'){res.writeHead(503).end();return}
    if(phase==='Judge' && malformed==='feedBatch')answer={picks:[]}
    const broken=malformed===true && phase==='Select' || malformed==='retryFrame' && phase==='Judge' &&
      !packet.messages[0].content.includes('previous reply was not valid JSON')
    const content=broken?'Here is a general summary.':JSON.stringify(answer)
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({message:{content}}))
    return
  }
  requests.push(input)
  const content=JSON.stringify({picks:[{index:0,reason:'Only the benchmark matches the requested filter.'}]})
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({message:{content}}))
})
model.listen(0,'127.0.0.1')
await once(model,'listening')
const catalog=join(temp,'model-catalog-cache.json')
const fixture=JSON.stringify({catalogVersion:3,groups:[
  {id:'ollama-local',models:[{id:'test-text'},{id:'test-vision'}]},
  {id:'codex',models:[{id:'tool-model'}]}
]})
writeFileSync(catalog,fixture)
const child = spawn(bin, ['--discovery'], { windowsHide:true, env:{...process.env, RHARNESS_STATE_DIR:temp,
  TEMP:temp, TMP:temp, TMPDIR:temp, LOCALAPPDATA:temp, XDG_DATA_HOME:temp,
  RHARNESS_DISCOVERY_MODEL_DISABLED:'0', RHARNESS_PROACTIVE_DISCOVERY:'0',
  RHARNESS_DISCOVERY_ASR_URL:media?'http://127.0.0.1:'+model.address().port+'/asr':'',
  RHARNESS_OLLAMA_URL:'http://127.0.0.1:'+model.address().port} })
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
const call = async(method,body={})=>{
  child.stdin.write(JSON.stringify({method:method==='tick'?'lifecycle.tick':'discovery.'+method,params:{body}})+'\n')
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
const coverLoads=[]
let profile, challenge = false
try {
  profile = await chromium.launchPersistentContext(join(temp,'browser'),{
    channel:process.env.CHROME_CHANNEL || 'chrome', headless:true,
    serviceWorkers:'block',args:['--remote-debugging-port='+port,'--disable-background-networking',
      '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      '--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows',
      ...(process.argv.includes('--software-video')?['--disable-gpu','--disable-accelerated-video-decode',
        '--disable-accelerated-video-encode','--disable-features=CalculateNativeWinOcclusion','--autoplay-policy=no-user-gesture-required']:[])]})
  // Match the owned headless player's foreground tab. Chromium can indefinitely
  // defer play() in a never-visible tab even when timer throttling is disabled.
  profile.on('page',p=>{
    if(video)p.bringToFront().catch(()=>{})
  })
  const fixtureImage=await profile.pages()[0].evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=320;canvas.height=180
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#047458';ctx.fillRect(0,0,320,180)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  await profile.addCookies([{name:'dummy',value:'test-only',url:'https://i1.hdslb.com',sameSite:'None',secure:true}])
  await profile.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(route.request().resourceType()==='fetch' && url.hostname==='i1.hdslb.com'){
      coverLoads.push({url:url.href,headers:await route.request().allHeaders()})
      if(url.pathname.endsWith('/redirect.jpg'))return route.fulfill({status:302,headers:{location:'https://i1.hdslb.com/bfs/archive/wrong.jpg'}})
      // Playwright supplies permissive CORS on fulfill() when the header is absent.
      const headers=url.pathname.endsWith('/blocked.jpg')?{'access-control-allow-origin':'https://other.invalid'}:{'access-control-allow-origin':'*'}
      const body=Buffer.from(fixtureImage,'base64')
      return route.fulfill({headers,contentType:'image/png',body:url.pathname.endsWith('/large.jpg')?Buffer.concat([body,Buffer.alloc(1048576)]):body})
    }
    if (route.request().resourceType()!=='document') return route.abort()
    visits.push(url)
    const bili=url.hostname.endsWith('.bilibili.com')
    if(observing){
      const single=url.pathname.startsWith('/video/')||url.pathname.startsWith('/explore/')
      const matched=url.pathname.endsWith('2')||malformed==='partialReview'&&url.pathname.endsWith('3')
      const base=bili?'https://www.bilibili.com/video/BV':'https://www.xiaohongshu.com/explore/'
      const photos=malformed==='mosaic'?['a','blocked','b','redirect','large','c','d','e','f','g','h']:null
      const cover=i=>'<img data-src="https://i1.hdslb.com/bfs/archive/'+(photos?.[i]||'example')+'.jpg" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" width="60" height="60">'
      const list=(photos||['掌机续航实测（广告）','我最近折腾的小工具','额外候选']).map((title,i)=>
        '<article>'+cover(i)+'<a href="'+base+String(i+1).padStart(bili?10:24,malformed==='partialReview'?'6':malformed==='feedBatch'?'8':malformed==='savedFrame'?'9':'7')+'?xsec_token=fixture"><h3>'+title+'</h3></a></article>').join('')
      const body=framesOnly()?'<div id="v_desc"><div class="desc-info-text">无字幕的测试片段。</div></div>':malformed==='missingText'?'<div class="video-container"></div>':matched?
        '<div id="v_desc"><div class="desc-info-text">两台设备同场比较。</div></div><div id="detail-desc">两台设备同场比较。</div><div data-subtitle-time="01:23">画质相同，实测续航六小时。</div>':
        '<div id="v_desc"><div class="desc-info-text">厂商标称，尚未测试。</div></div><div id="detail-desc">厂商标称，尚未测试。</div>'
      const player=malformed==='lateLogin'&&matched&&phases.at(-1)?.phase==='Select'?'<script>setTimeout(()=>document.body.append("登录后继续"),900)</script>':
        video&&matched?'<script>setTimeout(()=>{const v=document.createElement("video");v.muted=true;v.src="data:video/webm;base64,'+readFileSync(clip).toString("base64")+'";v.preload="auto";document.body.append(v)},1250)</script>':''
      const html=challenge?'<title>验证码_哔哩哔哩</title>':single?body+player:list
      return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
    }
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
  async function run(trigger='run') {
    await call(trigger)
    for(let i=0;i<(watchLease&&slowReview||malformed==='partialReview'?1650:320);i++) {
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
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width"><style>body{margin:0}rh-discovery{height:100dvh!important}</style><rh-discovery lang="zh"></rh-discovery>'})
    const method=({'discovery':'status','history':'history','frame':'frame','recapture':'recapture','recheck':'recheck','config':route.request().method()==='POST'?'configure':'settings','run':'run','preview':'preview','trial':'trial','feedback':'feedback'})[url.pathname.split('/').pop()]
    return method?route.fulfill({json:await call(method,route.request().postDataJSON()??{})}):route.abort()
  })
  await page.goto('http://localhost/')
  for(const ext of ['css','js']){
    const content=readFileSync('native/plugins/Assistant/UI/discovery.'+ext,'utf8')
    if(ext==='css')await page.addStyleTag({content})
    else await page.addScriptTag({content})
  }
  const goTo=name=>page.locator('.disc-tabs').getByRole('button',{name,exact:true}).click({timeout:4000})
  const remount=()=>page.evaluate(()=>{
    const host=document.createElement('rh-discovery')
    host.lang='zh'
    document.querySelector('rh-discovery').replaceWith(host)
  })
  assert.equal(await page.locator('dialog[open]').count(),0)
  await page.locator('.discovery-page article').first().waitFor({timeout:5000})
  await goTo('设置')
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
  for(const width of [1280,768,390]){
    await page.setViewportSize({width,height:844})
    for(const name of ['精选','发现过程','搜集任务','设置']){
      await page.getByRole('button',{name,exact:true}).first().click({timeout:4000})
      if(name==='发现过程')await page.locator('.disc-explore').waitFor({timeout:4000})
      assert.ok(await page.locator('.discovery-page').evaluate(d=>d.scrollWidth<=d.clientWidth+1),name+' overflow')
      await page.screenshot({path:'.artifacts/discovery-'+width+'-'+name+'.png'})
      assert.equal(await page.locator('.disc-tabs button:visible').count(),4)
      assert.equal(await page.locator('dialog[open]').count(),0)
      assert.equal(await page.locator('.disc-tabs button[aria-pressed=true]').innerText(),name)
    }
  }
  assert.equal(beforeSettings.models.length,2)
  assert.equal(await page.getByLabel('主动发现模型').count(),1)
  const accountMode=page.getByLabel('B 站 浏览器与账号',{exact:true})
  const box=accountMode.locator('xpath=ancestor::details[1]')
  await box.locator('summary').click()
  const originalMode=await accountMode.inputValue()
  await accountMode.selectOption('account')
  assert.ok((await box.locator('.disc-signin code').textContent()).includes(String.raw`%LOCALAPPDATA%\RHarness\Discovery\bilibili`))
  assert.equal(await box.locator('input[type=number]').isVisible(),false)
  assert.equal(await page.getByLabel('小红书 浏览器与账号',{exact:true}).locator('option[value=account]').count(),0)
  await accountMode.selectOption(originalMode)
  await box.locator('summary').click()
  await page.getByLabel('主动发现模型').selectOption(JSON.stringify(['ollama-local','test-vision']))
  await page.getByRole('button',{name:'搜集任务',exact:true}).click()
  await page.getByRole('button',{name:'＋ 新建搜集任务'}).click()
  const watch=page.locator('.disc-platform').filter({has:page.getByLabel('观察目标')}).last()
  assert.ok(await watch.getByLabel('推荐流',{exact:true}).isChecked())
  assert.ok(!await watch.getByLabel('主动检索',{exact:true}).isChecked())
  await watch.getByLabel('推荐流',{exact:true}).uncheck()
  await watch.getByLabel('主动检索',{exact:true}).check()
  await page.getByLabel('观察目标').last().fill('希望找到真实电池寿命的对比')
  await page.getByLabel('筛选说明').last().fill('Only comparisons')
  await page.getByRole('button',{name:'设置模型',exact:true}).click()
  assert.ok(await page.getByLabel('主动发现模型').evaluate(n=>document.activeElement===n))
  await page.getByRole('button',{name:'搜集任务',exact:true}).click()
  assert.equal(await page.getByLabel('观察目标').last().inputValue(),'希望找到真实电池寿命的对比')
  await page.getByRole('button',{name:'保存设置'}).click()
  await page.getByRole('status').filter({hasText:'已保存'}).waitFor({timeout:5000})
  assert.equal((await call('settings')).sources.tasks.at(-1).brief,'Only comparisons')
  console.log('Passed 8 platform modes, one-off replay, verification stop, model filtering, feedback, task editing and 12 responsive views')
  observing=true
  const baseline=await call('settings'),original=await call('status')
  assert.equal(await page.getByLabel('视觉模型角色').count(),0)
  assert.deepEqual(baseline.sources.model,{provider:'ollama-local',model:'test-vision'})
  const checkDb=new DatabaseSync(join(temp,'orchestrator.sqlite'),{readOnly:true})
  assert.deepEqual(JSON.parse(checkDb.prepare('SELECT value FROM kv WHERE key=?').get('model-profiles-config').value),
    {profiles:[{id:'fixture',eval:{defaultModel:{provider:'ollama-local',model:'fixture'}}}]})
  checkDb.close()
  const task={...baseline.sources.tasks.at(-1),context:false,limit:2,cover:true,once:true}
  await page.getByRole('button',{name:'搜集任务',exact:true}).click()
  for(const width of [390,1280]){
    await page.setViewportSize({width,height:844})
    await page.getByLabel('观察目标').last().evaluate(n=>n.closest('.disc-platform').scrollIntoView({block:'start'}))
    await page.locator('.discovery-page').evaluate(d=>d.scrollTop-=55)
    assert.ok(await page.locator('.discovery-page').evaluate(d=>d.scrollWidth<=d.clientWidth+1))
    await page.screenshot({path:'.artifacts/observation-'+width+'.png'})
  }
  const historyBefore=await call('history')
  const start=visits.length
  const trial=async item=>{
    let state=await call('trial',{task:item,openDetails:true})
    // An AV trial can include several page loads, frame sampling and one retry.
    for(let i=0;state.running&&i<(item.depth==='av'?420:120);i++){await delay(200);state=await call('trial',{ticket:state.ticket})}
    assert.ok(state.report,JSON.stringify(state))
    return state
  }
  writeFileSync(catalog,'{}')
  assert.equal((await trial(task)).report.status,'needsModel')
  assert.equal(phases.length,0)
  writeFileSync(catalog,fixture)
  const judged=await trial(task)
  console.log(JSON.stringify(judged.report))
  assert.equal(judged.report.status,'ok')
  assert.equal(judged.report.modelUsed,'ollama-local / test-vision')
  assert.equal(judged.cards.length,1)
  assert.equal(judged.cards[0].title,'我最近折腾的小工具')
  assert.equal(judged.cards[0].proof,'caption')
  assert.equal(judged.cards[0].second,83)
  assert.equal(judged.cards[0].excerpt,'实测续航六小时')
  assert.equal(visits.length,start+3)
  assert.equal(visits[start].searchParams.get('keyword'),'掌机 功耗')
  assert.ok(!JSON.stringify(visits).includes(task.brief))
  assert.deepEqual(phases.map(p=>p.phase),['Generate','Select','Judge'])
  assert.deepEqual(phases.map(p=>p.model),['test-vision','test-vision','test-vision'])
  console.log('One independent multimodal model verified, unchanged profiles, no fallback on missing model')
  assert.equal(phases[1].images,2)
  assert.equal(judged.report.covers,2)
  assert.deepEqual(phases[1].input.coverIndices,[0,1])
  assert.equal(coverLoads.length,2)
  for(const {headers} of coverLoads){
    assert.ok(!headers.cookie && !headers.referer && !headers.authorization)
    assert.equal(headers.origin,'null')
  }
  assert.equal(phases[2].input.cards.length,1)
  assert.ok(!JSON.stringify(judged).includes('xsec_token'))
  assert.deepEqual(await call('settings'),baseline)
  assert.deepEqual(await call('status'),original)
  forged=true
  const rejected=await trial({...task,platform:'xiaohongshu',channels:['recommend']})
  assert.equal(rejected.report.status,'unverified')
  assert.equal(rejected.report.rejection,'quote')
  assert.equal(rejected.cards.length,0)
  assert.equal(visits[start+3].pathname,'/explore')
  forged=false;challenge=true
  const blocked=await trial({...task,channels:['recommend','search']})
  assert.equal(blocked.report.status,'verify')
  assert.equal(visits.length,start+6)
  challenge=false
  const feedStart=visits.length,feedPhase=phases.length
  const feed=await trial({...task,channels:['recommend'],queries:['never-search']})
  assert.equal(feed.report.status,'ok',JSON.stringify(feed.report))
  assert.equal(feed.report.feed,true)
  assert.equal(feed.report.query,undefined)
  assert.equal(feed.report.reviewed,1)
  assert.equal(feed.report.count,3)
  assert.deepEqual(phases.slice(feedPhase).map(x=>x.phase),['Select','Judge'])
  assert.equal(phases[feedPhase].input.cards.length,3)
  assert.equal(feed.report.covers,3)
  assert.deepEqual(visits.slice(feedStart).map(u=>u.hostname),['www.bilibili.com','www.bilibili.com'])
  assert.equal(visits[feedStart].pathname,'/')
  assert.ok(visits[feedStart+1].pathname.endsWith('2'))
  assert.equal(feed.cards[0].channel,'recommend')
  console.log('Verified home-only discovery screens all three cards without generating a query and opens one detail')
  malformed='mosaic'
  const mosaic=await trial({...task,channels:['recommend']})
  assert.equal(mosaic.report.status,'noMatch')
  assert.equal(mosaic.report.covers,8)
  assert.equal(mosaic.report.coverImages,4)
  assert.equal(phases.at(-1).images,4)
  assert.deepEqual(phases.at(-1).input.coverGroups,[[0,2],[5,6],[7,8],[9,10]])
  assert.deepEqual(phases.at(-1).input.coverIndices,[0,2,5,6,7,8,9,10])
  assert.ok(!coverLoads.some(r=>r.url.endsWith('/wrong.jpg')))
  const countLoads=coverLoads.length
  const noCover=await trial({...task,channels:['recommend'],cover:false})
  assert.equal(noCover.report.covers,undefined)
  assert.equal(coverLoads.length,countLoads)
  assert.equal(phases.at(-1).images,0)
  assert.deepEqual(phases.at(-1).input.coverIndices,[])
  console.log('Verified anonymous CORS, disabled covers, failed images, redirect and size limits, 8 covers across 4 indexed sheets')
  malformed=true
  const invalidStart=phases.length
  const invalid=await trial({...task,depth:'quick',queries:['设备'],channels:['search']})
  assert.equal(invalid.report.status,'invalidResponse')
  assert.equal(invalid.report.formatRetry,'screen')
  assert.equal(phases.length-invalidStart,2)
  assert.equal(invalid.cards.length,0)
  assert.equal(invalid.report.visionUnavailable,undefined)
  malformed='offline'
  const unavailable=await trial({...task,depth:'quick',cover:false,queries:['设备'],channels:['search']})
  assert.equal(unavailable.report.status,'modelFailed')
  assert.equal(unavailable.report.stage,'screen')
  assert.equal(unavailable.cards.length,0)
  malformed=false
  if(media){
    video=true
    const at=visits.length
    const deep=await trial({...task,depth:'av'})
    console.log('Sampled',deep.report)
    assert.equal(deep.report.status,'ok',JSON.stringify(deep.report))
    assert.equal(deep.report.frames,3)
    assert.equal(deep.report.speech,1)
    assert.equal(audioCalls,1)
    assert.equal(deep.report.sampledFrames,3)
    assert.equal(visits.length-at,4)
    assert.ok(visits.at(-1).pathname.endsWith('2'))
    assert.equal(phases.at(-1).phase,'Verify')
    assert.equal(deep.cards[0].strength,'clear')
    assert.equal(deep.cards[0].excerpt,'独立判断画面中的色块')
    const joint=phases.at(-2)
    assert.equal(joint.phase,'Judge')
    assert.equal(joint.images,3)
    assert.equal(joint.model,'test-vision')
    assert.ok(phases.every(p=>p.model==='test-vision'))
    assert.ok(!JSON.stringify(deep).includes('/9j/'))
    const evidence=joint.input.cards[0].evidence
    assert.ok(['caption','speech','frame'].every(kind=>evidence.some(e=>e.type===kind)))
    assert.equal(deep.cards[0].proof,'frame')
    assert.equal(deep.cards[0].second,evidence.find(e=>e.type==='frame').second)
    console.log('Verified direct multimodal judgement with caption, transcript and 3 frames in one request')
    video=false
    malformed='lateLogin'
    const gated=await trial({...task,depth:'av'})
    assert.equal(gated.report.status,'login',JSON.stringify(gated.report))
    assert.equal(gated.report.stage,'media')
    assert.equal(gated.cards.length,0)
    assert.equal(audioCalls,1)
    malformed=false
    console.log('Verified delayed login stops sampling without publishing a pick')
    video=true
    malformed='retryFrame'
    const beforeRetry=visits.length
    const retried=await trial({...task,depth:'av'})
    assert.equal(retried.report.status,'ok',JSON.stringify(retried.report))
    assert.equal(retried.report.formatRetry,'judge')
    assert.equal(retried.report.frames,3)
    assert.equal(visits.length-beforeRetry,4)
    assert.deepEqual(phases.slice(-3).map(p=>[p.phase,p.images]),[['Judge',3],['Judge',3],['Verify',1]])
    assert.deepEqual(phases.at(-3).input,phases.at(-2).input)
    assert.ok(!JSON.stringify(retried).includes('general summary'))
    console.log('Verified a single format retry with the same video evidence and no repeated media access')
    malformed='frameQuote'
    const wrong=await trial({...task,depth:'av'})
    assert.equal(wrong.report.status,'unverified')
    assert.equal(wrong.report.rejection,'observation')
    assert.equal(wrong.cards.length,0)
    assert.ok(!JSON.stringify(wrong).includes('这是文字引用'))
    malformed='frameOnly'
    const visual=await trial({...task,depth:'av'})
    assert.equal(visual.report.status,'ok',JSON.stringify(visual.report))
    assert.equal(visual.report.captions,0)
    assert.equal(visual.report.speech,0)
    assert.equal(visual.report.frames,3)
    assert.equal(visual.cards[0].proof,'frame')
    const required={...task,depth:'av',visualTarget:'可辨认的色块'}
    for(const type of ['invisible','invalidCheck','possible','nearby']){
      malformed=type
      const start=visits.length, asr=audioCalls
      const result=await trial(required)
      assert.equal(phases.at(-1).input.visualTarget,required.visualTarget)
      const nearby=['possible','nearby'].includes(type)
      assert.equal(visits.length-start,nearby?5:4,JSON.stringify(result.report))
      assert.equal(audioCalls-asr,1)
      assert.equal(result.report.status,type==='nearby'?'ok':type==='invalidCheck'?'unverified':'noEvidence',JSON.stringify(result.report))
      if(nearby){
        assert.equal(result.report.extraFrames,1)
        assert.equal(result.report.frameChecks,2)
      }
      if(type==='nearby')assert.equal(result.cards[0].second,3)
      else assert.deepEqual(result.cards,[])
      if(type==='possible')assert.equal(result.report.possible,1)
      if(type==='invisible')assert.equal(result.report.unconfirmed,1)
    }
    video=false
    const noVideo=await trial(required)
    assert.equal(noVideo.report.status,'noEvidence',JSON.stringify(noVideo.report))
    assert.deepEqual(noVideo.cards,[])
    console.log('Verified blind checks, missing visuals despite captions, ambiguous evidence, bounded resampling and updated timestamp')
    malformed=false
    console.log('Verified frame-only schema, rejected misplaced quotes and retained no rejected model text')
  }
  assert.deepEqual(await call('history'),historyBefore)
  const one=await call('configure',{revision:baseline.revision,sources:{...baseline.sources,enabled:true,web:false,notify:true,sharePicks:true,
    social:{bilibili:{port,track:true,details:true}},tasks:[task]}})
  const finished=await run('tick')
  assert.equal(finished.reports[0].status,'ok')
  assert.equal(finished.candidates[0].share,true)
  const trace=(await call('history')).run
  assert.equal(trace.status,'ok')
  assert.equal(trace.items.length,3)
  assert.equal(trace.items.filter(x=>x.read).length,2)
  assert.equal(trace.items.filter(x=>x.outcome==='limit').length,1)
  assert.equal(trace.items.filter(x=>x.outcome==='screenedOut').length,1)
  assert.equal(trace.items.filter(x=>x.passed&&x.matched&&x.stored&&x.notice&&x.second===83).length,1)
  assert.equal(trace.stored,1)
  assert.equal(trace.covers,2)
  assert.equal(trace.items.filter(x=>x.withCover).length,2)
  assert.equal(trace.notices,1)
  assert.deepEqual(trace.steps.map(x=>x.key),['plan','collect','read','screen','judge','store','notify'])
  assert.ok(trace.steps.every(x=>x.until>=x.at))
  assert.ok(!/xsec_token|\/9j\/|data:image/.test(JSON.stringify(trace)))
  await page.getByRole('button',{name:'发现过程',exact:true}).click()
  const historyView=page.locator('.disc-history')
  // The previous round stays visible until the requested history has arrived.
  await page.waitForFunction(id=>document.querySelector('.disc-history')?.dataset.run===id,trace.id,{timeout:5000})
  await historyView.locator('.disc-mosaic button').first().waitFor({timeout:5000})
  assert.equal(await historyView.locator('.disc-mosaic button').count(),3)
  assert.match(await historyView.locator('.disc-inspector').innerText(),/带图初筛/)
  assert.ok(trace.items.every(x=>x.thumbnail==='https://i1.hdslb.com/bfs/archive/example.jpg'))
  await historyView.locator('.disc-tree').getByRole('button',{name:/初筛未通过/}).first().click()
  assert.equal(await historyView.locator('.disc-mosaic button').count(),1)
  for(const width of [1280,768,390,320]){
    await page.setViewportSize({width,height:860})
    assert.ok(await page.locator('.discovery-page').evaluate(d=>d.clientWidth===innerWidth && d.clientHeight===innerHeight && d.scrollWidth<=innerWidth+1))
    if(width===390){
      await historyView.getByLabel('选择分支').selectOption('all')
      await historyView.locator('.disc-mosaic button').first().click()
      await historyView.locator('.disc-inspector-back').click()
    }
    await page.screenshot({path:'.artifacts/discovery-tree-'+width+'.png'})
  }
  await page.setViewportSize({width:1280,height:844})
  await historyView.getByRole('button',{name:'时间线',exact:true}).click()
  await historyView.locator('[data-track="store"] .disc-preview summary').first().click({timeout:5000})
  assert.ok((await historyView.innerText()).includes('实测续航六小时'))
  assert.ok((await historyView.locator('.disc-preview[open] a').first().getAttribute('href')).includes('t=83'))
  assert.equal(await historyView.locator('iframe').count(),0)
  await page.route('https://player.bilibili.com/**',route=>route.fulfill({contentType:'text/html',body:'<p>Preview</p>'}))
  await historyView.getByRole('button',{name:'预览视频',exact:true}).first().click({timeout:4000})
  assert.match(await historyView.locator('iframe').getAttribute('src'),/^https:\/\/player\.bilibili\.com\/player\.html\?autoplay=0&bvid=BV\w+&t=83$/)
  await historyView.getByRole('button',{name:'关闭预览',exact:true}).first().click()
  assert.equal(await historyView.locator('iframe').count(),0)
  await historyView.locator('[data-track="screen"]>summary').click()
  await historyView.locator('[data-track="collect"]>summary').click()
  for(const width of [1280,768,390,320]){
    await page.setViewportSize({width,height:900})
    assert.ok(await page.locator('.discovery-page').evaluate(d=>{d.scrollTop=0;return d.scrollWidth<=d.clientWidth+1}),'timeline overflow '+width)
    await page.screenshot({path:'.artifacts/discovery-history-'+width+'.png'})
  }
  await page.setViewportSize({width:1280,height:844})
  await goTo('精选')
  await page.getByRole('button',{name:'搜集任务',exact:true}).click()
  console.log('Verified run timeline, per-card outcomes, temporal source link, trial isolation and four screen widths')
  assert.equal(finished.noticesAvailable,true)
  const pick=finished.candidates[0].id
  function notices(){
    const db=new DatabaseSync(join(temp,'orchestrator.sqlite'),{readOnly:true})
    try{return JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get('clawfeed-plugin-notifications').value)
      .filter(n=>n.id===pick).length}
    finally{db.close()}
  }
  assert.equal(notices(),1)
  assert.deepEqual((await call('settings')).completedTasks,[task.id])
  const done=visits.length
  await run()
  assert.equal(visits.length,done)
  await call('configure',{revision:one.revision,sources:{...baseline.sources,enabled:false}})
  await page.getByRole('button',{name:'试判一次',exact:true}).click()
  const answer=page.locator('.disc-watch[aria-live]')
  await answer.locator('a').waitFor({timeout:16000})
  assert.ok((await answer.innerText()).includes('1:23'))
  assert.ok((await answer.locator('a').getAttribute('href')).endsWith('?t=83'))
  assert.equal((await call('settings')).enabled,false)
  console.log('Passed semantic review, covers, precise subtitles, evidence rejection, opt-in detail budget, trial isolation and one-off scheduling')
  const countBefore=phases.length
  const offline=createHttpServer((_req,res)=>res.writeHead(404).end())
  offline.listen(0,'127.0.0.1')
  await once(offline,'listening')
  try {
    const cfg=await call('settings')
    const otherPort=offline.address().port
    cfg.sources.social.bilibili.port=otherPort
    const saved=await call('configure',{revision:cfg.revision,sources:cfg.sources})
    await remount()
    await page.getByRole('button',{name:'搜集任务',exact:true}).click()
    await page.getByRole('button',{name:'试判一次',exact:true}).click()
    const fix=page.getByRole('button',{name:'检查浏览器设置'})
    await fix.waitFor({timeout:10000})
    assert.ok((await answer.innerText()).includes(String(otherPort)))
    await fix.click()
    assert.equal(await page.locator('.discovery-page :focus').inputValue(),String(otherPort))
    assert.equal(phases.length,countBefore)
    assert.equal((await call('settings')).revision,saved.revision)
    console.log('Offline browser detected before model calls, both settings shortcuts verified')
  } finally {offline.close()}
  await page.locator('rh-discovery').evaluate(host=>{host.hidden=true})
  const cfg=await call('settings')
  const recurring=await call('configure',{revision:cfg.revision,sources:{...one.sources,
    tasks:[{...task,once:false,intervalHours:12}]}})
  const scheduled=await run('tick')
  assert.equal(scheduled.reports[0].status,'noMatch')
  assert.equal(scheduled.reports[0].nextAt-scheduled.reports[0].checkedAt,12*3600_000)
  assert.equal(scheduled.nextAt,scheduled.reports[0].nextAt)
  assert.equal(scheduled.reports[0].count,2)
  assert.deepEqual((await call('history',{id:trace.id})).run,trace)
  assert.equal((await call('history')).run.stored,0)
  const prior=visits.length
  await run('tick')
  assert.equal(visits.length,prior)
  await page.evaluate(()=>{window.refreshes=0;document.addEventListener('rh-discovery-updated',()=>window.refreshes++)})
  await remount()
  await goTo('精选')
  await page.getByRole('button',{name:'立即查找',exact:true}).click()
  await page.locator('.disc-status').getByText('正在查找…').waitFor({timeout:8000})
  await page.getByRole('button',{name:'查看过程',exact:true}).click()
  await historyView.getByRole('button',{name:'时间线',exact:true}).click()
  await historyView.locator('.disc-step[data-state="active"]').first().waitFor({timeout:5000})
  await goTo('精选')
  await page.getByRole('button',{name:'搜集任务',exact:true}).click()
  await page.getByLabel('观察目标').last().fill('尚未保存的编辑')
  await goTo('发现过程')
  await page.locator('rh-discovery').evaluate(host=>{host.hidden=true;host.hidden=false})
  await goTo('搜集任务')
  await page.waitForFunction(()=>window.refreshes>0,null,{timeout:25000})
  assert.equal(await page.getByLabel('观察目标').last().inputValue(),'尚未保存的编辑')
  assert.equal(visits.length,prior+3)
  assert.equal(notices(),1)
  assert.equal((await call('settings')).revision,recurring.revision)
  assert.equal((await call('status')).candidates.filter(c=>c.id===pick).length,1)
  console.log('Verified automatic tick, manual early run, deduplication, one shared notice, completion refresh and preserved edits')
  malformed='missingText'
  const insufficient=await run()
  assert.equal(insufficient.reports[0].status,'noEvidence')
  assert.equal(insufficient.reports[0].nextAt-insufficient.reports[0].checkedAt,12*3600_000)
  assert.equal(notices(),1)
  console.log('Verified missing evidence respects the configured interval without extra notices')
  malformed='feedBatch'
  const feedConfig=await call('configure',{revision:recurring.revision,sources:{...recurring.sources,
    tasks:[{...task,channels:['recommend'],once:false,queries:['ignored']}]}})
  const feedAt=visits.length
  const firstFeed=await run()
  assert.equal(firstFeed.reports[0].status,'noMatch')
  const tree=(await call('history')).run
  assert.ok(tree.feed && !tree.query)
  assert.deepEqual(tree.steps.map(s=>s.key),['plan','collect','screen','read','judge','store','notify'])
  assert.equal(tree.items.filter(x=>x.read).length,2)
  assert.equal(tree.items.filter(x=>x.outcome==='limit'&&x.passed&&!x.read).length,1)
  assert.ok(tree.items.every(x=>x.source==='recommend'))
  const nextFeed=await run()
  assert.equal(nextFeed.reports[0].count,1)
  assert.equal(nextFeed.reports[0].reviewed,0)
  assert.equal((await call('history')).run.seen,2)
  assert.equal(visits.length,feedAt+4)
  assert.ok(visits.slice(feedAt).every(u=>u.hostname==='www.bilibili.com'&&!u.search))
  await call('configure',{revision:feedConfig.revision,sources:recurring.sources})
  console.log('Verified feed ranking before the detail limit, skipping recently read items and no search fallback')
  // Simulate an abandoned lease and a full index without making 30 extra searches.
  const records=new DatabaseSync(join(temp,'orchestrator.sqlite'))
  try {
    const key='discovery-history-v1'
    const put=records.prepare('INSERT OR REPLACE INTO kv (key,value) VALUES (?,?)')
    const entries=Array.from({length:30},(_,i)=>({id:'run'+i,startedAt:100-i,...(i?{endedAt:101-i,status:'ok'}:{})}))
    put.run(key,JSON.stringify(entries))
    for(const x of entries)put.run(key+'/'+x.id,JSON.stringify(x))
    assert.equal((await call('history')).run.status,'interrupted')
    // An older run can have a timeout without a stage in its index, and the
    // last two timeline steps always concern storage and notifications.
    entries[1].status='timeout'
    put.run(key,JSON.stringify(entries))
    put.run(key+'/run1',JSON.stringify({...entries[1],feed:true,sampledFrames:3,stored:0,
      items:[{title:'测试视频',passed:true,read:true,seconds:[11,58,98]}],
      steps:[{key:'verifyFrame',at:110000,until:204200},{key:'store',at:204200,until:204210},{key:'notify',at:204210,until:204220}]}))
    await remount()
    await goTo('发现过程')
    await historyView.getByLabel('选择发现轮次').selectOption('run1',{timeout:10000})
    const timeoutMessage='画面复核超时 · 该阶段用时 94 秒 · 已取 3 帧 · 本轮未存入精选'
    await historyView.getByText(timeoutMessage,{exact:true}).waitFor({timeout:10000})
    await historyView.getByRole('button',{name:'时间线',exact:true}).click()
    await historyView.locator('.disc-log-view').getByText(timeoutMessage,{exact:true}).waitFor({timeout:10000})
    await goTo('精选')
    console.log('Verified stage-specific timeout in branches and timeline for older discovery records')
    malformed='emptyPlan'
    await run()
    const retained=await call('history')
    assert.equal(retained.runs.length,30)
    assert.equal(retained.runs.at(-1).id,'run28')
    assert.equal(records.prepare('SELECT value FROM kv WHERE key=?').get(key+'/run29'),undefined)
    assert.equal((await call('history',{id:'run0'})).run.status,'interrupted')
    console.log('Verified interrupted runs and bounded 30-run retention')
  }finally{records.close()}
  if(media){
    await page.locator('rh-discovery').evaluate(host=>{host.hidden=true})
    const db=new DatabaseSync(join(temp,'orchestrator.sqlite'))
    const cache='discovery-frames-v1'
    const rows=()=>db.prepare('SELECT key FROM kv WHERE key LIKE ?').all(cache+'/%')
    try{
      assert.equal(rows().length,0,'trials, rejected picks and caption matches must not persist frames')
      const settings=await call('settings')
      video=true
      malformed='savedFrame'
      const av=await call('configure',{revision:settings.revision,sources:{...recurring.sources,tasks:[{...task,depth:'av',once:false}]}})
      watchLease=true
      const picked=await run()
      watchLease=false
      const card=picked.candidates.find(x=>x.proof==='frame')
      assert.ok(card?.frameId,JSON.stringify(picked.reports))
      const history=await call('history')
      const hit=history.run.items.find(x=>x.stored)
      assert.equal(card.frameKind,'matched')
      assert.equal(card.second,hit.seconds[1])
      assert.equal(hit.frameId,card.frameId)
      assert.equal(hit.checks[0].strength,'clear')
      assert.equal(history.run.frameChecks,1)
      assert.equal(history.run.clear,1)
      assert.equal(hit.checks[0].second,card.second)
      assert.equal(history.run.items.filter(x=>x.frameId).length,1)
      assert.equal(rows().length,1)
      assert.ok(!/\/9j\/|data:image/.test(JSON.stringify({picked,history})))
      const frame=await call('frame',{id:card.frameId})
      assert.ok(citedImage?.length>100 && frame.image===citedImage)
      const before=visits.length,judgements=phases.length,asr=audioCalls
      await remount()
      await goTo('精选')
      const thumb=page.locator('.disc-picks .disc-frame img').first()
      await thumb.waitFor({timeout:7000})
      assert.ok(await thumb.evaluate(i=>i.complete && i.naturalWidth>0))
      await thumb.click()
      await page.locator('.disc-zoom[open] img').waitFor()
      assert.ok(await page.locator('rh-discovery').evaluate(host=>host.dismissPreview()))
      await goTo('发现过程')
      await historyView.locator('.disc-inspector .disc-frame img').waitFor()
      await historyView.locator('.disc-frame-tile img').waitFor()
      await historyView.getByRole('button',{name:'时间线',exact:true}).click()
      await historyView.locator('[data-track="store"] .disc-preview summary').first().click()
      await historyView.locator('[data-track="store"] .disc-frame img').first().waitFor()
      assert.equal(visits.length,before)
      assert.equal(await page.locator('iframe').count(),0)
      db.prepare('DELETE FROM kv WHERE key IN (?,?)').run(cache,cache+'/'+card.frameId)
      await remount()
      await goTo('精选')
      await page.getByRole('button',{name:/补取截图/}).click({timeout:5000})
      await thumb.waitFor({timeout:45000})
      const restored=(await call('status')).candidates.find(x=>x.frameId===card.frameId)
      assert.equal(restored.frameKind,'recovered')
      assert.equal(restored.second,card.second)
      assert.equal((await call('history')).run.items.find(x=>x.stored).frameKind,'recovered')
      assert.equal(visits.length,before+1)
      assert.equal(phases.length,judgements)
      assert.equal(audioCalls,asr)
      malformed='invisible'
      await page.getByRole('button',{name:/复核截图/}).click({timeout:5000})
      await page.getByRole('button',{name:'待复核 1'}).click({timeout:8000})
      await page.locator('.disc-picks article').getByText(/无法确认/).first().waitFor({timeout:3000})
      const held=await call('status')
      assert.equal(held.pendingReview[0].frameId,card.frameId)
      assert.equal(held.pendingReview[0].strength,'unconfirmed')
      assert.ok(!held.candidates.some(x=>x.id===card.id))
      assert.equal((await call('history')).run.items.find(x=>x.stored).strength,'clear')
      malformed='savedFrame'
      await page.getByRole('button',{name:/复核截图/}).click({timeout:5000})
      await page.locator('.disc-picks article').getByText(/明确可见/).first().waitFor({timeout:8000})
      assert.equal((await call('status')).pendingReview.length,0)
      assert.equal(visits.length,before+1)
      assert.equal(audioCalls,asr)
      assert.equal(phases.length,judgements+2)
      await call('feedback',{id:card.id,action:'save'})
      const recheck=async(scope)=>{
        let job=await call('recheck',{id:card.frameId,scope,url:'https://example.invalid/never',second:400})
        for(let i=0;i<240&&job.running;i++){await delay(250);job=await call('recheck',{ticket:job.ticket})}
        assert.equal(job.status,'ok')
      }
      malformed='above'
      await recheck('video')
      assert.equal(visits.at(-1).href,card.sources[0])
      const unchanged=(await call('status')).candidates.find(c=>c.id===card.id)
      assert.equal(unchanged.videoReview.outcome,'possible')
      assert.deepEqual(unchanged.videoReview.seconds.slice(0,2),[card.second-2,card.second+2])
      assert.ok(unchanged.videoReview.checks.every(check=>check.strength==='possible'))
      assert.equal(unchanged.videoReview.checks.length,2)
      assert.equal(unchanged.frameId,card.frameId)
      assert.equal(unchanged.strength,'clear')
      malformed='invisible'
      await recheck('frame')
      assert.equal((await call('status')).pendingReview[0].id,card.id)
      await remount()
      await goTo('精选')
      await page.getByRole('button',{name:'待复核 1'}).click({timeout:9000})
      malformed='profile'
      await page.getByRole('button',{name:'补帧复核',exact:true}).click({timeout:6000})
      await page.locator('.disc-picks article').getByText(/补帧复核 · 明确可见/).first().waitFor({timeout:50000})
      const reviewed=await call('status'),updated=reviewed.candidates.find(c=>c.id===card.id)
      assert.deepEqual(phases.slice(-2).map(p=>p.phase),['Rank','Verify'])
      assert.equal(reviewed.pendingReview.length,0)
      assert.equal(updated.videoReview.from,card.second)
      assert.ok(updated.videoReview.seconds.every(s=>s!==card.second&&!unchanged.videoReview.seconds.includes(s)))
      assert.equal(updated.excerpt,'侧面上端与底部之间有完整竖线')
      assert.equal(updated.second,updated.videoReview.seconds[2])
      assert.equal(updated.second,updated.videoReview.checks[0].second)
      assert.equal(updated.firstSeenAt,card.firstSeenAt)
      assert.equal(updated.feedback,'save')
      assert.equal(reviewed.saved.find(v=>v.id===card.id).frameId,updated.frameId)
      assert.notEqual(updated.frameId,card.frameId)
      assert.equal(reviewed.nextAt,picked.nextAt)
      assert.equal(reviewed.delivered,picked.delivered)
      assert.equal((await call('history')).run.items.find(x=>x.stored).frameId,card.frameId)
      assert.notEqual((await call('frame',{id:updated.frameId})).image,(await call('frame',{id:card.frameId})).image)
      assert.equal(rows().length,2)
      assert.equal(visits.length,before+3)
      assert.equal(audioCalls,asr)
      console.log('Verified video recheck, blind alternate frames, exact new image/time, pending promotion, feedback, original history and schedule')
      if(process.argv.includes('--partial-review')){
        malformed='partialReview'
        const before=await call('status')
        const config=await call('configure',{revision:av.revision,sources:{...av.sources,
          tasks:[{...task,depth:'av',channels:['recommend'],visualTarget:'可辨认的色块',once:false}]}})
        const partial=await run()
        const result=(await call('history')).run
        assert.equal(partialChecks,2)
        assert.equal(result.status,'timeout')
        assert.equal(result.stage,'verifyFrame')
        assert.equal(result.stored,1)
        assert.equal(result.notices,1)
        assert.equal(partial.delivered,before.delivered+1)
        assert.equal(partial.reports[0].accepted,1)
        assert.equal(result.items.filter(x=>x.stored&&x.frameId&&x.strength==='clear').length,1)
        assert.equal(result.items.filter(x=>x.outcome==='reviewTimeout'&&!x.stored&&!x.notice&&!x.frameId).length,1)
        assert.equal(result.nextAt-result.startedAt,30*60000)
        await call('configure',{revision:config.revision,sources:av.sources})
        console.log('PASS real verification timeout saves only the first verified frame, with one notice and one budget charge')
      }
      await call('configure',{revision:av.revision,sources:recurring.sources})
      video=false
      console.log('Verified stored cited frame, picks, enlargement, inspector, grid, timeline and recovery without model or audio')
    }finally{db.close()}
  }
  if(process.argv.includes('--guest')){
    await page.locator('rh-discovery').evaluate(host=>{host.hidden=true})
    malformed='emptyPlan'
    await call('configure',{revision:recurring.revision,sources:{...recurring.sources,enabled:false,
      social:{bilibili:{autoGuest:true,details:true,port:1024}}}})
    // An empty plan lets the plugin exercise the actual browser lifecycle without visiting a site.
    const before=visits.length
    const guest=await trial({...task,queries:[],channels:['search']})
    assert.equal(guest.report.status,'needsQuery')
    assert.equal(guest.report.stage,'plan')
    assert.equal(visits.length,before)
    assert.deepEqual(readdirSync(temp).filter(n=>n.startsWith('rh-discovery-')),[])
    assert.ok(!page.isClosed())
    console.log('Verified automatic guest startup, profile cleanup and isolation from the existing browser')
    if(process.platform==='win32'){
      const cfg=await call('settings')
      await call('configure',{revision:cfg.revision,sources:{...cfg.sources,
        social:{bilibili:{accountBrowser:true,port,details:true}}}})
      const check=()=>trial({...task,queries:[],channels:['search']})
      assert.equal((await check()).report.status,'accountSetup')
      const dedicated=join(temp,'RHarness','Discovery','bilibili')
      const isolated=await chromium.launchPersistentContext(dedicated,{channel:'chrome',headless:true,
        serviceWorkers:'block',args:['--disable-background-networking']})
      await isolated.close()
      const marker=join(dedicated,'keep-profile.txt')
      writeFileSync(marker,'session kept')
      for(let n=0;n<2;n++){
        const reviewed=await check()
        assert.equal(reviewed.report.accountBrowser,true)
        assert.equal(reviewed.report.status,'needsQuery')
        assert.equal(readFileSync(marker,'utf8'),'session kept')
      }
      assert.equal(visits.length,before)
      assert.ok(!page.isClosed())
      console.log('Verified account opt-in, missing profile, reuse across runs and separation from the manual browser')
    }
  }
} finally {
  model.close()
  child.stdin.end()
  if(child.exitCode===null) await once(child,'close')
  await profile?.close()
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
