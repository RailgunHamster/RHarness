import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CodexConnector, projectCodexRolloutTail } from '../src/app/federation-codex.ts'
import { LocalRuntimeRegistry } from '../src/app/federation-registry.ts'
import { CodexSharedControl } from '../src/app/federation-codex-shared.ts'
import { desktopTransport } from '../src/app/codex-desktop.ts'
import { Federation } from '../src/server/federation.ts'
import { saveUploadedDeviceFile } from '../src/app/federation-fs.ts'
import { encodeSessionRef } from '../src/app/federation-types.ts'
import { peerCommandSchema } from '../src/app/federation-peer.ts'

const clients: CodexConnector[] = []
const dirs: string[] = []
afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Entry = { id: string; clientUserMessageId: string; input: {type: string; text?: string; url?: string}[] }
it('accepts only a desktop upgrade on the private launch path and keeps native authorization local', async () => {
  const backend = createServer()
  const seen: string[] = []
  backend.on('upgrade', (req, socket) => {
    seen.push(req.headers.authorization ?? '')
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: mock\r\n\r\n')
  })
  await new Promise<void>(resolve => backend.listen(0,'127.0.0.1',resolve))
  const transport = await desktopTransport((backend.address() as {port:number}).port, 'only-for-test')
  const url = new URL(transport.url)
  const upgrade = (path:string, origin = '') => new Promise<string>((resolve,reject) => {
    let response = ''
    const socket = connect(Number(url.port), '127.0.0.1', () => {
      socket.write('GET ' + path + ' HTTP/1.1\r\nHost: ' + url.host + '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n' + origin + '\r\n')
    })
    socket.on('data', buf => { response += buf.toString() })
    socket.once('close', () => resolve(response))
    socket.once('error', e => { if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(e) })
  })
  try {
    expect(await upgrade('/')).toBe('')
    expect(await upgrade(url.pathname, 'Origin: https://example.com\r\n')).toBe('')
    expect(seen).toEqual([])
    const response = await upgrade(url.pathname)
    expect(response).toContain('101 Switching Protocols')
    expect(response).not.toContain('only-for-test')
    expect(seen).toEqual(['Bearer only-for-test'])
  } finally { transport.close(); backend.close() }
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rh-codex-test-'))
  dirs.push(dir)
  const pending: Entry[] = []
  const state = { locked: true, running: false, fail: '', unavailable: false }
  const rpc = vi.fn(async (method: string, p: Record<string, unknown>) => {
    const thread = {id:'x', model:'native', status: {type:state.running ? 'active' : 'idle'}, turns:[]}
    switch (method) {
      case 'thread/resume':
        if (state.locked) throw new Error('thread x already has an active writer')
        return {thread}
      case 'thread/goal/get': return {goal:null}
      case 'thread/read': return {thread}
      case 'turn/start': return {turn:{id:'running'}}
      case 'turn/steer': return {}
      case 'thread/queue/list':
        if (state.unavailable) throw new Error('Read timeout')
        return {data:[...pending]}
      case 'thread/queue/add': {
        const queuedSubmission = {id:randomUUID(),clientUserMessageId:String(p.clientUserMessageId),input:p.input as Entry['input']}
        if (state.fail !== 'unknown') pending.push(queuedSubmission)
        if (state.fail) throw new Error('Reply timeout')
        return {queuedSubmission}
      }
      case 'thread/queue/delete': {
        const i = pending.findIndex(item => item.id === p.queuedSubmissionId)
        if (i >= 0) pending.splice(i,1)
        return {deleted:i >= 0}
      }
      default: throw new Error('Unexpected RPC ' + method)
    }
  })
  const open = () => {
    const client = new CodexConnector(undefined, dir)
    Object.assign(client, {rpc})
    clients.push(client)
    return client
  }
  return {dir, state, open, client:open(), rpc, pending, methods:() => rpc.mock.calls.map(([method]) => method)}
}

it('sends uploaded screenshots natively to Codex in queue, shared steer and image-only turns', async () => {
  const {dir, state, client, rpc, pending} = fixture()
  const registry = new LocalRuntimeRegistry(dir, () => ({deviceId:'local',deviceName:'Test'}), {codex:client})
  const fed = new Federation({stateDir:dir, registry})
  try {
    const id = encodeSessionRef('local', 'codex', 'x')
    const {path, name} = saveUploadedDeviceFile(dir, 'screen shot.png', Buffer.from('image'))
    const image = {type:'localImage', path}
    const attachment = {kind:'image', path, name, deviceId:'local'}
    const send = (extra: Record<string,unknown>) => fed.call('POST', 'send', {
      id, text:'look', mode:'queue', attachments:[attachment], requestId:randomUUID(), ...extra,
    })
    await send({})
    expect(pending[0]?.input).toEqual([{type:'text',text:'look'}, image])
    await send({attachments:[attachment, {kind:'doc', path:'/manual.txt', name:'manual.txt'}]})
    expect(pending[1]?.input).toEqual([{type:'text',text:expect.stringContaining('/manual.txt')}, image])
    expect(pending[1]?.input[0]?.text).not.toContain(path)
    await send({attachments:[{...attachment, deviceId:'other'}]})
    expect(pending[2]?.input).toEqual([{type:'text',text:expect.stringContaining('[参考资源附件]')}])
    await send({text:''})
    expect(pending[3]?.input).toEqual([image])
    pending[3]!.input = [{type:'image',url:'data:image/png;base64,AA=='}]
    expect((await client.view('x')).codexQueue?.[3]?.preview).toBe('[图片]')
    await expect(send({attachments:[{...attachment, path:join(dir, 'outside', 'federation-uploads', '2026-12-27', 'aaaaaaaa-x.png')}]}))
      .rejects.toThrow('上传目录')
    const turnId = randomUUID(), requestId = randomUUID()
    const control = vi.fn(async () => {})
    Object.assign(client,{shared:{control, close:vi.fn()}})
    await send({text:'', requestId, mode:'steer', codexSharedTurnId:turnId})
    expect(control).toHaveBeenCalledWith('x', turnId, {text:'', requestId, images:[path]})
    const command = {kind:'send', runtime:'codex', id:'x', requestId, mode:'queue', text:'', images:[path]}
    expect(peerCommandSchema.parse(command)).toEqual(command)
    expect(peerCommandSchema.safeParse({...command, images:[]}).success).toBe(false)
    expect(peerCommandSchema.safeParse({...command, runtime:'dsh'}).success).toBe(false)
    state.locked = false
    await send({text:''})
    expect(rpc.mock.calls.find(([method]) => method === 'turn/start')?.[1].input).toEqual([image])
  } finally { await fed.close() }
})

it('keeps image-only user messages when reading native Codex history', () => {
  const {dir} = fixture()
  const path = join(dir, 'rollout.jsonl')
  writeFileSync(path, JSON.stringify({type:'event_msg',payload:{type:'user_message', message:'', local_images:['C:\\shots\\image.png']}}) + '\n')
  expect(projectCodexRolloutTail({id:'x'}, path).messages).toMatchObject([
    {role:'user', text:'', images:['C:/shots/image.png']},
  ])
})

it('routes a desktop turn exactly once without a writer, and never queues a failed live command', async () => {
  const {client, state, methods} = fixture()
  const turnId = randomUUID(), requestId = randomUUID()
  const control = vi.fn(async () => {})
  const activeTurn = vi.fn(async (): Promise<{id:string;native:boolean} | undefined> => ({id:turnId, native:false}))
  Object.assign(client,{shared:{activeTurn, control, close: vi.fn()}})
  // Desktop live state wins even while our own rollout snapshot is idle.
  expect(await client.view('x')).toMatchObject({running:true,codexSharedTurnId:turnId,capabilities:{steer:true,cancel:true}})
  const send = () => client.send('x','now',requestId,'steer',undefined,false,turnId)
  await Promise.all([send(), send()])
  expect(control).toHaveBeenCalledTimes(1)
  expect(control).toHaveBeenCalledWith('x',turnId,{text:'now',requestId})
  await client.cancel('x',turnId)
  expect(control).toHaveBeenLastCalledWith('x',turnId)
  control.mockRejectedValue(new Error('connection lost'))
  await expect(client.send('x','next',randomUUID(),'steer',undefined,false,turnId)).rejects.toThrow('connection lost')
  await expect(client.cancel('x',turnId)).rejects.toThrow('connection lost')
  state.running = true
  activeTurn.mockResolvedValue({id:turnId, native:true})
  expect(await client.view('x')).toMatchObject({codexSharedTurnId:turnId, codexNativeSocket:true})
  activeTurn.mockResolvedValue(undefined)
  expect(await client.view('x')).toMatchObject({codexExternal:true, capabilities:{steer:false,cancel:false}})
  expect(methods().filter(m => /resume|queue\/add|turn\//.test(m))).toEqual([])
})

it('delivers an interactive steer once as a queued follow-up only after the displayed Codex turn completed', async () => {
  const {dir,client,pending,methods} = fixture()
  const registry = new LocalRuntimeRegistry(dir, () => ({deviceId:'local',deviceName:'Test'}), {codex:client})
  const turnId = randomUUID()
  let latest = {id:turnId,status:'completed'}
  let active = false
  let rejection: Error | undefined
  const shared = new CodexSharedControl()
  const rpc = vi.fn(async (method:string) => {
    if (method === 'thread/loaded/list') return {data:['x']}
    if (method === 'thread/read') return {thread:{id:'x',status:{type:active?'active':'idle'}}}
    if (method === 'thread/turns/list') return {data:[latest]}
    if (method === 'turn/steer') {
      latest = {id:turnId,status:'completed'}
      if (rejection) throw rejection
      return {turnId}
    }
    throw Error(method)
  })
  Object.assign(shared,{connect:async()=>rpc})
  Object.assign(client,{shared})
  const steer = (requestId = randomUUID()) => registry.controlCodex('x',turnId,{
    kind:'steer',text:'follow up',requestId,queueIfCompleted:true,
  })
  try {
    await expect(registry.controlCodex('x',turnId,{kind:'interrupt'})).rejects.toThrow('切换')
    await expect(registry.controlCodex('x',turnId,{kind:'steer',text:'audit',requestId:randomUUID()})).rejects.toThrow('切换')
    latest = {id:turnId,status:'interrupted'}
    await expect(steer()).rejects.toThrow('切换')
    latest = {id:randomUUID(),status:'completed'}
    await expect(steer()).rejects.toThrow('切换')
    active=true
    latest = {id:randomUUID(),status:'inProgress'}
    await expect(steer()).rejects.toThrow('切换')
    expect(rpc.mock.calls.some(([method])=>method.startsWith('turn/'))).toBe(false)
    latest = {id:turnId,status:'inProgress'}
    rejection = new Error('lost ack')
    await expect(steer()).rejects.toThrow('lost ack')
    expect(methods()).toEqual([])
    active=false
    const requestId = randomUUID()
    const [a,b] = await Promise.all([steer(requestId),steer(requestId)])
    expect(a).toMatchObject({codexQueued:{clientUserMessageId:requestId}})
    expect(b).toEqual(a)
    expect(await steer(requestId)).toEqual(a)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.input).toEqual([{type:'text',text:'follow up'}])
    active=true
    latest = {id:turnId,status:'inProgress'}
    rejection = Object.assign(new Error('no active turn'),{inactiveTurn:true})
    await steer()
    expect(pending).toHaveLength(2)
    expect(methods().filter(m=>m==='turn/start')).toHaveLength(0)
  } finally { registry.close() }
})

it('checks the previous turn before starting a follow-up on a locally owned Codex thread', async () => {
  const {client,state,rpc} = fixture()
  state.locked=false
  await client.send('x','start',randomUUID())
  const previous = rpc.getMockImplementation()!
  let status = 'interrupted'
  let rejected: Error = Object.assign(new Error('No active turn'),{code:-32600})
  Object.assign(client,{rpc:vi.fn(async (method:string,params:Record<string, unknown>) => {
    if (method==='turn/steer') throw rejected
    if (method==='thread/turns/list') return {data:[{id:'running',status}]}
    return previous(method,params)
  })})
  const send = () => client.send('x','follow',randomUUID(),'steer')
  await expect(send()).rejects.toThrow('No active turn')
  status='completed'
  rejected=new Error('reply timeout')
  await expect(send()).rejects.toThrow('timeout')
  rejected=Object.assign(new Error('No active turn'),{code:-32600})
  await send()
  const calls = vi.mocked(client['rpc']).mock.calls
  expect(calls.filter(([m])=>m==='turn/start')).toHaveLength(1)
})

it('checks loaded, active, exact turn and native confirmation for each shared operation', async () => {
  const turnId = randomUUID(), requestId = randomUUID()
  const shared = new CodexSharedControl()
  const state = {loaded:false, active:false, status:'inProgress', ack:turnId}
  const rpc = vi.fn(async (method:string, params:object) => {
    if (method === 'thread/loaded/list') return {data:state.loaded ? ['x'] : []}
    if (method === 'thread/read') return {thread:{id:'x', status:{type:state.active?'active':'idle'}}}
    if (method === 'thread/turns/list') return {data:[{id:turnId,status:state.status}]}
    if (method === 'turn/steer') return {turnId:state.ack}
    if (method === 'turn/interrupt') { state.status = 'completed'; return {} }
    throw new Error('Unexpected call ' + method)
  })
  Object.assign(shared, {connect:async () => rpc})
  expect(await shared.activeTurn('x')).toBeUndefined()
  state.loaded = true
  expect(await shared.activeTurn('x')).toBeUndefined()
  state.active = true
  expect(await shared.activeTurn('x')).toEqual({id:turnId,native:false})
  await expect(shared.control('x',randomUUID())).rejects.toThrow('切换')
  expect(rpc.mock.calls.some(([m])=>m.startsWith('turn/'))).toBe(false)
  await shared.control('x',turnId,{text:'test',requestId})
  expect(rpc).toHaveBeenLastCalledWith('turn/steer',{threadId:'x',expectedTurnId:turnId,clientUserMessageId:requestId,input:[{type:'text',text:'test'}]})
  await shared.control('x',turnId,{text:'', requestId, images:['/screen.png']})
  expect(rpc).toHaveBeenLastCalledWith('turn/steer',{threadId:'x',expectedTurnId:turnId,clientUserMessageId:requestId,input:[{type:'localImage',path:'/screen.png'}]})
  state.ack = randomUUID()
  await expect(shared.control('x',turnId,{text:'test',requestId})).rejects.toThrow('未确认插话')
  await expect(shared.control('x',turnId)).rejects.toThrow('尚未确认')
  expect(rpc).toHaveBeenCalledWith('turn/interrupt',{threadId:'x',turnId})
  expect(await shared.activeTurn('x')).toBeUndefined()
})

it('discovers a late control socket, backs off a broken proxy and never launches a daemon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rh-codex-proxy-'))
  dirs.push(dir)
  vi.stubEnv('CODEX_HOME',dir)
  const binary = vi.fn(() => join(dir,'unavailable-codex'))
  const control = new CodexSharedControl(undefined,binary)
  try {
    expect(await control.activeTurn('x')).toBeUndefined()
    expect(binary).not.toHaveBeenCalled()
    mkdirSync(join(dir,'app-server-control'))
    writeFileSync(join(dir,'app-server-control','app-server-control.sock'),'')
    expect(await control.activeTurn('x')).toBeUndefined()
    await expect(control.control('x',randomUUID())).rejects.toThrow('断开')
    expect(binary).toHaveBeenCalledTimes(1)
  } finally { control.close(); vi.unstubAllEnvs() }
})

