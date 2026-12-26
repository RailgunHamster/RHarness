import { createReadStream, type Stats } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { constants, getPriority, setPriority } from 'node:os'
import { pipeline } from 'node:stream'
import { buildNodeCandidateEndpoints, type GroupClaim } from '../app/device-group.ts'
import type { WorkerNodeRecord } from '../app/worker-nodes.ts'

const baseHeaders = {
  'accept-ranges': 'bytes',
  'cache-control': 'private, max-age=30',
  'x-content-type-options': 'nosniff',
}

/**
 * Windows Task Scheduler can launch the web worker at BelowNormal. On a
 * saturated host even tiny ranges then wait seconds for the event loop.
 * Cover the hub listener (otherwise even accepting a first request can
 * starve) or the lifetime of overlapping playback requests on a peer.
 */
export function videoTransferPriority(priority = { read: () => getPriority(), write: (n: number) => setPriority(n) }) {
  const { PRIORITY_BELOW_NORMAL: background, PRIORITY_NORMAL: normal } = constants.priority
  let active = 0
  let restore: NodeJS.Timeout | undefined
  return (resource: { destroyed?: boolean; once(event: 'close', listener: () => void): unknown }) => {
    if (resource.destroyed) return
    if (restore) {
      clearTimeout(restore)
      restore = undefined
    } else if (active === 0) {
      try {
        if (priority.read() !== background) return
        priority.write(normal)
      } catch { return } // Scheduling is optional, including under a restricted service account.
    }
    active++
    resource.once('close', () => {
      if (--active) return
      restore = setTimeout(() => {
        restore = undefined
        try {
          // Preserve a different priority explicitly set during playback.
          if (priority.read() === normal) priority.write(background)
        } catch { /* the process may be shutting down */ }
      }, 5000)
      restore.unref()
    })
  }
}

function byteRange(value: string | undefined, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value?.trim() ?? '')
  // Ignore malformed or multipart ranges per HTTP semantics. A valid but
  // unsatisfiable range must never start a full download instead.
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start > end || start >= size ? null : { start, end }
}

