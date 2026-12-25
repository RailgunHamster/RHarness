import { request } from 'node:http'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readdir, readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { NativeView, NativeModel, NativeCreation, NativeIndex, NativeRuntimeAdapter, RuntimeCapabilities } from './federation-types.ts'

const descriptor = z.object({version:z.literal(1), port:z.number().int().min(1).max(65535), secret:z.string().regex(/^[a-f0-9]{64}$/)})

export const DSH_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: true,
  send: true,
  steer: true,
  queue: true,
  cancel: true,
  create: true,
  nativeOpen: true,
  concurrentControl: true,
}

/** Talk only to the same user's rotating loopback rendezvous; never forward a browser cookie or a user-supplied URL. */
export class DshConnector implements NativeRuntimeAdapter {
  readonly runtime = 'dsh' as const
  readonly label = 'DSH'
  readonly capabilities = DSH_CAPABILITIES
  private owner = randomUUID()
  private tsCache?: { at: number; map: Map<string, { createdAt?: number; updatedAt?: number }> }
  constructor(private file = join(homedir(), '.rharness', 'links', 'dsh-web.json')) {}

  private async scanLocalSessionTimestamps(): Promise<Map<string, { createdAt?: number; updatedAt?: number }>> {
    if (this.tsCache && Date.now() - this.tsCache.at < 8_000) return this.tsCache.map
    const map = new Map<string, { createdAt?: number; updatedAt?: number }>()
    const root = join(homedir(), '.dsh', 'sessions')
    try {
      const workspaces = await readdir(root, { withFileTypes: true })
      await Promise.all(workspaces.map(async ws => {
        if (!ws.isDirectory()) return
        const wsDir = join(root, ws.name)
        let entries
        try { entries = await readdir(wsDir, { withFileTypes: true }) } catch { return }
        await Promise.all(entries.map(async entry => {
          const full = join(wsDir, entry.name)
          try {
            const st = await stat(full)
            let createdAt = Math.round(st.birthtimeMs || st.ctimeMs)
            let updatedAt = Math.round(st.mtimeMs)
            if (entry.isDirectory()) {
              const inner = await readdir(full).catch(() => [] as string[])
              for (const name of inner) {
                if (!/jsonl|events|session/i.test(name)) continue
                const fst = await stat(join(full, name)).catch(() => undefined)
                if (!fst) continue
                const fb = Math.round(fst.birthtimeMs || fst.ctimeMs)
                const fm = Math.round(fst.mtimeMs)
                if (fb && (!createdAt || fb < createdAt)) createdAt = fb
                if (fm && fm > updatedAt) updatedAt = fm
              }
            }
            const id = entry.name.replace(/\.(?:jsonl|zstd|json).*$/i, '')
            if (id) map.set(id, { createdAt: createdAt || undefined, updatedAt: updatedAt || undefined })
          } catch {}
        }))
      }))
    } catch {}
    this.tsCache = { at: Date.now(), map }
    return map
  }

  private missingBridgeMessage(): string {
    const dshDir = join(homedir(), '.dsh')
    if (existsSync(dshDir)) {
      return '检测到本机已安装 DSH，但尚未启用「@rharness/native-session-bridge」插件（缺少 ~/.rharness/links/dsh-web.json）。'
    }
    return '未检测到 DSH 原生会话桥，请在本机 DSH 中启用连接器。'
  }

  private async call<T>(op: string, body: object = {}): Promise<T> {
    const key = await readFile(this.file,'utf8').then(s => descriptor.parse(JSON.parse(s))).catch(() => {
      throw Object.assign(new Error(this.missingBridgeMessage()),{notSent:true})
    })
    const json = JSON.stringify(body)
    return new Promise<T>((resolve, reject) => {
      const req = request({host:'127.0.0.1', port:key.port, path:'/'+op, method:'POST',
        headers:{authorization:`Bearer ${key.secret}`, 'content-type':'application/json','content-length':Buffer.byteLength(json)},
        signal:AbortSignal.timeout(op === 'create' ? 26000 : 12500)}, res => {
        const chunks: Buffer[] = []; let bytes=0
        res.on('data',(chunk:Buffer) => {
          if ((bytes += chunk.length) > 16*1024*1024) res.destroy(new Error('DSH 返回的数据过大'))
          else chunks.push(chunk)
        })
        res.on('error',reject)
        res.on('end',() => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (res.statusCode !== 200) throw new Error(value.error || `DSH ${res.statusCode}`)
            resolve(value)
          } catch (error) { reject(error) }
        })
      })
      req.on('error', e => reject(Object.assign(new Error(e.name === 'AbortError' ? 'DSH 请求超时，请先核对投递状态' : 'DSH 已断开，请检查本机会话桥'),{notSent:(e as NodeJS.ErrnoException).code === 'ECONNREFUSED'})))
      req.end(json)
    })
  }
  async probe() {
    try {
      const loc = await this.location()
      return { available: true, url: loc.url, detail: '已连接本机 DSH 会话桥' }
    } catch (err) {
      return { available: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }
  async index() {
    const res = await this.call<Omit<NativeIndex,'bindings'>>('index')
    const ts = await this.scanLocalSessionTimestamps()
    return {
      ...res,
      sessions: res.sessions.map(s => {
        const hit = ts.get(s.nativeSessionId ?? s.id)
        if (!hit) return s
        return {
          ...s,
          ...(s.createdAt ? {} : hit.createdAt ? { createdAt: hit.createdAt } : {}),
          ...(s.updatedAt ? {} : hit.updatedAt ? { updatedAt: hit.updatedAt } : {}),
        }
      }),
    }
  }
  location() { return this.call<{url:string}>('location') }
  redeem(code:string) { return this.call<{ok:boolean}>('redeem',{code}) }
  localPairingCode() { return this.call<{code:string}>('code') }
  models() { return this.call<{models:NativeModel[]}>('models') }
  view(id:string) { return this.call<NativeView>('view',{id}) }
  create(options:NativeCreation) { return this.call<{id:string}>('create',options) }
  async send(id:string,text:string,requestId:string,mode:'steer'|'queue'='queue') {
    const result = await this.call<{accepted:boolean}>('send',{id,text,requestId,mode})
    if (!result.accepted) throw new Error('DSH 未确认投递')
  }
  async cancel(id:string) { await this.call('cancel',{id}) }
  async rename(id:string,title:string) { await this.call('rename',{id,title}) }
  async watch(ids:string[]) { await this.call('watch',{ids,owner:this.owner}) }
}
