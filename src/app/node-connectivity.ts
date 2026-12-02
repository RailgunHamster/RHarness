import { randomBytes, randomUUID } from 'node:crypto'
import { sha256Hex, signOperation, validOperation, type DeviceIdentityRecord, type PeerOperation } from './device-group.ts'

export interface LinkPeer { id: string; name: string; endpoints: string[]; key?: string }
type NodeLabel = Pick<LinkPeer, 'id' | 'name'>
export type LinkState = 'online' | 'unreachable' | 'unverified' | 'no-route'
export interface LinkReading {
  target: string; state: LinkState; at: string; lastSuccess?: string; endpoint?: string
  samples: number[]; lost: number; median?: number; queued?: number; cooldownMs?: number; downloadMbps?: number
  attempts: { url: string; error: string; ms: number }[]
}
export interface LinkRow { source: string; links: LinkReading[] }
export interface NetworkHealth { self: string; nodes: NodeLabel[]; at: string; row: LinkRow }
export interface NetworkReport extends NetworkHealth { rows: LinkRow[]; missing: { source: string; reason: string }[] }
type Load = { queued: number; cooldownMs: number }
type Action = 'echo' | 'sample' | 'row'
const domain = 'node-connectivity-v1', receipt = domain + '-receipt'
const sample = randomBytes(192 * 1024).toString('base64') // 256 KiB of fixed, non-user data
const checksum = sha256Hex(sample)
export function diagnosticEndpoints(candidates: string[]) {
  const origins = new Set<string>()
  for (const input of candidates) {
    try {
      const u = new URL(input)
      if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash) origins.add(u.origin)
    } catch { /* Ignore incomplete registry entries. */ }
  }
  return [...origins]
}
const elapsed = (start: number) => Math.max(0.1, Math.round((performance.now() - start) * 10) / 10)
const failure = (e: unknown) => e instanceof Error
  ? String((e.cause as { code?: string } | undefined)?.code ?? (e.name === 'TimeoutError' ? 'timeout' : e.message)).slice(0, 120) : 'request failed'

async function mapLimited<T, R>(items: T[], fn: (item: T) => Promise<R>) {
  const result: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) { const i = next++; result[i] = await fn(items[i]!) }
  }))
  return result
}

