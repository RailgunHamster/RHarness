import type { IncomingMessage, ServerResponse } from 'node:http'
import { json } from '../app/http.ts'
import { NativeRuntime, PluginError } from './native-plugin.ts'

interface TranscriptResponse {
  format: 'json' | 'markdown'
  body: unknown
  next?: string | null
}

/** Serves the native read-only catalog using the existing web gateway's origin and operator checks. */
export class ConversationHistory {
  constructor(private readonly runtime: NativeRuntime) {}

  async serve(req: IncomingMessage, res: ServerResponse, url: URL, local: boolean) {
    try {
      const result = await this.runtime.request('conversations.reader', 'conversations.read', {
        path: url.pathname, query: url.search, verb: req.method, authorization: req.headers.authorization, local,
      }) as TranscriptResponse
      if (result.format === 'json') return json(res, 200, result.body)
      if (result.format !== 'markdown' || typeof result.body !== 'string') throw new PluginError('Invalid catalog response')
      if (result.next) res.setHeader('link', '<' + result.next + '>; rel="next"')
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(result.body)
    } catch (error) {
      const status = error instanceof PluginError ? error.status : 503
      if (status === 405) res.setHeader('allow', 'GET')
      json(res, status, {error: error instanceof Error ? error.message : 'Native catalog unavailable'})
    }
  }

}
