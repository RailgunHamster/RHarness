import { expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeBrowserSessions, nativeOperator } from '../src/server/federation.ts'
import { DshConnector } from '../src/app/federation-dsh.ts'
import { pathToFileURL } from 'node:url'

function browser(address = '127.0.0.1', extra = {}, method = 'GET') {
  return {method,socket:{remoteAddress:address},headers:{host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318','x-orchestrator-request':'1',...extra}} as unknown as IncomingMessage
}

it('keeps native messaging local, before any rewriting by the LAN panel',()=>{
  expect(nativeOperator(browser(),4318)).toBe(true)
  expect(nativeOperator(browser('192.0.2.4'),4318)).toBe(false)
  for (const headers of [{'x-forwarded-for':'127.0.0.1'},{forwarded:'for=127.0.0.1'},{origin:'http://localhost:3080'},{host:'host:4318'},{'x-orchestrator-request':''}])
    expect(nativeOperator(browser(undefined,headers),4318)).toBe(false)
})

it('requires a DSH-approved browser before listing or reading, and revokes the cookie on unpair',async()=>{
  const pair = new NativeBrowserSessions({location:async()=>({url:'http://127.0.0.1:3080'}),redeem:async code=>({ok:code==='a'.repeat(16)})})
  let cookie = ''
  const res = {setHeader:(_name:string,v:string)=>{cookie=v}} as unknown as ServerResponse
  expect(await pair.admit(browser(),res,'index',{})).toMatchObject({pairing:true,sessions:[],bindings:[]})
  await expect(pair.admit(browser(),res,'view',{})).rejects.toThrow()
  await expect(pair.admit(browser(undefined,{},'POST'),res,'pair',{code:'b'.repeat(16)})).rejects.toThrow()
  await pair.admit(browser(undefined,{},'POST'),res,'pair',{code:'a'.repeat(16)})
  expect(cookie).toContain('HttpOnly; SameSite=Strict')
  const accepted = browser(undefined,{cookie},'POST')
  expect(await pair.admit(accepted,res,'send',{})).toBeUndefined()
  await pair.admit(accepted,res,'unpair',{})
  await expect(pair.admit(accepted,res,'send',{})).rejects.toThrow()
})

it('selects only native DSH chat disclosure fields, ignoring opaque and hidden content', async () => {
  const {chatActivity} = await import(pathToFileURL(join(process.cwd(),'connectors/dsh/surface.js')).href)
  expect(chatActivity({type:'reasoning',text:'shown',signature:'opaque'})).toBe('shown')
  expect(chatActivity({type:'reasoning-delta',text:'piece'})).toBe('piece')
  expect(chatActivity({type:'reasoning-chunks',texts:['a','b']})).toBe('ab')
  expect(chatActivity({type:'reasoning',hidden:true,text:'secret'})).toBe('')
  expect(chatActivity({type:'reasoning',raw_content:'secret'})).toBe('')
  expect(chatActivity({type:'tool-call',name:'read',args:'secret'})).toBe('⚙ read')
})

it('projects only public text, with a separate final/explicit delivery check for each turn',async()=>{
  const {project} = await import(pathToFileURL(join(process.cwd(),'connectors/dsh/surface.js')).href)
  const state = {running:false, pendingInput:[]}
  const event = (type:string,seq:number,data:unknown)=>({event:{type,seq,time:42,data}})
  const message = {source:{model:'flash'},content:[{type:'reasoning',text:'never-copy'}, {type:'reasoning-summary',text:'public summary'}, {type:'text',text:'ready\n[RH:DELIVER]'}]}
  const render = (kind:string, interrupted=false,tool=false)=>project({records:[
    event('turn/start',1,{turn:1}),event('system/message',2,{text:'never-copy'}),
    event('user/message',3,{source:{kind:'context'},content:[{type:'text',text:'never-copy'}]}),
    event('user/message',4,{source:{kind:'user',rpcId:'xyz'},content:[{type:'text',text:'goal'}]}),
    event('assistant/message',5,{turn:1,interrupted,message:tool?{...message,content:[...message.content,{type:'tool-call'}]}:message}),
    event('turn/end',6,{turn:1,reason:{kind}}),
  ],assistantStream:{activeAttempt:{stream:[{type:'reasoning-chunks',texts:['never-copy']},{type:'text-chunks',texts:['foo','bar']}]}}},state,{id:'a'})
  const v = render('completed')
  expect(v.messages).toHaveLength(2)
  expect(v.messages[0]).toMatchObject({turn:1,requestId:'xyz',text:'goal'})
  expect(JSON.stringify(v)).not.toContain('never-copy')
  expect(v.live).toBe('foobar')
  expect(v.messages[1].progress).toBe('public summary')
  expect(v.delivered).toBe(5)
  expect(v.messages[1].final).toBe(true)
  for(const m of [render('aborted'),render('error'),render('completed',true),render('completed',false,true)]) {
    expect(m.delivered).toBeUndefined();expect(m.messages[1].final).toBe(false)
  }
})

it('reads a rotated rendezvous, only using loopback, and does not follow redirects',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'rh-native-')),file=join(dir,'link.json')
  const hit=vi.fn()
  const server=createServer((req,res)=>{
    hit(req.headers.authorization); req.resume()
    if(req.url==='/index') res.writeHead(302,{Location:'http://127.0.0.1:1/'}).end('{}')
    else res.end(JSON.stringify({accepted:true}))
  })
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done))
  try {
    const d = new DshConnector(file)
    await expect(d.index()).rejects.toMatchObject({notSent:true})
    const port=(server.address() as {port:number}).port
    for (const key of ['a','b']) {
      writeFileSync(file,JSON.stringify({version:1,port,secret:key.repeat(64),url:'https://invalid.invalid'}))
      await d.send('s','hi','requestId')
      expect(hit).toHaveBeenLastCalledWith('Bearer '+key.repeat(64))
    }
    await expect(d.index()).rejects.toThrow('302')
    expect(hit).toHaveBeenCalledTimes(3)
  } finally {server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true})}
})

