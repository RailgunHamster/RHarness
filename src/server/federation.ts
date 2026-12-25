import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sameOrigin } from '../app/http.ts'
import { FederationAudit } from '../app/federation-audit.ts'
import type { SessionConnector } from '../app/federation-types.ts'

const id = z.string().regex(/^[\w-]{1,128}$/)
const label = z.string().trim().min(1).max(250)
const creation = z.object({title:label.optional(),cwd:z.string().trim().min(1).max(4096).optional(),
  provider:label.optional(),model:label.optional(),effort:label.optional()}).strict()
const message = z.object({id, text:z.string().trim().min(1).max(100000), requestId:z.uuid(), mode:z.enum(['steer','queue'])}).strict()
const binding = z.object({executor:id,auditor:id,prompt:z.string().trim().max(12000),auto:z.boolean(),maxReworks:z.int().min(0).max(5)}).strict()
const action = z.object({executor:id,action:z.enum(['submit','pause','resume','unbind','answer']),text:z.string().trim().max(12000).optional()}).strict()

// Evaluate BEFORE the standalone LAN handler normalizes the Host and Origin headers.
export function nativeOperator(req:IncomingMessage,port:number) {
  return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && sameOrigin(req,port) &&
    !Object.keys(req.headers).some(h=>h==='forwarded'||h.startsWith('x-forwarded-')||h==='x-real-ip')
}

/** One-time proof from an authenticated DSH owner. Pairing never transports DSH cookies. */
export class NativeBrowserSessions {
  private readonly sessions = new Map<string, number>()
  constructor(private readonly dsh:{location():Promise<{url:string}>;redeem(code:string):Promise<{ok:boolean}>}) {}
  async admit(req:IncomingMessage, res:ServerResponse, op:string, data:unknown) {
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)rh_native=([a-f0-9]{64})(?:;|$)/)?.[1]
    const path = 'HttpOnly; SameSite=Strict; Path=/orchestrator/standalone/federation/'
    for (const [key,until] of this.sessions) if (until <= Date.now()) this.sessions.delete(key)
    if (req.method === 'POST' && op === 'pair') {
      const {code} = z.object({code:z.string().trim().toLowerCase().regex(/^[0-9a-f]{16}$/)}).strict().parse(data)
      if (!(await this.dsh.redeem(code)).ok) throw new Error('配对码无效或已过期，请重新获取')
      const token = randomBytes(32).toString('hex')
      this.sessions.set(token,Date.now()+86400000)
      res.setHeader('Set-Cookie',`rh_native=${token}; Max-Age=86400; ${path}`)
      return {ok:true}
    }
    if (!cookie || !this.sessions.has(cookie)) {
      if (op === 'index' && req.method === 'GET') return {...await this.dsh.location(),pairing:true,sessions:[],bindings:[]}
      throw new Error('请先配对本机 DSH')
    }
    if (req.method === 'POST' && op === 'unpair') {
      this.sessions.delete(cookie)
      res.setHeader('Set-Cookie',`rh_native=; Max-Age=0; ${path}`)
      return {ok:true}
    }
    return undefined
  }
}

/** Native session coordinator. Its lifetime is independent of the selected Web view. */
export class Federation {
  private readonly audit: FederationAudit
  private readonly timer: ReturnType<typeof setInterval>
  private readonly heartbeat: ReturnType<typeof setInterval>
  private renewal: Promise<void> = Promise.resolve()
  private pending?: Promise<void>
  private watching = ''
  private refreshedAt = 0
  private closing = false
  constructor(dir:string, private connector:SessionConnector) {
    this.audit = new FederationAudit(dir,connector)
    this.timer = setInterval(() => this.schedule(),2000)
    this.heartbeat = setInterval(() => {void this.updateWatch().catch(() => {})},10000)
    this.heartbeat.unref()
    this.timer.unref()
    void this.updateWatch().catch(() => {})
    this.schedule()
  }

  private updateWatch() {
    const next = this.renewal.then(() => this.lease())
    this.renewal = next.catch(() => {this.refreshedAt = 0})
    return next
  }

  private async lease() {
    const ids = this.audit.list().filter(b => b.auto && b.phase !== 'paused').map(b => b.executor)
    const next = ids.join(',')
    if (next === this.watching && (!next || Date.now()-this.refreshedAt < 10000)) return
    await this.connector.watch(ids)
    this.watching = next; this.refreshedAt = Date.now()
  }

  private schedule() {
    if (this.pending || this.closing) return
    this.pending = this.audit.tick().catch(e => console.warn('RHarness review tick:',e.message))
      .finally(() => {this.pending = undefined})
  }

  async call(method:string, op:string, data:unknown):Promise<unknown> {
    if (this.closing) throw new Error('服务正在停止')
    if (method === 'GET') {
      if (op === 'index') return {...await this.connector.index(), bindings:this.audit.list()}
      if (op === 'view') return this.connector.view(z.object({id}).parse(data).id)
      if (op === 'models') return this.connector.models()
    }
    if (method !== 'POST') throw new Error('不支持的请求方式')
    switch (op) {
      case 'create': return this.connector.create(creation.parse(data))
      case 'send': {
        const m = message.parse(data)
        await this.connector.send(m.id,m.text,m.requestId,m.mode)
        break
      }
      case 'cancel': await this.connector.cancel(z.object({id}).strict().parse(data).id); break
      case 'bind': await this.audit.bind(binding.parse(data)); await this.updateWatch(); break
      case 'action': {
        const a = action.parse(data)
        await this.audit.action(a.executor,a.action,a.text)
        await this.updateWatch().catch(() => { this.refreshedAt = 0 })
        break
      }
      default: throw new Error('未知会话操作')
    }
    return {ok:true}
  }

  async close() {
    this.closing = true
    clearInterval(this.timer)
    clearInterval(this.heartbeat)
    await Promise.all([this.pending,this.renewal])
    if (this.watching) await this.connector.watch([]).catch(() => {})
    this.audit.close()
  }
}
