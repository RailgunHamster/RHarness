import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { isDataCenterNode, type GroupClaim } from '../app/device-group.ts'
import { callFederationPeer } from '../app/federation-peer.ts'
import type { FederationPeerContext } from './federation.ts'
import { cleanReport, reportBytes, type DiagnosticReport } from '../app/diagnostic-report.ts'
import { sendJson } from './federation-http.ts'

export interface ReportStore {
  stateDir: string
  buildId?: () => string
  peers?: FederationPeerContext
  target?: string
  directory?: string
}

interface Origin { deviceId: string; deviceName: string }

function destination(store: ReportStore) {
  const setting = (store.target ?? process.env.RHARNESS_REPORT_TARGET)?.trim() || 'auto'
  const self = store.peers?.identity()
  const local = { id: 'local', name: self?.deviceName || '', local: true }
  if (setting === 'local') return local
  const members = store.peers?.members() ?? []
  const automatic = setting === 'auto' || setting === 'hub'
  const matches = (node: Origin & { tags: string[] }) => automatic ? isDataCenterNode(node.tags)
    : node.deviceId === setting || node.deviceName === setting
  const remote = members.filter(matches)
  const here = !!self && matches(self)
  if (setting === 'auto' && !here && !remote.length) return local
  if (remote.length + Number(here) !== 1) throw Error('Missing or ambiguous report target')
  if (here) return local
  const peer = remote[0]!
  return { id: peer.deviceId, name: peer.deviceName, local: false, peer }
}

export function reportTarget(store: ReportStore) {
  const { id, name, local } = destination(store)
  return { id, name, local }
}

function reportFile(report: DiagnosticReport) {
  return 'bug-' + createHash('sha256').update(JSON.stringify(report)).digest('hex').slice(0, 32) + '.json'
}

export async function pruneReports(dir: string, now = Date.now()) {
  const files = (await readdir(dir)).filter(name => /^bug-[0-9a-f]{32}\.json$/.test(name))
  const entries = await Promise.all(files.map(async name => {
    const path = join(dir, name)
    const modified = (await stat(path).catch(() => null))?.mtimeMs ?? 0
    return { path, modified }
  }))
  await Promise.all(entries.sort((a, b) => b.modified - a.modified)
    .filter((entry, i) => i >= 100 || entry.modified < now - 30 * 86400000)
    .map(entry => unlink(entry.path).catch(() => {})))
}

// Write-only. The normal node access and same-origin guards run before this handler.
export async function receiveReport(req: IncomingMessage, res: ServerResponse, store: ReportStore) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST required' })
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    return sendJson(res, 415, { error: 'JSON required' })
  const tooLarge = () => {
    req.resume()
    sendJson(res, 413, { error: 'Report too large' })
  }
  if (Number(req.headers['content-length']) > reportBytes) return tooLarge()
  const chunks: Buffer[] = []
  let size = 0
  let report
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > reportBytes) return tooLarge()
      chunks.push(chunk)
    }
    report = cleanReport(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch { return sendJson(res, 400, { error: 'Invalid report' }) }

  try {
    const target = destination(store)
    const expected = req.headers['x-report-target']
    if (expected && expected !== target.id) return sendJson(res, 409, { error: 'Report destination changed' })
    const buildId = store.buildId?.()
    if ('peer' in target && target.peer && store.peers) {
      const result = await callFederationPeer<{ file: string }>(store.peers.identity(), target.peer,
        store.peers.endpoints(target.peer), { kind: 'diagnostic_report', json: JSON.stringify(report), buildId },
        AbortSignal.timeout(30000))
      if (result?.file !== reportFile(report)) throw Error('Invalid receipt')
      return sendJson(res, 200, { file: result.file, target: target.name })
    }
    const result = await saveReport(store, report, store.peers?.identity(), buildId)
    sendJson(res, 200, { ...result, target: target.name })
  } catch { sendJson(res, 503, { error: 'Report delivery not confirmed' }) }
}

// The signed peer command terminates here. It never forwards to another collector.
export async function receiveForwardedReport(store: ReportStore, source: GroupClaim, json: string, buildId?: string) {
  try {
    if (Buffer.byteLength(json) > reportBytes || !destination(store).local) throw Error()
    return await saveReport(store, cleanReport(JSON.parse(json)), source, buildId)
  } catch { throw Error('Report rejected by receiver') }
}

async function saveReport(store: ReportStore, report: DiagnosticReport, source: Origin | undefined, buildId?: string) {
  const file = reportFile(report)
  const dir = store.directory || process.env.RHARNESS_REPORT_DIR || join(store.stateDir, 'bug-reports')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const record = {
    receivedAt: new Date().toISOString(), buildId, receiverBuildId: store.buildId?.(),
    source: source && { deviceId: source.deviceId, deviceName: source.deviceName }, ...report,
  }
  // Atomically expose only complete files. Retries must not bump an older report to the top.
  const temporary = join(dir, randomUUID() + '.tmp')
  try {
    await writeFile(temporary, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 })
    await link(temporary, join(dir, file)).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
  } finally { await unlink(temporary).catch(() => {}) }
  await pruneReports(dir).catch(() => {})
  return { file }
}
