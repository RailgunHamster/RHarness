import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

import { SharedConnection, type Rpc } from './codex-app-connection.ts'

const loopback = '127.0.0.1'
const root = dirname(fileURLToPath(import.meta.url))
const execute = promisify(execFile)

// Check the Windows owner of the *client* end of this exact connection.
// The configured URL is visible to the user's applications and is not proof of identity.
async function identifyDesktop(clientPort: number, serverPort: number) {
  const shell = join(process.env.ProgramFiles!, 'PowerShell', '7', 'pwsh.exe')
  const {stdout} = await execute(shell, [
    '-NoProfile', '-NonInteractive', '-File', join(root, 'codex-bridge.ps1'),
    '-Action', 'VerifyClient', '-ClientPort', String(clientPort), '-ServerPort', String(serverPort),
  ], {windowsHide:true, timeout:15000, maxBuffer:4096})
  const binary = stdout.trim()
  if (!binary || !binary.endsWith('\\resources\\codex.exe')) throw new Error('Unexpected Codex installation')
  return binary
}

function spawnCli(binary: string, args: string[], pipes: boolean) {
  const env = {...process.env}
  delete env.CODEX_APP_SERVER_WS_URL
  return spawn(binary, ['app-server', ...args], {
    env, windowsHide:true, stdio:pipes ? ['pipe','pipe','ignore'] : 'ignore',
  })
}

// Bridge only WebSocket handshakes. Do not parse, log, buffer for replay or
// modify any desktop RPC. The official proxy selects the user's private socket.
async function upgrade(binary: string, key: string, signal: AbortSignal) {
  const child = spawnCli(binary, ['proxy'], true)
  const input = child.stdin!, output = child.stdout!
  const stop = () => {
    if (child.pid && child.exitCode === null && !child.killed) child.kill()
  }
  input.on('error', stop)
  output.on('error', stop)
  const expected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  try {
    const pending = await new Promise<Buffer>((accept, reject) => {
      let data = Buffer.alloc(0)
      const fail = () => finish()
      const timer = setTimeout(fail, 3000)
      function finish(rest?: Buffer) {
        clearTimeout(timer)
        signal.removeEventListener('abort', fail)
        output.off('data', receive)
        child.off('exit', fail)
        if (rest) accept(rest)
        else reject(new Error('Codex proxy unavailable'))
      }
      function receive(chunk: Buffer) {
        data = Buffer.concat([data,chunk])
        const end = data.indexOf('\r\n\r\n')
        if (end < 0 && data.length < 16384) return
        output.pause()
        const headers = data.subarray(0,end).toString('latin1')
        const digest = /^sec-websocket-accept:[ \t]*(\S+)[ \t]*\r?$/im.exec(headers)?.[1]
        if (end < 0 || end > 16384 || !/^HTTP\/1\.1 101 /.test(headers) || digest !== expected) return fail()
        finish(data.subarray(end + 4))
      }
      child.once('error', fail)
      child.once('exit', fail)
      signal.addEventListener('abort', fail, {once:true})
      output.on('data', receive)
      if (signal.aborted) return fail()
      input.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + key + '\r\n\r\n')
    })
    return {child, input, output, pending, expected, stop}
  } catch (error) { stop(); throw error }
}

// This is a separate, read-only connection. The bridge never inspects desktop traffic.
// Failure to account for every loaded thread defers a version change.
export async function threadsIdle(rpc: Rpc) {
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const page = await rpc<{data:string[],nextCursor?:string|null}>('thread/loaded/list', {cursor,limit:100})
    if (!Array.isArray(page.data) || page.data.length > 100 || page.data.some(id=>typeof id!=='string'||!id)) return false
    for (let i=0; i<page.data.length; i+=8) {
      const idle = await Promise.all(page.data.slice(i,i+8).map(async threadId => {
        const {thread} = await rpc<{thread:{id:string,status:{type:string}}}>('thread/read', {threadId,includeTurns:false})
        return thread?.id===threadId && thread.status?.type==='idle'
      }))
      if (!idle.every(Boolean)) return false
    }
    if (page.nextCursor == null) return true
    cursor = page.nextCursor
    if (typeof cursor!=='string' || !cursor || seen.has(cursor) || seen.size>=24) return false
    seen.add(cursor)
  } while (cursor)
  return false
}

async function idleBackend(binary:string) {
  if (!existsSync(binary)) return false
  const observer = new SharedConnection(binary)
  const timeout = setTimeout(()=>observer.close(), 5000)
  try {
    await observer.ready
    return await threadsIdle(observer.rpc) && observer.usable() && existsSync(binary)
  } finally {
    clearTimeout(timeout)
    observer.close()
  }
}

function packageVersion(path?:string) {
  return path?.match(/OpenAI\.Codex_([\d.]+)_/i)?.[1]
}

type BridgeOptions = {
  idle?: (binary:string) => Promise<boolean>
  retryMs?: number
  port: number
  path: string
  identify?: typeof identifyDesktop
  connect?: typeof upgrade
  start?: (binary:string) => ChildProcess
}

