import { serveWebEntry, webEntry } from './client-updates.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'

export async function serveTeamWeb(req: IncomingMessage, res: ServerResponse, url: URL, bundle: string) {
  if (url.pathname === '/rteam-web.js' && (req.method === 'GET' || req.method === 'HEAD')) {
    await serveWebEntry(req, res, url, bundle)
    return true
  }
  if (req.method !== 'GET' || !['/rteam', '/rteam/'].includes(url.pathname)) return false
  const src = await webEntry('/rteam-web.js', bundle)
  const page = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content"><title>RTeam</title></head><body><div id="root"></div><script type="module" src="' + src + '"></script></body></html>'
  res.writeHead(200, {
    'content-type': 'text/html;charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'",
  })
  res.end(page)
  return true
}
