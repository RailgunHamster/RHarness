import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Federation } from './federation.ts'

export async function readJsonBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buf = Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) throw new Error(`Request exceeds ${maxBytes} bytes`)
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** Both hosts apply their own listener and authentication policy before forwarding here. */
export async function federationHttp(req: IncomingMessage, res: ServerResponse, url: URL, sub: string,
  fed: Federation | undefined, enabled: boolean, sameSite: boolean) {
  if (sub === 'mcp' && req.method === 'POST') {
    if (!fed || !enabled) { sendJson(res, 503, { error: 'RHarness MCP 服务未启用' }); return }
    try {
      const body = await readJsonBody(req, 1024 * 1024)
      await fed.mcp.serveHttp(req, res, body)
    } catch (e) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: e instanceof Error ? e.message : 'Invalid JSON' } })
    }
    return
  }
  if (sub === 'federation/peer' && req.method === 'POST') {
    if (!fed || !enabled) { sendJson(res, 503, { error: '协调中介服务未运行' }); return }
    try {
      const envelope = await readJsonBody(req, 48 * 1024 * 1024)
      const reply = await fed.receivePeer(envelope)
      sendJson(res, reply ? 200 : 403, reply ?? { error: '需要已配对设备组的签名凭证' })
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '跨节点请求失败' })
    }
    return
  }
  if (sub.startsWith('federation/')) {
    if (!sameSite) { sendJson(res, 403, { error: '仅允许从同源 RHarness 面板访问协调中介' }); return }
    if (!enabled) { sendJson(res, 404, { error: '协调中介插件已停用，请在插件中心启用' }); return }
    if (!fed) { sendJson(res, 503, { error: '协调中介服务未运行' }); return }
    try {
      const op = sub.slice('federation/'.length)
      if (req.method === 'POST' && op === 'fs/upload') {
        const maxBytes = 32 * 1024 * 1024
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.length
          if (total > maxBytes) {
            sendJson(res, 413, { error: '上传文件超过 32 MB 限制' })
            return
          }
          chunks.push(buf)
        }
        const fileName = String(url.searchParams.get('name') ?? '').trim() || 'upload.bin'
        const deviceId = String(url.searchParams.get('deviceId') ?? '').trim()
        const targetDir = String(url.searchParams.get('targetDir') ?? '').trim()
        const uploaded = await fed.uploadDeviceFile(
          deviceId || undefined,
          fileName,
          Buffer.concat(chunks, total),
          targetDir || undefined,
        )
        sendJson(res, 200, uploaded)
        return
      }
      const data = req.method === 'POST' ? await readJsonBody(req, 512 * 1024) : Object.fromEntries(url.searchParams)
      if (req.method === 'GET' && op === 'stream') {
        const sessionId = String(url.searchParams.get('id') ?? '').trim()
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.flushHeaders?.()
        const ac = new AbortController()
        req.on('close', () => ac.abort())
        res.on('close', () => ac.abort())
        const writeEvent = (event: string, payload: unknown) => {
          if (ac.signal.aborted || res.writableEnded) return
          try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`) } catch { ac.abort() }
        }
        const ping = setInterval(() => {
          if (ac.signal.aborted || res.writableEnded) return
          try { res.write(': ping\n\n') } catch { ac.abort() }
        }, 15_000)
        ping.unref()
        ac.signal.addEventListener('abort', () => {
          clearInterval(ping)
          if (!res.writableEnded) { try { res.end() } catch {} }
        })
        void fed.streamSession(sessionId, writeEvent, ac.signal).catch(() => ac.abort())
        return
      }
      if (req.method === 'POST' && op === 'pair') {
        const { code } = z.object({ code: z.string().trim().toLowerCase().regex(/^[0-9a-f]{16}$/) }).strict().parse(data)
        const ok = fed.registry ? (await fed.registry.dsh.redeem(code)).ok : false
        if (!ok) throw new Error('配对码无效或已过期，请重新获取')
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && op === 'unpair') {
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 200, await fed.call(req.method ?? '', op, data))
    } catch (e) {
      sendJson(res, 400, { error: e instanceof z.ZodError ? '会话请求格式不正确' : e instanceof Error ? e.message : '会话操作失败' })
    }
    return
  }
}