it('uses the DSH native catalog and refuses unavailable creation presets before creating a session', async () => {
  const dsh = new DshConnector()
  const permissionPresets = [{ value: 'team', name: 'Team custom' }]
  const call = vi.fn(async (op: string, _body?: object) => op === 'models' ? { models: [], permissionPresets }
    : op === 'create' ? { id: 's' } : { runtime: 'dsh', dshPreset: 'team' })
  Object.assign(dsh, { call })
  await expect(dsh.create({ dshPreset: 'unknown' })).rejects.toThrow('未提供')
  expect(call).toHaveBeenCalledTimes(1)
  await dsh.create({ dshPreset: 'team' })
  expect(call).toHaveBeenLastCalledWith('create', { dshPreset: 'team' })
  await dsh.setPermissions('s', { runtime: 'dsh', dshPreset: 'team' })
  expect(call).toHaveBeenLastCalledWith('set_permissions', { id: 's', dshPreset: 'team' })
})

it('confirms a paused native DSH target on old bridges with synchronous cancel receipts', async () => {
  const dsh = new DshConnector()
  const invoke = vi.fn(async () => { throw new Error('controller.cancel(...).catch is not a function') })
  const goal = {phase: 'paused', objective: 'qa'}
  const read = vi.fn().mockResolvedValueOnce({ running: false, goal })
    .mockResolvedValueOnce({ running: true, goal })
    .mockResolvedValueOnce({ running: false, goal: { phase: 'active' } })
  Object.assign(dsh, { call: invoke, view: read })
  await expect(dsh.goalAction('s', 'pause')).resolves.toEqual({ ok: true, goal })
  await expect(dsh.goalAction('s', 'pause')).rejects.toThrow('controller.cancel')
  await expect(dsh.goalAction('s', 'pause')).rejects.toThrow('controller.cancel')
  await expect(dsh.goalAction('s', 'resume')).rejects.toThrow('controller.cancel')
  expect(invoke).toHaveBeenCalledTimes(4)
  expect(read).toHaveBeenCalledTimes(3)
})

it('declares Cordis inject as a plain array of required services without optional pseudo-keys',async()=>{
  const mod = await import(pathToFileURL(join(process.cwd(),'connectors/dsh/index.js')).href)
  expect(Array.isArray(mod.inject)).toBe(true)
  for (const key of ['sessionController','modelController','workspaceRegistry','webApp','llm','systemPrompt','connection']) {
    expect(mod.inject).toContain(key)
  }
  for (const key of ['required','optional','agentTeams','goals']) {
    expect(mod.inject).not.toContain(key)
  }
})
