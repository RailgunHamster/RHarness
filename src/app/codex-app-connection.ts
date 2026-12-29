import { spawn } from 'node:child_process'
import type { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import WebSocket from 'ws'

type Endpoint = { pid: number; port: number; token: string }
export type Rpc = <T>(method: string, params: object) => Promise<T>

export const disconnected = 'Codex 共享连接已断开，请刷新后核对当前轮次。'
export const changed = 'Codex 当前轮次已结束或切换，操作未执行。请刷新对话。'

// Only an explicit server rejection can prove that a steer RPC was not applied.
export function rejectedInactiveTurn(message: string) {
  return /\b(?:no active turn|expected active turn|no turn in progress|turn is not active)\b/i.test(message)
}

// The official CLI proxies raw WebSocket bytes, not newline-delimited RPCs.
// Supplying the pipe as createConnection keeps all traffic off TCP. The CLI
// chooses and validates the socket in its own CODEX_HOME.
function nativeSocket(binary: string) {
  const env = {...process.env}
  delete env.CODEX_APP_SERVER_WS_URL
  const proxy = spawn(binary, ['app-server', 'proxy'], {env, windowsHide:true, stdio:['pipe','pipe','ignore']})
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
export class SharedConnection {
  private readonly socket: WebSocket
  private next = 0
  private readonly pending = new Map<number, (result?: unknown, error?: Error) => void>()
  readonly ready: Promise<void>

  readonly address: Endpoint | string
  constructor(address: Endpoint | string) {
    this.address = address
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
