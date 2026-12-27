import { spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { z } from 'zod'
import { codexInput } from './federation-activity.ts'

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

// Only an explicit server rejection can prove that a steer RPC was not applied.
export function rejectedInactiveTurn(message: string) {
  return /\b(?:no active turn|expected active turn|no turn in progress|turn is not active)\b/i.test(message)
}

// The official CLI proxies raw WebSocket bytes, not newline-delimited RPCs.
// Supplying the pipe as createConnection keeps all traffic off TCP. The CLI
// chooses and validates the socket in its own CODEX_HOME.
function nativeSocket(binary: string) {
  const proxy = spawn(binary, ['app-server', 'proxy'], {windowsHide:true, stdio:['pipe','pipe','ignore']})
  const stream = Duplex.from({readable:proxy.stdout, writable:proxy.stdin})
  const dispose = () => {
    stream.destroy()
    if (proxy.pid && proxy.exitCode === null && !proxy.killed) proxy.kill()
  }
  proxy.once('error', dispose)
  proxy.once('exit', () => stream.destroy())
  stream.on('error', dispose)
  stream.once('close', dispose)
  try {
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => stream as Socket,
      perMessageDeflate: false,
      handshakeTimeout: 2500,
    })
    socket.once('close', dispose)
    return socket
  } catch (error) { dispose(); throw error }
}

/**
 * Secondary app-server client. It never starts, resumes or subscribes to
 * threads, leaving tool and approval requests with the desktop.
 */
class SharedConnection {
  private readonly socket: WebSocket
  private next = 0
  private readonly pending = new Map<number, (result?: unknown, error?: Error) => void>()
  readonly ready: Promise<void>

  constructor(readonly address: Endpoint | string) {
    const socket = this.socket = typeof address === 'string'
      ? nativeSocket(address)
      : new WebSocket('ws://127.0.0.1:' + address.port, {headers:{Authorization:'Bearer ' + address.token}})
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
          ? Object.assign(new Error(rejectedInactiveTurn(packet.error.message) || /thread not found|not loaded/i.test(packet.error.message)
            ? changed : 'Codex 拒绝了本次共享操作，请检查原客户端。'), {inactiveTurn:rejectedInactiveTurn(packet.error.message)})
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
  close() { this.socket.terminate() }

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

/** Binds controls to an active turn confirmed by its own app-server. */
export class CodexSharedControl {
  private connection?: SharedConnection
  private native?: SharedConnection
  private retryAfter = 0
  private closed = false
  constructor(private readonly file = sharedCodexFile(), private readonly findBinary?: () => string | undefined) {}

  private async connect() {
    const address = endpoint.parse(JSON.parse(await readFile(this.file, 'utf8')))
    if (this.closed) throw new Error(disconnected)
    process.kill(address.pid, 0) // Check liveness only. Never signal a desktop process.
    const prev = this.connection
    if (!prev?.usable() || typeof prev.address === 'string' || prev.address.token !== address.token || prev.address.port !== address.port || prev.address.pid !== address.pid) {
      prev?.close()
      this.connection = new SharedConnection(address)
    }
    const connection = this.connection!
    await connection.ready
    return connection.rpc
  }

  private async connectNative() {
    if (this.closed || !this.findBinary || Date.now() < this.retryAfter) return
    if (!this.native?.usable()) {
      const home = process.env.CODEX_HOME || join(homedir(), '.codex')
      // On Windows stat/existsSync can report false for a real AF_UNIX entry.
      const entries = await readdir(join(home, 'app-server-control')).catch((): string[] => [])
      if (this.closed || !entries.includes('app-server-control.sock')) return
      if (!this.native?.usable()) {
        const binary = this.findBinary()
        if (!binary) return
        this.native = new SharedConnection(binary)
      }
    }
    const client = this.native!
    try {
      await client.ready
      return client.rpc
    } catch {
      if (this.native === client) this.retryAfter = Date.now() + 10_000
      client.close()
    }
  }

  private async turns(rpc: Rpc, threadId: string, limit: number) {
    const page = await rpc<{data: Turn[]}>('thread/turns/list', {
      threadId, limit, sortDirection:'desc', itemsView:'notLoaded',
    })
    return page.data
  }

  private async current(rpc: Rpc, threadId: string) {
    let cursor: string | undefined
    const visited = new Set<string>()
    for (;;) {
      const page = await rpc<{data:string[];nextCursor?:string}>('thread/loaded/list', cursor ? {cursor} : {})
      if (page.data.includes(threadId)) break
      cursor = page.nextCursor
      if (!cursor || visited.has(cursor)) return
      visited.add(cursor)
    }
    const {thread} = await rpc<{thread:{id:string;status:{type:string}}}>('thread/read', {threadId,includeTurns:false})
    if (thread.id !== threadId || thread.status?.type !== 'active') return
    const [turn] = await this.turns(rpc, threadId, 1)
    if (turn?.status === 'inProgress' && z.uuid().safeParse(turn.id).success) return turn.id
  }

  private async locate(threadId: string, checked?: Rpc[]) {
    const desktop = await this.connect().catch(() => undefined)
    const desktopTurn = desktop && await this.current(desktop, threadId).then(id => {
      checked?.push(desktop)
      return id
    }).catch(() => undefined)
    if (desktop && desktopTurn) return {rpc: desktop, id: desktopTurn, native: false}
    const native = await this.connectNative().catch(() => undefined)
    const nativeTurn = native && await this.current(native, threadId)
    if (native) checked?.push(native)
    if (native && nativeTurn) return {rpc: native, id: nativeTurn, native: true}
    if (!desktop && !native) throw new Error(disconnected)
  }

  async activeTurn(threadId: string) {
    const match = await this.locate(threadId).catch(() => undefined)
    if (match) return {id:match.id, native:match.native}
  }

  async control(threadId: string, turnId: string, input?: {text:string; requestId:string; images?:string[]}) {
    const checked: Rpc[] = []
    const current = await this.locate(threadId, checked)
    const changedTurn = async (owners: Rpc[]) => {
      // An empty active-turn lookup alone is inconclusive. Verify that the exact displayed
      // turn is still the latest and completed normally. Never redirect into another turn.
      if (input && turnId && owners.length) {
        const latest = await Promise.all(owners.map(rpc => this.turns(rpc, threadId, 1).then(rows => rows[0]).catch(() => undefined)))
        const known = latest.filter(t => t !== undefined)
        if (known.length && known.every(t => t.id === turnId && t.status === 'completed'))
          return Object.assign(new Error(changed), {completedBeforeSteer:true})
      }
      return new Error(changed)
    }
    if (!current) throw await changedTurn(checked)
    if (!turnId || current.id !== turnId) throw new Error(changed)
    const {rpc} = current
    if (input) {
      const accepted = await rpc<{turnId:string}>('turn/steer', {
        threadId, expectedTurnId:turnId, input:codexInput(input.text, input.images), clientUserMessageId:input.requestId,
      }).catch(async error => {
        if (error?.inactiveTurn === true) throw await changedTurn([rpc])
        throw error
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
    this.native?.close()
  }
}