/** Shares short-lived observations across dashboards. Only paired reporters can request a single non-recursive row. */
export class NodeConnectivity {
  private stopSignal = new AbortController()
  private seen = new Map<string, { at: string; url: string }>()
  private cache = new Map<string, { until: number; result: Promise<unknown> }>()
  constructor(private identity: () => DeviceIdentityRecord, private peers: () => LinkPeer[], private load: () => Load) {}
  close() { this.stopSignal.abort() }
  private shared<T>(key: string, ttl: number, run: () => Promise<T>): Promise<T> {
    const now = Date.now()
    for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k)
    const current = this.cache.get(key)
    if (current) return current.result as Promise<T>
    const entry = { until: Infinity, result: run() }
    this.cache.set(key, entry)
    entry.result.then(() => { entry.until = Date.now() + ttl }, () => this.cache.delete(key))
    return entry.result
  }
  private async call(peer: LinkPeer, url: string, action: Action, identity: DeviceIdentityRecord) {
    const proof = signOperation(identity, randomUUID(), domain, [peer.id, action])
    const start = performance.now()
    const response = await fetch(url + '/orchestrator/standalone/network/peer', {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, proof }), signal: AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(action === 'row' ? 45_000 : action === 'sample' ? 3500 : 1500)]),
    })
    if (!response.ok) { await response.body?.cancel(); throw new Error('HTTP ' + response.status) }
    const data = await response.json()
    const ms = elapsed(start)
    if (data.proof?.key !== proof.key || !validOperation(data.proof, receipt, data.value, [peer.key!])) throw new Error('identity mismatch')
    if (action === 'sample' && (typeof data.payload !== 'string' || data.payload.length !== sample.length || sha256Hex(data.payload) !== data.value.checksum))
      throw new Error('invalid transfer sample')
    return { value: data.value, ms }
  }
  private async echo(peer: LinkPeer, url: string, identity: DeviceIdentityRecord) {
    if (peer.key) return this.call(peer, url, 'echo', identity)
    const start = performance.now()
    const res = await fetch(url + '/orchestrator/standalone/cluster-update/node-status', { redirect: 'error',
      headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(1500)]) })
    if (!res.ok) { await res.body?.cancel(); throw new Error('HTTP ' + res.status) }
    const data = await res.json()
    if (typeof data?.buildId !== 'string' || typeof data?.busy?.busy !== 'boolean') throw new Error('unexpected service')
    return { value: {}, ms: elapsed(start) }
  }
  private async measure(peer: LinkPeer, full: boolean, identity: DeviceIdentityRecord): Promise<LinkReading> {
    const previous = this.seen.get(peer.id)
    const urls = [...new Set(peer.endpoints)]
    if (!full && previous && urls.includes(previous.url)) urls.unshift(previous.url)
    const link: LinkReading = { target: peer.id, state: urls.length ? 'unreachable' : 'no-route', at: '', lastSuccess: previous?.at, samples: [], lost: 0, attempts: [] }
    for (const url of new Set(urls)) {
      this.stopSignal.signal.throwIfAborted()
      const start = performance.now()
      try {
        const { ms, value } = await this.echo(peer, url, identity)
        link.state = 'online'; link.endpoint = url; link.samples.push(ms)
        if (typeof value.queued === 'number') link.queued = value.queued
        if (typeof value.cooldownMs === 'number') link.cooldownMs = value.cooldownMs
        break
      } catch (e) {
        const error = failure(e)
        if (error.startsWith('HTTP ') || error === 'identity mismatch' || error === 'unexpected service' || e instanceof SyntaxError) link.state = 'unverified'
        link.attempts.push({ url, error, ms: elapsed(start) })
      }
    }
    if (link.endpoint) {
      const url = link.endpoint
      link.lastSuccess = new Date().toISOString()
      this.seen.set(peer.id, { at: link.lastSuccess, url })
      if (full) {
        for (let n = 0; n < 2; n++) {
          const start = performance.now()
          try { link.samples.push((await this.echo(peer, url, identity)).ms) }
          catch (e) { link.lost++; link.attempts.push({ url, ms: elapsed(start), error: failure(e) }) }
        }
        if (peer.key) {
          const start = performance.now()
          try { link.downloadMbps = Math.round(sample.length * 8 / (await this.call(peer, url, 'sample', identity)).ms / 100) / 10 }
          catch (e) { link.attempts.push({ url, ms: elapsed(start), error: '256 KiB: ' + failure(e) }) }
        }
      }
      const sorted = [...link.samples].sort((a, b) => a - b)
      link.median = Math.round((sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) * 5) / 10
    }
    link.at = new Date().toISOString()
    return link
  }
  private row(identity: DeviceIdentityRecord, peers: LinkPeer[], full: boolean): Promise<LinkRow> {
    return this.shared(JSON.stringify(['row', identity.deviceId, full, peers]), full ? 0 : 12_000, async () => ({
      source: identity.deviceId, links: await mapLimited(peers, peer => this.measure(peer, full, identity)),
    }))
  }
  private async snapshot(identity: DeviceIdentityRecord, peers: LinkPeer[], full: boolean): Promise<NetworkHealth> {
    const row = await this.row(identity, peers, full)
    const at = row.links.map(l => l.at).sort().at(-1) ?? new Date().toISOString()
    return { self: identity.deviceId, at, nodes: [{ id: identity.deviceId, name: identity.deviceName }, ...peers.map(({ id, name }) => ({ id, name }))], row }
  }
  health() { return this.snapshot(this.identity(), this.peers(), false) }
  test(): Promise<NetworkReport> {
    const identity = this.identity(), peers = this.peers()
    return this.shared(JSON.stringify(['test', identity.deviceId, peers]), 0, async () => {
      const health = await this.snapshot(identity, peers, true)
      const missing: NetworkReport['missing'] = [], rows = [health.row]
      await mapLimited(peers, async peer => {
        const endpoint = health.row.links.find(l => l.target === peer.id)?.endpoint
        if (!peer.key || !endpoint) { missing.push({ source: peer.id, reason: peer.key ? 'unreachable' : 'not-paired' }); return }
        try {
          const { value } = await this.call(peer, endpoint, 'row', identity)
          if (value.source !== peer.id || !Array.isArray(value.links)) throw new Error('invalid reporter')
          rows.push(value)
        } catch (e) { missing.push({ source: peer.id, reason: failure(e) }) }
      })
      return { ...health, at: new Date().toISOString(), rows, missing }
    })
  }
  async receive(input: Record<string, unknown>) {
    const action = input.action as Action, proof = input.proof as PeerOperation | undefined
    if (!proof || !['row', 'echo', 'sample'].includes(action)) return
    const identity = this.identity(), peers = this.peers().filter(p => p.key)
    if (!validOperation(proof, domain, [identity.deviceId, action], peers.map(p => p.key!))) return
    const value = action === 'row' ? await this.row(identity, peers, true) : action === 'sample' ? { checksum } : this.load()
    return { value, proof: signOperation(identity, proof.key, receipt, value), ...(action === 'sample' && { payload: sample }) }
  }
}