/** A per-login adapter from the desktop's loopback URL to Codex's own local service. */
export async function runBridge(options: BridgeOptions) {
  if (!/^\/[a-f0-9]{64}$/.test(options.path)) throw new Error('Invalid bridge configuration')
  const identify = options.identify ?? identifyDesktop
  const connect = options.connect ?? upgrade
  const start = options.start ?? ((binary:string) => spawnCli(binary, ['--listen', 'unix://'], false))
  const clients = new Set<Socket>()
  let backend: {child:ChildProcess,binary:string} | undefined
  let pending: string | undefined
  let retry: NodeJS.Timeout | undefined
  let checking: Promise<void> | undefined
  const idle = options.idle ?? idleBackend
  function clearPending() {
    pending = undefined
    clearTimeout(retry)
    retry = undefined
  }
  // Only a verified connection can request a new executable. An already working
  // proxy does not imply its service belongs to the current Windows package.
  function checkVersion(binary: string) {
    const owned = backend
    if (!owned || closed || owned.binary.toLowerCase()===binary.toLowerCase()) return
    pending = binary
    if (checking) return checking
    clearTimeout(retry)
    checking = (async () => {
      try {
        if (!await idle(binary) || closed || owned!==backend || pending!==binary) return
        const child = owned.child
        if (child.exitCode!==null || child.killed) return
        // Only this exact child can be stopped. Never scan for another user's
        // service or stop a daemon that the native proxy happened to reuse.
        const exited = new Promise<void>(resolve => child.once('exit',()=>resolve()))
        if (!child.kill()) return
        await Promise.race([exited,sleep(1800)])
      } catch { /* A busy or unreadable service is left alone. */ }
      finally {
        checking = undefined
        if (!closed && pending && backend) {
          retry = setTimeout(()=>{ if(pending) void checkVersion(pending) }, options.retryMs ?? 30000)
          retry.unref()
        }
      }
    })()
    return checking
  }
  let connecting = 0
  let closed = false
  let lastFailure = ''
  let connectedAt: number | undefined
  const server = createServer((req, res) => {
    // Only a nonsensitive local health signal is exposed. No HTTP control endpoint.
    if (req.method === 'GET' && req.url === options.path + '/health' && !req.headers.origin &&
        req.headers.host === loopback + ':' + port) {
      res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'})
      res.end(JSON.stringify({service:'RHarness.CodexBridge',pid:process.pid,connected:clients.size,
        connecting,connectedAt,lastFailure,ownedBackend:!!backend,backendVersion:packageVersion(backend?.binary),
        upgradePending:!!pending,pendingVersion:packageVersion(pending)}))
    } else res.writeHead(404).end()
  })
  server.on('upgrade', (req, raw, head) => {
    const client = raw as Socket
    const key = req.headers['sec-websocket-key']
    if (closed || connecting >= 4 || clients.size >= 24 || req.method !== 'GET' ||
        req.url !== options.path || req.headers.origin !== undefined ||
        req.headers.host !== loopback + ':' + port || client.remoteAddress !== loopback ||
        !client.remotePort || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        req.headers['sec-websocket-version'] !== '13' || !key || !/^[a-zA-Z0-9+/]{22}==$/.test(key)) {
      client.destroy()
      return
    }
    const controller = new AbortController()
    const signal = controller.signal
    const remotePort = client.remotePort
    connecting++
    client.pause()
    client.on('error', () => client.destroy())
    client.once('close', () => { controller.abort(); clients.delete(client) })
    void (async () => {
      let phase = 'desktop-identity'
      try {
        const binary = await identify(remotePort,port)
        if (signal.aborted || closed) return client.destroy()
        phase = 'backend-version'
        await checkVersion(binary)
        if (signal.aborted || closed) return client.destroy()
        phase = 'native-proxy'
        let proxy
        try {
          proxy = await connect(binary,key,signal)
        } catch {
          if (signal.aborted || closed) return client.destroy()
          // Reuse an existing service first. Start at most one backend here,
          // only for a verified client and only when the native socket is down.
          if (!backend) {
            const owned = backend = {child:start(binary),binary}
            const release = () => {
              if (backend === owned) { backend = undefined; clearPending() }
            }
            owned.child.once('error', release)
            owned.child.once('exit', release)
          }
          for (const ms of [150,300,600,1000,1500]) {
            await sleep(ms,undefined,{signal})
            if (closed) return client.destroy()
            try { proxy = await connect(binary,key,signal); break } catch { /* wait for socket startup */ }
          }
        }
        if (!proxy) throw new Error('Codex unavailable')
        if (signal.aborted || closed || proxy.child.exitCode !== null) {
          proxy.stop()
          return client.destroy()
        }
        client.once('close', proxy.stop)
        proxy.child.once('exit', () => client.destroy())
        proxy.output.once('end', () => client.destroy())
        clients.add(client)
        lastFailure = ''
        connectedAt = Date.now()
        client.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
          'Sec-WebSocket-Accept: ' + proxy.expected + '\r\n\r\n')
        if (proxy.pending.length) client.write(proxy.pending)
        if (head.length) proxy.input.write(head)
        proxy.output.pipe(client)
        client.pipe(proxy.input)
      } catch {
        if (!signal.aborted) lastFailure = phase
        client.destroy()
      } finally { connecting-- }
    })()
  })
  let port = options.port
  await new Promise<void>((accept, reject) => {
    server.once('error', reject)
    server.listen({port,host:loopback,exclusive:true}, () => {
      server.off('error',reject)
      accept()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No local port')
  port = address.port
  return {
    url: 'ws://' + loopback + ':' + port + options.path,
    close() {
      closed = true
      server.close()
      server.closeAllConnections()
      for (const client of clients) client.destroy()
      clearPending()
      const child = backend?.child
      if (child?.pid && child.exitCode === null && !child.killed) child.kill()
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const config = JSON.parse(readFileSync(join(root,'bridge.json'),'utf8'))
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw new Error('Invalid port')
  const bridge = await runBridge({port:config.port,path:config.path})
  // Windows Task Scheduler can stop the supervisor without its child. A
  // private, local marker lets the worker release its socket and CLI first.
  const shutdown = setInterval(() => {
    if (!existsSync(join(root,'stop.request'))) return
    clearInterval(shutdown)
    bridge.close()
  }, 500).unref()
  process.once('SIGTERM', () => bridge.close())
  process.once('SIGINT', () => bridge.close())
}
