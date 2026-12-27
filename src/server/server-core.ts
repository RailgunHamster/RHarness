import { Context } from '@deepseek-ai/cordis'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import { federationPlugin, type Federation, type FederationOptions } from './federation.ts'
import { federationHttp, sendJson } from './federation-http.ts'
import { serveTeamWeb } from './team-web.ts'
import { dirname } from 'node:path'
import { receiveForwardedReport, receiveReport, reportTarget, type ReportStore } from './diagnostics.ts'
import { serveAndroidUpdate } from './client-updates.ts'
import type { ModuleId, ServerProfile } from './server-profile.ts'

type Stop = () => void | Promise<void>
type Api = (req: IncomingMessage, res: ServerResponse, url: URL, sub: string) => Promise<void>
type Install = (ctx: Context) => void | Stop

/** Limit draining time for open event streams on a release switch. */
export function closeStandaloneListener(server: ReturnType<typeof createServer> | HttpsServer, graceMs = 5000) {
  return new Promise<void>(done => {
    const deadline = setTimeout(() => server.closeAllConnections(), graceMs)
    deadline.unref()
    server.close(() => { clearTimeout(deadline); done() })
  })
}

/** One Cordis root owns the selected server's services, HTTP adapter and disposal. */
export class ServerCore {
  readonly ctx = new Context()
  private readonly active = new Set<ModuleId>()
  private readonly handlers = new Map<string, Api>()
  private coordinator?: Federation
  private bundle?: string
  private readonly plugins: Array<{ dispose(): Promise<unknown> }> = []
  private shutdown?: Promise<void>
  constructor(readonly profile: ServerProfile, private readonly reports?: ReportStore) {}
  has(id: ModuleId) { return this.profile.modules.includes(id) }
  status() { return { preset: this.profile.preset, source: this.profile.source, modules: [...this.active] } }

  async mount(id: ModuleId, install: Install) {
    if (!this.has(id)) return
    if (this.active.has(id)) throw Error('Duplicate node module ' + id)
    const plugin = await this.ctx.plugin({
      name: 'node-' + id,
      apply: (ctx: Context) => {
        const stop = install(ctx)
        this.active.add(id)
        ctx.effect(() => async () => {
          this.active.delete(id)
          await stop?.()
        })
      },
    })
    this.plugins.push(plugin)
    if (!this.active.has(id)) throw Error('Could not mount node module ' + id)
  }

  async mountApi(id: ModuleId, prefix: string, handler: Api) {
    await this.mount(id, () => {
      this.handlers.set(prefix, handler)
      return () => { this.handlers.delete(prefix) }
    })
  }

  async dispatch(req: IncomingMessage, res: ServerResponse, url: URL, sub: string) {
    const handler = this.handlers.get(sub.split('/')[0]!)
    if (!handler) return false
    await handler(req, res, url, sub)
    return true
  }

  async coordination(bundle: string, options?: FederationOptions) {
    const reports = this.reports
    if (reports) reports.peers = options?.peers
    if (options && this.has('coordinator')) {
      if (reports) options = { ...options,
        report: (source, json, buildId) => receiveForwardedReport(reports, source, json, buildId),
      }
      this.plugins.push(await this.ctx.plugin(federationPlugin, options))
      this.coordinator = (this.ctx as unknown as { get(key: string): Federation }).get('federation')
      if (!this.coordinator) throw Error('Coordinator startup failed')
      this.active.add('coordinator')
    }
    await this.mount('team-web', () => {
      this.bundle = bundle
      return () => { this.bundle = undefined }
    })
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL, sameSite: boolean, enabled = true) {
    const team = this.profile.preset === 'rteam'
    const path = url.pathname
    if (this.bundle && path.startsWith('/client-updates/') &&
      await serveAndroidUpdate(req, res, path, dirname(this.bundle), team)) return true
    if (req.method === 'GET' && path === '/rteam/status') {
      sendJson(res, 200, { product: team ? 'RTeam' : 'RHarness', coordinator: !!this.coordinator && enabled, protocol: 1 })
      return true
    }
    if (path.startsWith('/orchestrator/standalone/')) {
      const sub = path.slice('/orchestrator/standalone/'.length)
      if ((sub === 'federation/diagnostics/report' || sub === 'federation/diagnostics/target') && this.reports) {
        if (!sameSite || req.headers['x-orchestrator-request'] !== '1') sendJson(res, 403, { error: 'Same-origin request required' })
        else if (sub.endsWith('/target')) {
          if (req.method !== 'GET') sendJson(res, 405, { error: 'GET required' })
          else {
            try { sendJson(res, 200, reportTarget(this.reports)) }
            catch { sendJson(res, 503, { error: 'Report destination unavailable' }) }
          }
        } else await receiveReport(req, res, this.reports)
        return true
      }
      if (sub === 'server-profile' && req.method === 'GET') {
        sendJson(res, sameSite ? 200 : 403, sameSite ? this.status() : { error: 'Same-origin request required' })
        return true
      }
      if (sub.startsWith('federation/') || (sub === 'mcp' && req.method === 'POST')) {
        await federationHttp(req, res, url, sub, this.coordinator, enabled, sameSite)
        return true
      }
    }
    if (path === '/' && !this.has('workspace') && req.method === 'GET') {
      res.writeHead(302, { location: '/rteam/' })
      res.end()
      return true
    }
    return this.bundle ? serveTeamWeb(req, res, url, this.bundle) : false
  }

  async listen(host: string, port: number, handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>, before?: (server: ReturnType<typeof createServer>) => void) {
    const server = createServer((req, res) => {
      void handle(req, res).catch(() => {
        if (!res.headersSent) sendJson(res, 400, { error: '请求无效或文件无法读取' })
        else res.destroy()
      })
    })
    await this.mount('http', () => {
      before?.(server)
      return () => closeStandaloneListener(server)
    })
    await new Promise<void>((accept, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => { server.off('error', reject); accept() })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing TCP address')
    return address.port
  }

  /** Keep root facilities (agent registry, persistence) alive until Runtime has stopped. */
  async drain() {
    await Promise.all(this.plugins.splice(0).reverse().map(plugin => plugin.dispose()))
    this.active.clear()
  }

  close() {
    return this.shutdown ??= this.drain().then(() => this.ctx.fiber.dispose())
  }
}