/** Serve only paths already resolved and allowed by the Markdown endpoint. */
export function serveMarkdownAsset(req: IncomingMessage, res: ServerResponse, path: string, stat: Stats, mime: string) {
  const etag = `"${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}"`
  const modified = stat.mtime.toUTCString()
  const headers: Record<string, string | number> = {
    ...baseHeaders, 'content-type': mime, etag, 'last-modified': modified,
  }
  if (mime === 'image/svg+xml' || mime.startsWith('text/html')) {
    headers['content-security-policy'] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
  }
  const validator = req.headers['if-range']
  const range = req.method !== 'HEAD' && (!validator || validator === etag || validator === modified)
    ? byteRange(req.headers.range, stat.size) : undefined
  if (range === null) {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${stat.size}`, 'content-length': 0 })
    res.end()
    return
  }
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${stat.size}`
  headers['content-length'] = range ? range.end - range.start + 1 : stat.size
  res.writeHead(range ? 206 : 200, headers)
  if (req.method === 'HEAD' || !stat.size) {
    res.end()
    return
  }
  // pipeline closes the file on cancellation (e.g. the player seeks elsewhere).
  pipeline(createReadStream(path, range ?? { end: stat.size - 1 }), res, () => {})
}

/** Reuse only currently advertised routes. A peer's LAN address may be
 * unreachable from the hub even while its paired Tailscale address works. */
export function markdownEndpoints(candidates: string[], tailscaleIps: string[] = [], working?: string): string[] {
  const rank = (ep: string) => {
    if (working === ep) return 0
    try { if (tailscaleIps.includes(new URL(ep).hostname)) return 1 } catch {}
    return 2
  }
  return candidates.toSorted((a, b) => rank(a) - rank(b))
}

/** Try an exact signed device hint before polling the OS for every network
 * interface. Only fall back to discovery if the signed addresses don't work. */
export function* markdownSources(
  hint: string, registered: () => WorkerNodeRecord[], working: ReadonlyMap<string, string>,
  members?: () => Pick<GroupClaim, 'deviceId' | 'deviceName' | 'endpoints' | 'tailscaleIps'>[],
) {
  const tried = new Set<string>()
  if (hint && members) {
    const peer = members().find(m => m.deviceId.toLowerCase() === hint || m.deviceName.toLowerCase() === hint)
    if (peer) {
      const advertised = peer.endpoints.filter(ep => /^https?:\/\//i.test(ep))
      const endpoints = markdownEndpoints(advertised, peer.tailscaleIps, working.get(peer.deviceId))
      const first = endpoints[0]
      if (first) {
        tried.add(first.replace(/\/+$/, ''))
        yield { name: peer.deviceName, key: peer.deviceId, endpoints: [first] }
      }
    }
  }
  const matches = (n: WorkerNodeRecord) => !!hint && (n.name.toLowerCase().includes(hint) ||
    n.id.toLowerCase() === hint || n.deviceId?.toLowerCase() === hint)
  const nodes = registered()
    .filter(n => n.id !== 'local' && n.status === 'online' && n.url && n.url !== 'local')
    .sort((a, b) => Number(matches(b)) - Number(matches(a)))
  for (const node of nodes) {
    const key = node.deviceId || node.id
    const endpoints = markdownEndpoints(buildNodeCandidateEndpoints(node), node.tailscaleIps, working.get(key))
      .filter(ep => !tried.has(ep.replace(/\/+$/, '')))
    if (endpoints.length) yield { name: node.name, key, endpoints }
  }
}

type AssetResult = 'served' | 'missing' | 'unreachable'

/**
 * Relay byte ranges with backpressure. Bound connection setup and stalls, never
 * the total playback time. After headers commit, a new range must come from the
 * browser, never by splicing bytes from another node onto this response.
 */
export function proxyMarkdownAsset(req: IncomingMessage, res: ServerResponse, url: string, mime: string): Promise<AssetResult> {
  if (res.destroyed) return Promise.resolve('served')
  return new Promise(resolve => {
    const headers: Record<string, string> = { 'x-orchestrator-request': '1', 'accept-encoding': 'identity' }
    if (typeof req.headers.range === 'string') headers.range = req.headers.range
    if (typeof req.headers['if-range'] === 'string') headers['if-range'] = req.headers['if-range']
    const request = /^https:/i.test(url) ? httpsRequest : httpRequest
    const upstream = request(url, { method: req.method, headers })
    const timer = setTimeout(() => upstream.destroy(new Error('Asset response timeout')), 6000)
    let settled = false
    const cancel = () => { upstream.destroy(); finish('served') }
    const finish = (result: AssetResult) => {
      settled = true
      clearTimeout(timer)
      res.off('close', cancel)
      resolve(result)
    }
    res.once('close', cancel)
    upstream.once('error', () => {
      if (settled) return
      if (res.headersSent) res.destroy()
      finish(res.destroyed || res.headersSent ? 'served' : 'unreachable')
    })
    upstream.once('response', remote => {
      const status = remote.statusCode
      if (res.destroyed || (status !== 200 && status !== 206 && status !== 416)) {
        remote.destroy()
        finish(res.destroyed ? 'served' : status === 404 ? 'missing' : 'unreachable')
        return
      }
      const out: Record<string, string> = { ...baseHeaders, 'content-type': mime }
      for (const name of ['content-length', 'content-range', 'content-security-policy', 'last-modified', 'etag']) {
        const value = remote.headers[name]
        if (typeof value === 'string') out[name] = value
      }
      res.writeHead(status, out)
      // A slow browser can intentionally pause the upstream socket.
      remote.setTimeout(30_000, () => {
        if (!remote.isPaused()) remote.destroy(new Error('Asset stream stalled'))
      })
      pipeline(remote, res, () => {})
      finish('served')
    })
    upstream.end()
  })
}