it('finds the native owner on a later page and pins writes to its exact active turn', async () => {
  const control = new CodexSharedControl()
  let turnId = randomUUID(), status = 'inProgress'
  let loaded = true
  const native = vi.fn(async (method:string, params:{cursor?:string}) => {
    if (method === 'thread/loaded/list') return params.cursor
      ? {data:loaded ? ['x'] : [], nextCursor:null} : {data:['other'],nextCursor:'page2'}
    if (method === 'thread/read') return {thread:{id:'x',status:{type:'active'}}}
    if (method === 'thread/turns/list') return {data:[{id:turnId,status}]}
    if (method === 'turn/steer') return {turnId}
    if (method === 'turn/interrupt') { status='interrupted'; return {} }
    throw new Error('unexpected call')
  })
  const desktop = vi.fn(async (_method:string) => ({data:['unrelated']}))
  Object.assign(control,{connect:async()=>desktop,connectNative:async()=>native})
  expect(await control.activeTurn('x')).toEqual({id:turnId,native:true})
  const requestId = randomUUID()
  await control.control('x',turnId,{text:'update',requestId})
  expect(native).toHaveBeenLastCalledWith('turn/steer',expect.objectContaining({expectedTurnId:turnId,clientUserMessageId:requestId}))
  const old = turnId
  turnId = randomUUID()
  await expect(control.control('x',old)).rejects.toThrow('切换')
  await control.control('x',turnId)
  expect(native.mock.calls.filter(([m])=>m==='turn/interrupt')).toEqual([['turn/interrupt',{threadId:'x',turnId}]])
  loaded = false
  expect(await control.activeTurn('x')).toBeUndefined()
  expect(desktop.mock.calls.every(([method])=>method==='thread/loaded/list')).toBe(true)
  control.close()
})

