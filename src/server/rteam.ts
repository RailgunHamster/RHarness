import { ServerCore } from './server-core.ts'
import { teamProfile } from './server-profile.ts'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse } from 'node:http'
import { parseArgs } from 'node:util'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendJson } from './federation-http.ts'
import { serveMarkdownAsset } from './markdown-assets.ts'
export { codexBridgeStatus, grokBridgeStatus } from '../app/desktop-status.ts'

interface Options {
  stateDir: string
  port?: number
  origin?: string
  token?: string
}

const media: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', pdf: 'application/pdf',
}

async function documentRequest(req: IncomingMessage, res: ServerResponse, url: URL, asset: boolean) {
  const path = url.searchParams.get('path')?.replace(/:(\d+)(-\d+)?$/, '') ?? ''
  if (!path || path.startsWith('\\\\') || path.startsWith('//') || /^[a-z]+:\/\//i.test(path)) throw Error('需要本机文档路径')
  const base = url.searchParams.get('base')
  const file = await realpath(resolve(base ? dirname(base) : process.cwd(), path))
  const ext = extname(file).slice(1).toLowerCase()
  const info = await stat(file)
  if (info.isFile() && asset && Object.hasOwn(media, ext)) return serveMarkdownAsset(req, res, file, info, media[ext]!)
  if (info.isFile() && !asset && info.size <= 4 * 1024 * 1024 && /^(md|markdown|html?|txt|log|json|css|tsx?|jsx?|rs|xml|toml|ya?ml|csv|py|java|go|cs|cpp|h|sql)$/.test(ext)) {
    return sendJson(res, 200, { path, resolvedPath: file, content: await readFile(file, 'utf8') })
  }
  sendJson(res, 415, { error: '不支持此文件格式或文档超过 4 MB' })
}

const login = '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RTeam</title><form style="margin:15vh auto;padding:24px;max-width:360px;font:16px system-ui" method="post" action="/login"><h2>RTeam</h2><label>节点访问口令<br><input style="padding:12px;margin:14px 0" required type="password" name="key" autocomplete="current-password"></label> <button style="padding:12px">连接</button></form></html>'

function loginPage(res: ServerResponse, denied = false) {
  res.writeHead(denied ? 403 : 200, { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" })
  res.end(denied ? login.replace('<h2>RTeam</h2>', '<h2>口令有误，请重试</h2>') : login)
}

function equal(a: string, b: string) {
  const first = Buffer.from(a)
  const second = Buffer.from(b)
  return first.length === second.length && timingSafeEqual(first, second)
}

// The public distribution supplies only its access policy and local document adapter.
function teamGateway(core: ServerCore, options: Options, portOf: () => number) {
  const remote = options.origin ? new URL(options.origin) : undefined
  if (remote && (!/^https?:$/.test(remote.protocol) || remote.origin !== options.origin || (options.token?.length ?? 0) < 20))
    throw Error('RTEAM_ORIGIN 需要准确的 http(s) 源地址，RTEAM_TOKEN 至少 20 个字符')
  const sessions = new Map<string, number>()
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const host = req.headers.host
    const port = portOf()
    const local = !remote && (host === '127.0.0.1:' + port || host === 'localhost:' + port)
    const origin = local ? 'http://' + host : remote?.origin
    const deny = () => sendJson(res, 403, { error: '需要从 RTeam 节点登录' })
    if (!origin || (!local && host !== remote?.host) || (req.headers.origin && req.headers.origin !== origin)
      || req.headers['sec-fetch-site'] === 'cross-site') return deny()
    const url = new URL(req.url ?? '/', origin)
    const prefix = '/orchestrator/standalone/'
    const sub = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : ''
    if (sub === 'mcp' && req.method === 'POST') { await core.route(req, res, url, false); return }
    if (remote) {
      const stamp = Date.now()
      for (const [id, until] of sessions) if (until < stamp) sessions.delete(id)
      if (url.pathname === '/login' && req.method === 'POST' && req.headers.origin === origin) {
        let body = ''
        for await (const data of req) {
          body += data
          if (body.length > 4096) return deny()
        }
        if (!equal(new URLSearchParams(body).get('key') ?? '', options.token!)) return loginPage(res, true)
        const key = randomBytes(32).toString('hex')
        if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!)
        sessions.set(key, stamp + 86400000)
        res.writeHead(303, { location: '/rteam/', 'set-cookie': 'rteam=' + key + '; HttpOnly; Path=/; SameSite=Strict; Max-Age=86400' + (remote.protocol === 'https:' ? '; Secure' : '') })
        res.end()
        return
      }
      const session = /(?:^|;\s*)rteam=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
      if (!session || !sessions.has(session)) return req.method === 'GET' && !sub ? loginPage(res) : deny()
    }
    const sameSite = req.headers['x-orchestrator-request'] === '1'
    if (await core.route(req, res, url, sameSite)) return
    const asset = sub === 'markdown/asset'
    if ((asset || (sub === 'markdown/read' && sameSite)) && ['GET','HEAD'].includes(req.method ?? '')) {
      if (asset && !sameSite && req.headers['sec-fetch-site'] !== 'same-origin' && !req.headers.referer?.startsWith(origin + '/')) return deny()
      return documentRequest(req, res, url, asset)
    }
    sendJson(res, 404, { error: 'RTeam 路由不存在' })
  }
  return handle
}

export async function startTeam(options: Options) {
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
  const core = new ServerCore(teamProfile(), { stateDir: options.stateDir })
  let port = options.port ?? 4328
  const baseUrl = () => options.origin || 'http://127.0.0.1:' + port
  try {
    const handler = teamGateway(core, options, () => port)
    await core.coordination(fileURLToPath(new URL('./rteam-web.js', import.meta.url)), { stateDir: options.stateDir, baseUrl })
    port = await core.listen(options.origin ? '0.0.0.0' : '127.0.0.1', port, handler)
    return { url: baseUrl(), close: () => core.close() }
  } catch (error) {
    await core.close()
    throw error
  }
}

/** Probe loopback only. Never start a competing service after a timeout or disabled plugin. */
export async function existingCoordinator(port = 4318) {
  const origin = 'http://127.0.0.1:' + port
  let response: Response
  try {
    response = await fetch(origin + '/rteam/status', { redirect: 'error', signal: AbortSignal.timeout(4500) })
  } catch (error) {
    if ((error as { cause?: {code?: string} }).cause?.code === 'ECONNREFUSED') return
    throw Error('本机节点响应超时或不可访问，未启动第二个协调中介')
  }
  if (!response.ok) throw Error('本机节点尚未支持 RTeam，请先更新节点')
  const status = await response.json() as { product?: string; coordinator?: boolean; protocol?: number }
  if (!['RHarness','RTeam'].includes(status.product ?? '') || status.protocol !== 1) throw Error('节点协议不兼容')
  if (!status.coordinator) throw Error('节点的协调中介未启用，请先启用插件')
  return origin + '/rteam/'
}

export async function launchTeam() {
  const { values } = parseArgs({ options: {
    profile: { type: 'string' }, port: { type: 'string', short: 'p' }, 'state-dir': { type: 'string', short: 'd' },
  } })
  const port = Number(values.port ?? process.env.RTEAM_PORT ?? 4328)
  const existing = process.env.RTEAM_INDEPENDENT === '1' ? undefined :
    await existingCoordinator(Number(process.env.RHARNESS_PORT || 4318)) ??
    await existingCoordinator(port)
  if (existing) {
    console.log('RTeam 已复用现有协调中介  ' + existing)
  } else {
    const app = await startTeam({
      stateDir: values['state-dir'] || process.env.RTEAM_STATE || join(homedir(), '.rteam'),
      port, origin: process.env.RTEAM_ORIGIN, token: process.env.RTEAM_TOKEN,
    })
    console.log('RTeam  ' + app.url + '/rteam/')
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void app.close() })
  }
}

if (process.argv[1] && /[\\/]rteam\.(?:js|ts)$/.test(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await launchTeam()
