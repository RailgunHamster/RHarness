import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { sharedCodexFile } from './federation-codex-shared.ts'

function installedDesktop() {
  if (process.platform !== 'win32') throw new Error('当前共享启动器支持 Windows 版 Codex 桌面端。')
  // Resolve the Store package every time. Its installation directory changes on update.
  const root = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation',
  ], {encoding:'utf8', windowsHide:true, timeout:15_000}).trim()
  const cli = join(root, 'app', 'resources', 'codex.exe')
  const desktop = join(root, 'app', 'ChatGPT.exe')
  if (!root || !existsSync(cli) || !existsSync(desktop)) throw new Error('未找到 Windows 版 Codex 桌面端及其配套 CLI。')
  return {desktop, cli}
}

async function listeningPort(child: ChildProcess) {
  // Bind port zero inside Codex so another program cannot take the port
  // between discovery and launch. Never forward backend output to the web.
  const lines = createInterface({input:child.stderr!})
  try {
    return await new Promise<number>((resolve, reject) => {
      const fail = () => { clearTimeout(timer); reject(new Error('Codex 共享后端未能启动，请检查桌面端版本。')) }
      const timer = setTimeout(fail, 15_000)
      child.once('error', fail)
      child.once('exit', fail)
      lines.on('line', line => {
        const match = /listening on:\s+ws:\/\/127\.0\.0\.1:(\d+)\s*$/.exec(line)
        if (!match) return
        clearTimeout(timer)
        resolve(Number(match[1]))
      })
    })
  } finally {
    lines.close()
    child.stderr!.resume()
  }
}

/**
 * The desktop accepts a WebSocket URL but does not send a bearer header.
 * Accept only its unpredictable per-launch path on loopback. After the
 * authenticated upgrade, pipe frames without decoding any desktop traffic.
 */
export async function desktopTransport(port: number, token: string) {
  const path = '/' + randomBytes(32).toString('hex')
  const server = createServer((_, res) => res.writeHead(404).end())
  const connected = Promise.withResolvers<void>()
  const clients = new Set<import('node:stream').Duplex>()
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key']
    if (req.method !== 'GET' || req.url !== path || req.headers.origin !== undefined ||
        req.headers.upgrade?.toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
      socket.destroy()
      return
    }
    clients.add(socket)
    const upstream = request({
      host:'127.0.0.1', port, path:'/', agent:false,
      headers:{Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Version':'13',
        'Sec-WebSocket-Key':key, Authorization:'Bearer ' + token},
    })
    socket.on('error', () => socket.destroy())
    socket.once('close', () => { clients.delete(socket); upstream.destroy() })
    upstream.once('error', () => socket.destroy())
    upstream.once('response', res => { res.resume(); socket.destroy() })
    upstream.once('upgrade', (res, backend, pending) => {
      const accept = res.headers['sec-websocket-accept']
      if (!accept || socket.destroyed) { backend.destroy(); socket.destroy(); return }
      backend.on('error', () => backend.destroy())
      backend.once('close', () => socket.destroy())
      socket.once('close', () => backend.destroy())
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
      if (pending.length) socket.write(pending)
      if (head.length) backend.write(head)
      socket.pipe(backend).pipe(socket)
      connected.resolve()
    })
    upstream.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('无法打开本机桌面连接')
  return {
    url: 'ws://127.0.0.1:' + addr.port + path,
    connected: connected.promise,
    close() {
      server.close()
      server.closeAllConnections()
      for (const socket of clients) socket.destroy()
    },
  }
}

export async function launchCodexDesktop(install = installedDesktop(), notify: (status: string) => void = console.log) {
  const file = sharedCodexFile()
  const token = randomBytes(32).toString('hex')
  const backend = spawn(install.cli, [
    'app-server', '--listen', 'ws://127.0.0.1:0', '--ws-auth', 'capability-token',
    '--ws-token-sha256', createHash('sha256').update(token).digest('hex'),
  ], {windowsHide:true, stdio:['ignore','ignore','pipe']})
  let transport: Awaited<ReturnType<typeof desktopTransport>> | undefined
  const cleanup = () => {
    transport?.close()
    transport = undefined
    try {
      if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file)
    } catch { /* descriptor not installed */ }
    if (backend.exitCode === null && !backend.killed) backend.kill()
  }
  try {
    const port = await listeningPort(backend)
    transport = await desktopTransport(port, token)
    const env = {...process.env, CODEX_APP_SERVER_WS_URL:transport.url}
    const desktop = spawn(install.desktop, [], {env, stdio:'ignore', windowsHide:true})
    const exited = new Promise<void>((resolve, reject) => {
      desktop.once('error', () => reject(new Error('Codex 桌面端启动失败')))
      desktop.once('exit', () => resolve())
      backend.once('exit', () => reject(new Error('Codex 共享后端已退出')))
    })
    process.once('exit', cleanup)
    try {
      if (!await Promise.race([transport.connected.then(() => true), exited.then(() => false)])) {
        throw new Error('请先完全退出已有的 Codex 桌面客户端，再从共享入口启动。')
      }
      mkdirSync(dirname(file), {recursive:true, mode:0o700})
      const temp = file + '.' + process.pid + '.tmp'
      writeFileSync(temp, JSON.stringify({token, port, pid:backend.pid}), {mode:0o600, flag:'wx'})
      renameSync(temp, file)
      notify('Codex 桌面端已连接本机共享后端。')
      await exited
    } finally { process.off('exit', cleanup) }
  } finally { cleanup() }
}
