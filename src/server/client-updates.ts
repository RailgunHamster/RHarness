import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

const revisions = new Map<string, { stamp: string; revision: string }>()
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')

// The two entry bundles include their styles. Avoid hashing megabytes on every HEAD poll.
async function revisionOf(file: string) {
  const info = await stat(file, { bigint: true })
  const stamp = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')
  const known = revisions.get(file)
  if (known?.stamp === stamp) return known.revision
  const revision = hash(await readFile(file))
  revisions.set(file, { stamp, revision })
  return revision
}

export async function webEntry(path: string, file: string) {
  const revision = await revisionOf(file).catch(() => undefined)
  return revision ? path + '?v=' + revision : path
}

export async function serveWebEntry(req: IncomingMessage, res: ServerResponse, url: URL, file: string) {
  try {
    const head = req.method === 'HEAD'
    const body = head ? undefined : await readFile(file)
    const revision = body ? hash(body) : await revisionOf(file)
    const versioned = !head && url.searchParams.get('v') === revision
    const etag = '"' + revision + '"'
    const current = versioned && req.headers['if-none-match'] === etag
    res.writeHead(current ? 304 : 200, {
      'content-type': 'text/javascript;charset=utf-8',
      'cache-control': versioned ? 'private, max-age=86400, immutable' : 'no-store',
      'x-content-type-options': 'nosniff', etag, 'x-client-revision': revision,
    })
    res.end(current ? undefined : body)
  } catch {
    res.writeHead(503, { 'cache-control': 'no-store' })
    res.end('Web build unavailable')
  }
}

// Only build-generated public files are routable. Never expose a directory or follow a client-supplied path.
export async function serveAndroidUpdate(req: IncomingMessage, res: ServerResponse, path: string, dir: string, teamOnly: boolean) {
  const match = /^\/client-updates\/(RHarness|RTeam)\.(json|apk)$/.exec(path)
  if (!match || (teamOnly && match[1] !== 'RTeam') || !['GET', 'HEAD'].includes(req.method ?? '')) return false
  const name = match[1] + '.' + match[2]
  const apk = match[2] === 'apk'
  const data = await readFile(join(dir, 'client-updates', name)).catch(() => undefined)
  res.writeHead(data ? 200 : 404, {
    'content-type': apk ? 'application/vnd.android.package-archive' : 'application/json',
    ...(apk && data ? { 'content-disposition': 'attachment; filename="' + name + '"' } : {}),
    'content-length': data?.length ?? 0, 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : data)
  return true
}