it('queues once on the owning Codex client and remembers the receipt across restart and withdrawal', async () => {
  const {dir, state, client, open, rpc, pending, methods} = fixture()
  const id = randomUUID()
  const text = 'queue-only-text-should-not-be-persisted'
  const send = () => client.send('x',text,id,'steer')
  const results = await Promise.all([send(), send(), send()])
  expect(methods()).toEqual(['thread/resume','thread/queue/list','thread/queue/add'])
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({threadId:'x',clientUserMessageId:id,input:[{type:'text',text}]})
  const receipt = {codexQueued:{id:pending[0]!.id,clientUserMessageId:id}}
  expect(results).toEqual([receipt,receipt,receipt])
  const queuedSubmissionId = receipt.codexQueued.id
  expect(await client.view('x')).toMatchObject({running:false,codexExternal:true, pending:[queuedSubmissionId],
    codexQueue:[{id:queuedSubmissionId,preview:text,canWithdraw:true}], capabilities:{steer:false,cancel:false}})
  client.close()
  expect(readFileSync(join(dir,'federation-codex-receipts.sqlite')).includes(text)).toBe(false)
  state.locked = false
  const reopened = open()
  await expect(reopened.send('x',text,id)).resolves.toEqual(receipt)
  await reopened.withdrawQueued('x',queuedSubmissionId)
  expect(pending).toHaveLength(0)
  await expect(reopened.withdrawQueued('x',queuedSubmissionId)).rejects.toThrow('离开队列')
  await expect(reopened.send('x',text,id)).resolves.toEqual(receipt)
  expect(methods().filter(m => m === 'thread/resume')).toHaveLength(1)
  expect(methods().filter(m => m === 'thread/queue/add')).toHaveLength(1)
  expect(methods()).not.toContain('turn/start')
  expect(methods()).not.toContain('thread/fork')
})

