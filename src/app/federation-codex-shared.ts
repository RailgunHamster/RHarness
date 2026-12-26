import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

// The desktop launcher owns this per-user file. Neither the endpoint nor its
// credentials are part of a session, peer request, browser setting or backup.
export function sharedCodexFile() {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'rharness', 'desktop.json')
}

const endpoint = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
})
type Endpoint = z.infer<typeof endpoint>
type Turn = { id: string; status: string }
type Rpc = <T>(method: string, params: object) => Promise<T>

const disconnected = 'Codex 共享连接已断开，请刷新后核对当前轮次。'
const changed = 'Codex 当前轮次已结束或切换，操作未执行。请刷新对话。'

/**
 * Secondary app-server client. It never starts, resumes or subscribes to
 * threads, leaving tool and approval requests with the desktop.
 */
class SharedConnection {
  private readonly socket: WebSocket
  private next = 0
  private readonly pending = new Map<number, (result?: unknown, error?: Error) => void>()
  readonly ready: Promise<void>

  constructor(readonly address: Endpoint) {
    // Node's built-in WebSocket accepts WebSocketInit; lib.dom only types the
    // browser overload. Never accept a URL, headers or a token from the web UI.
    const options = {headers: {Authorization: 'Bearer ' + address.token}}
    const socket = this.socket = new WebSocket('ws://127.0.0.1:' + address.port, options as unknown as string[])
    this.ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { this.close(); reject(new Error(disconnected)) }, 2500)
      const fail = () => {
        clearTimeout(timeout)
        reject(new Error(disconnected))
        for (const finish of this.pending.values()) finish(undefined, new Error(disconnected))
      }
      socket.onerror = fail
      socket.onclose = fail
      socket.onmessage = event => {
        if (typeof event.data !== 'string') return
        let packet
        try { packet = JSON.parse(event.data) } catch { return }
        if (!packet || packet.method || !Number.isInteger(packet.id)) return
        const error = packet.error
          ? new Error(/expected active turn|no active turn|thread not found|not loaded/i.test(packet.error.message) ? changed : 'Codex 拒绝了本次共享操作，请检查原客户端。')
          : undefined
        this.pending.get(packet.id)?.(packet.result, error)
      }
      socket.onopen = async () => {
        try {
          await this.rpc('initialize', {clientInfo:{name:'rharness_control', version:'1.0.0'}, capabilities:{experimentalApi:true}})
          socket.send(JSON.stringify({jsonrpc:'2.0',method:'initialized',params:{}}))
          clearTimeout(timeout)
          resolve()
        } catch { fail(); this.close() }
      }
    })
  }

  usable() { return this.socket.readyState < WebSocket.CLOSING }
  close() { this.socket.close() }

  readonly rpc: Rpc = <T>(method: string, params: object) => new Promise<T>((resolve, reject) => {
    if (this.socket.readyState !== WebSocket.OPEN) return reject(new Error(disconnected))
    const id = ++this.next
    const timer = setTimeout(() => {
      this.pending.delete(id)
      reject(new Error('Codex 共享请求超时，请先核对原对话。未自动重试。'))
    }, method.startsWith('turn/') ? 10_000 : 2500)
    this.pending.set(id, (result, err) => {
      this.pending.delete(id)
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(result as T)
    })
    try { this.socket.send(JSON.stringify({jsonrpc:'2.0',id,method,params})) }
    catch { this.pending.get(id)?.(undefined, new Error(disconnected)) }
  })
}

/** Reads the desktop's active turn and binds each live action to that exact turn. */
export class CodexSharedControl {
  private connection?: SharedConnection
  private closed = false
  constructor(private readonly file = sharedCodexFile()) {}

  private async connect() {
    const address = endpoint.parse(JSON.parse(await readFile(this.file, 'utf8')))
    if (this.closed) throw new Error(disconnected)
    process.kill(address.pid, 0) // Check liveness only. Never signal a desktop process.
    const prev = this.connection
    if (!prev?.usable() || prev.address.token !== address.token || prev.address.port !== address.port || prev.address.pid !== address.pid) {
      prev?.close()
      this.connection = new SharedConnection(address)
    }
    const connection = this.connection!
    await connection.ready
    return connection.rpc
  }

  private async turns(rpc: Rpc, threadId: string, limit: number) {
    const page = await rpc<{data: Turn[]}>('thread/turns/list', {
      threadId, limit, sortDirection:'desc', itemsView:'notLoaded',
    })
    return page.data
  }

  private async current(rpc: Rpc, threadId: string) {
    const {data} = await rpc<{data:string[]}>('thread/loaded/list', {})
    if (!data.includes(threadId)) return
    const {thread} = await rpc<{thread:{id:string;status:{type:string}}}>('thread/read', {threadId,includeTurns:false})
    if (thread.id !== threadId || thread.status?.type !== 'active') return
    const [turn] = await this.turns(rpc, threadId, 1)
    if (turn?.status === 'inProgress' && z.uuid().safeParse(turn.id).success) return turn.id
  }

  async activeTurn(threadId: string) {
    try { return await this.current(await this.connect(), threadId) } catch { return undefined }
  }

  async control(threadId: string, turnId: string, input?: {text:string; requestId:string}) {
    const rpc = await this.connect().catch(() => { throw new Error(disconnected) })
    if (!turnId || await this.current(rpc, threadId) !== turnId) throw new Error(changed)
    if (input) {
      const accepted = await rpc<{turnId:string}>('turn/steer', {
        threadId, expectedTurnId:turnId, input:[{type:'text',text:input.text}], clientUserMessageId:input.requestId,
      })
      if (accepted?.turnId !== turnId) throw new Error('Codex 未确认插话，请核对原对话。未自动重发。')
      return
    }
    await rpc('turn/interrupt', {threadId, turnId})
    // An empty interrupt response acknowledges the request only. Check the
    // specific turn even when the desktop has already started a queued turn.
    for (let i = 0; i < 16; i++) {
      const turn = (await this.turns(rpc, threadId, 4)).find(t => t.id === turnId)
      if (turn?.status === 'interrupted') return
      if (!turn || turn.status !== 'inProgress') break
      await delay(160)
    }
    throw new Error('Codex 尚未确认这一轮已停止，请核对原对话。')
  }

  close() {
    this.closed = true
    this.connection?.close()
  }
}
