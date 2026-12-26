import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CodexConnector, projectCodexRolloutTail } from '../src/app/federation-codex.ts'

const clients: CodexConnector[] = []
const dirs: string[] = []
afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Entry = { id: string; clientUserMessageId: string; input: {type: string; text: string}[] }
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