it('keeps the active writer and audit delivery hints, without claiming unrelated native or audit messages', async () => {
  const {state,client,pending,methods} = fixture()
  state.running = true
  const foreign = {id:randomUUID(),clientUserMessageId:randomUUID(),input:[{type:'text',text:'desktop'}]}
  pending.push(foreign)
  await client.watch(['x'])
  await expect(client.send('x','desktop',foreign.clientUserMessageId)).rejects.toThrow('标识')
  await client.send('x','first',randomUUID())
  await client.send('x','[RH:AUDIT:task] review','audit-non-uuid')
  expect(pending[1]!.input[0]!.text).toContain('[RH:DELIVER]')
  expect(pending[2]!.input[0]!.text).toBe('[RH:AUDIT:task] review')
  expect(await client.view('x')).toMatchObject({running:true,codexExternal:true,
    codexQueue:[{canWithdraw:false},{canWithdraw:true},{canWithdraw:false}]})
  await expect(client.withdrawQueued('x',foreign.id)).rejects.toThrow('不属于')
  await expect(client.withdrawQueued('x',pending[2]!.id)).rejects.toThrow('不属于')
  expect(methods()).not.toContain('thread/queue/delete')
  expect(methods()).not.toContain('turn/steer')
})

it('requires explicit native settings when permissions or model differ and rechecks the writer', async () => {
  const {state,client,methods,rpc} = fixture()
  const id = randomUUID()
  const permissions = {runtime:'codex',sandbox:'workspace-write'} as const
  await expect(client.send('x','a',id,'queue',permissions)).rejects.toThrow('原生队列会沿用')
  await client.setModel('x',{model:'different', effort:'high'})
  await expect(client.send('x','a',id)).rejects.toThrow('原生队列会沿用')
  expect(methods()).not.toContain('thread/queue/add')
  await client.send('x','a',id,'queue',permissions,true)
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({threadId:'x',clientUserMessageId:id,input:[{type:'text',text:'a'}]})
  state.locked = false
  await expect(client.send('x','b',randomUUID(),'queue',permissions,true)).rejects.toThrow('核对当前设置')
  expect(methods()).not.toContain('turn/start')
})

