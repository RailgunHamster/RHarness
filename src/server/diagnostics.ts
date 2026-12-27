import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { cleanReport, reportBytes } from '../app/diagnostic-report.ts'
import { sendJson } from './federation-http.ts'

export interface ReportStore { stateDir: string; buildId?: () => string }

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

  // A lost acknowledgement can be retried without storing another copy.
  const id = createHash('sha256').update(JSON.stringify(report)).digest('hex').slice(0, 32)
  const file = 'bug-' + id + '.json'
  const dir = join(store.stateDir, 'bug-reports')
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const record = { receivedAt: new Date().toISOString(), buildId: store.buildId?.(), ...report }
    const temporary = join(dir, randomUUID() + '.tmp')
    try {
      await writeFile(temporary, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 })
      await rename(temporary, join(dir, file))
    } catch (error) {
      await unlink(temporary).catch(() => {})
      throw error
    }
    await pruneReports(dir).catch(() => {})
    sendJson(res, 200, { file })
  } catch { sendJson(res, 500, { error: 'Could not store report' }) }
}
