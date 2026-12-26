import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'

export async function serveTeamWeb(req: IncomingMessage, res: ServerResponse, url: URL, bundle: string) {
  const script = url.pathname === '/rteam-web.js'
  if (req.method !== 'GET' || (!script && !['/rteam', '/rteam/'].includes(url.pathname))) return false
  const page = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content"><title>RTeam</title></head><body><div id="root"></div><script type="module" src="/rteam-web.js"></script></body></html>'
  const body = script ? await readFile(bundle).catch(() => undefined) : page
  res.writeHead(body ? 200 : 503, {
    'content-type': script ? 'text/javascript;charset=utf-8' : 'text/html;charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'",
  })
  res.end(body ?? 'RTeam web build unavailable')
  return true
}