it('reconciles a lost acknowledgement and never retries ambiguous writes through another transport', async () => {
  const {client,state,open,methods,pending} = fixture()
  state.unavailable = true
  await expect(client.send('x','test',randomUUID())).rejects.toThrow('Read timeout')
  expect(methods()).not.toContain('thread/queue/add')
  state.unavailable = false
  state.fail = 'lost'
  const first = randomUUID()
  await expect(client.send('x','test',first)).resolves.toMatchObject({codexQueued:{clientUserMessageId:first}})
  state.fail = 'unknown'
  const second = randomUUID()
  await expect(client.send('x','test',second)).rejects.toThrow('未能确认')
  client.close()
  state.locked = false
  const restarted = open()
  await expect(restarted.send('x','test',second)).rejects.toThrow('未能确认')
  pending.push({id:randomUUID(),clientUserMessageId:second,input:[{type:'text',text:'test'}]})
  await expect(restarted.send('x','test',second)).resolves.toMatchObject({codexQueued:{clientUserMessageId:second}})
  expect(methods().filter(m => m === 'thread/queue/add')).toHaveLength(2)
  expect(methods()).not.toContain('turn/start')
})

it('queues instead of starting a second turn when RHarness owns a running thread, while preserving steer', async () => {
  const {client,state,methods} = fixture()
  state.locked = false
  await client.send('x','begin',randomUUID())
  await client.send('x','later',randomUUID(),'queue')
  await client.send('x','now',randomUUID(),'steer')
  expect(methods()).toEqual(['thread/resume','turn/start','thread/queue/list','thread/queue/add','turn/steer'])
  expect((await client.view('x')).codexExternal).toBeUndefined()
})

it('preserves client IDs when reading the tail of long rollouts', () => {
  const {dir} = fixture()
  const path = join(dir, 'rollout.jsonl')
  const id = randomUUID()
  const item = {type:'UserMessage',client_id:id,content:[{type:'text',text:'owner echo'}]}
  writeFileSync(path, JSON.stringify({type:'event_msg',payload:{type:'item_completed',turn_id:'turn',item}})+'\n')
  expect(projectCodexRolloutTail({id:'x'},path).messages).toMatchObject([{role:'user',text:'owner echo',requestId:id}])
})
