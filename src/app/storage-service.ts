import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { eventSchema, type AssistantEvent, type AssistantEvents } from './assistant-events.ts'
import { collectStorage, hasSmartConfig, snapshotSchema, startSelfTest, type Snapshot } from './storage-health.ts'
import { sha256Hex, signOperation, validOperation, type DeviceIdentityRecord, type PeerOperation } from './device-group.ts'
import { diagnosticEndpoints, type LinkPeer } from './node-connectivity.ts'
import { loadPrivatePack } from './private-pack.ts'

export const testInput = z.object({ node: z.string().min(1), device: z.string().regex(/^[0-9a-f]{24}$/), type: z.enum(['short','long']) })
const commands = z.discriminatedUnion('kind', [
  z.object({kind: z.enum(['read','refresh','events','delivery-status'])}),
  z.object({kind: z.literal('test'), id: z.uuid(), device: testInput.shape.device, type: testInput.shape.type}),
  z.object({kind: z.literal('deliver'), event: eventSchema}),
  z.object({kind: z.literal('snapshot'), value:snapshotSchema}),
])
type Command = z.infer<typeof commands>
const batch = z.array(snapshotSchema).max(30)
const domain = 'rh-storage-events-v1'
type Once = (key: string, digest: string, run: () => Promise<unknown>) => Promise<unknown>
type Options = {
  additionalEvents?: () => AssistantEvent[]
  db: () => AssistantEvents; identity: () => DeviceIdentityRecord; peers: () => LinkPeer[]; enabled: () => boolean
  once: Once; canDeliver: () => boolean; deliver: (event: AssistantEvent) => Promise<void>
}

/** Routes bounded, signed requests to the owner and keeps the last successful observations locally. */
export class StorageService {
  private refreshing?: Promise<Snapshot>
  private routes = new Map<string,string>()
  private stop = new AbortController()
  private eventsJob?: Promise<void>
  private backgroundJob?: Promise<void>
  private replicas = new Set<Promise<unknown>>()
  private readonly exec = promisify(execFile)
  constructor(private options: Options) {}
  async close() { this.stop.abort(); await Promise.allSettled([this.backgroundJob, this.eventsJob, this.refreshing,...this.replicas]) }
  nodes() {
    const me = this.options.identity()
    return [{id:me.deviceId,name:me.deviceName}, ...this.options.peers().map(({id,name}) => ({id,name}))]
  }
  resolve(node: string) {
    const nodes = this.nodes(), match = nodes.filter(n => n.id === node || n.name.toLowerCase() === node.toLowerCase())
    if (match.length !== 1) throw new Error('Unknown or ambiguous node')
    return match[0]!
  }
  cached() { return this.nodes().map(n => ({ ...n, snapshot: this.options.db().history(n.id)[0] })) }
  private async local(cmd: Command, issuer: string): Promise<unknown> {
    const self = this.options.identity().deviceId, db = this.options.db()
    if (cmd.kind === 'events') return [...db.list(self), ...(this.options.additionalEvents?.() ?? [])]
      .sort((a,b) => b.at.localeCompare(a.at)).slice(0,50)
    if (cmd.kind === 'delivery-status') return this.options.canDeliver()
    if (cmd.kind === 'deliver') {
      if (cmd.event.origin !== issuer || cmd.event.severity !== 'critical' || !this.options.canDeliver()) throw new Error('Delivery unavailable')
      if (db.flag('sent/' + cmd.event.id) !== 'yes') {
        await this.options.deliver(cmd.event)
        db.flagAs('sent/' + cmd.event.id, 'yes')
      }
      return true
    }
    if (!this.options.enabled()) throw new Error('Storage plugin is disabled')
    if (cmd.kind === 'snapshot') { db.save(issuer,cmd.value,false); return true }
    if (cmd.kind === 'test') {
      const receipt = await this.options.once('storage/' + issuer + '/' + cmd.id, sha256Hex(JSON.stringify(cmd)), async () => {
        const last = db.history(self)[0], disk = last?.disks.find(d => d.id === cmd.device)
        const result = await startSelfTest(cmd.device, cmd.type, last)
        db.flagAs('test/' + cmd.device,JSON.stringify({type:cmd.type,startedAt:result.startedAt,test:disk?.test,hours:disk?.testHours,state:'started'}))
        return result
      })
      if ((receipt as {state:string}).state !== 'done') throw new Error('自检操作状态待核对，请手动刷新')
      return receipt
    }
    if (cmd.kind === 'refresh') {
      this.refreshing ??= collectStorage(db.history(self)[0]).then(s => {
        for (const d of s.disks) {
          const saved = db.flag('test/' + d.id)
          if (!saved) continue
          const t = JSON.parse(saved)
          if (d.state === 'awake' && !['passed','failed'].includes(t.state)) {
            if (d.remaining !== undefined) t.state = 'running'
            else if (d.testPassed !== undefined && (t.state === 'running' || d.test !== t.test || d.testHours !== t.hours)) t.state = d.testPassed ? 'passed' : 'failed'
            else t.state = 'check-log'
            db.flagAs('test/' + d.id,JSON.stringify(t))
          }
          d.requested = {type:t.type,startedAt:t.startedAt,state:t.state}
        }
        db.save(self,s)
        const push = Promise.allSettled(this.options.peers().map(p => this.call(p.id,{kind:'snapshot',value:s})))
        this.replicas.add(push); void push.finally(() => this.replicas.delete(push))
        return s
      }).finally(() => { this.refreshing = undefined })
      await this.refreshing
    }
    return db.history(self, 30)
  }
  async receive(input: Record<string, unknown>) {
    const identity = this.options.identity(), proof = input.proof as PeerOperation
    const peer = this.options.peers().find(p => p.key === proof?.issuer)
    if (!peer?.key || !validOperation(proof, domain, [identity.deviceId,input.command], [peer.key])) return
    let result: {value?: unknown; error?: string}
    try { result = { value: await this.local(commands.parse(input.command), peer.id) } }
    catch (e) { result = { error: e instanceof Error ? e.message : 'Request failed' } }
    return { result, proof: signOperation(identity, proof.key, domain + '/reply', result) }
  }
  private async call(node: string, cmd: Command): Promise<unknown> {
    const identity = this.options.identity()
    if (node === identity.deviceId) return this.local(cmd, node)
    const peer = this.options.peers().find(p => p.id === node)
    if (!peer?.key) throw new Error('Unknown peer')
    const proof = signOperation(identity, randomUUID(), domain, [node,cmd])
    const endpoints = diagnosticEndpoints([this.routes.get(node) ?? '', ...peer.endpoints])
    for (const url of endpoints) {
      this.stop.signal.throwIfAborted()
      let result
      try {
        // A short connect/response budget for cached reads. A refresh may take longer on the owner.
        const timeout = cmd.kind === 'refresh' ? 65_000 : cmd.kind === 'test' ? 30_000 : cmd.kind === 'deliver' ? 12_000 : 1800
        const r = await fetch(url + '/orchestrator/standalone/storage/peer', {method:'POST', redirect:'error',
          headers:{'content-type':'application/json'}, body:JSON.stringify({proof,command:cmd}),
          signal:AbortSignal.any([this.stop.signal,AbortSignal.timeout(timeout)])})
        if (!r.ok) { await r.body?.cancel(); continue }
        const data = await r.json()
        if (data.proof?.key !== proof.key || !validOperation(data.proof,domain + '/reply',data.result,[peer.key])) continue
        this.routes.set(node,url); result = data.result
      } catch { continue }
      if (result.error) throw new Error(String(result.error))
      return result.value
    }
    throw new Error('节点不可达或尚未支持此功能')
  }
  async read(node: string, refresh = false) {
    const n = this.resolve(node), db = this.options.db()
    try {
      if (refresh && n.id !== this.options.identity().deviceId) await this.call(n.id,{kind:'read'})
      const history = batch.parse(await this.call(n.id,{kind:refresh ? 'refresh' : 'read'}))
      if (n.id !== this.options.identity().deviceId) for (const s of history) db.save(n.id,s,false)
      return { ...n, history, snapshot:history[0] }
    } catch (e) {
      const history = db.history(n.id,30)
      return { ...n, history, snapshot:history[0], error: e instanceof Error ? e.message : 'Unavailable' }
    }
  }
  test(node: string, device: string, type: 'short'|'long', id: string) {
    return this.call(node, {kind:'test',device,type,id})
  }
  syncEvents() {
    this.eventsJob ??= Promise.allSettled(this.options.peers().map(async p => {
      const rows = z.array(eventSchema).max(50).parse(await this.call(p.id,{kind:'events'}))
      for (const event of rows) if (event.origin === p.id) this.options.db().publish(p.id,event,false)
    })).then(() => {}).finally(() => { this.eventsJob = undefined })
    return this.eventsJob
  }
  tick() {
    this.backgroundJob ??= this.background().catch(() => {}).finally(() => { this.backgroundJob = undefined })
    return this.backgroundJob
  }
  private async background() {
    const db = this.options.db(), self = this.options.identity().deviceId
    if (this.options.enabled() && process.platform === 'win32' && hasSmartConfig()) await this.readWindowsEvents(self).catch(() => {})
    for (const event of db.pending()) {
      if (loadPrivatePack()?.manifest.storageHealth?.feishuCritical === false && ['storage','smartd'].includes(event.source)) {db.delivered(event.id); continue}
      this.stop.signal.throwIfAborted()
      let node = db.flag('via/' + event.id)
      if (!node) {
        for (const n of this.nodes()) {
          if (await this.call(n.id,{kind:'delivery-status'}).catch(() => false)) { node = n.id; break }
        }
        if (!node) break
        db.flagAs('via/' + event.id,node)
      }
      try {
        await this.call(node,{kind:'deliver',event})
        db.delivered(event.id)
      } catch { /* Keep this event pending and allow other destinations to make progress. */ }
    }
  }
  private async readWindowsEvents(self: string) {
    // Only read the existing Application event log. This path never interrogates a disk or starts a test.
    const db = this.options.db(), cursor = Number(db.flag('smartd-cursor') ?? -1)
    if (!Number.isSafeInteger(cursor)) return
    const filter = cursor < 0 ? "Provider[@Name='smartd']" : "Provider[@Name='smartd'] and EventRecordID>" + cursor
    const query = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
      "$v=@(Get-WinEvent -LogName Application -FilterXPath \"*[System[" + filter + "]]\" " +
      (cursor < 0 ? '-MaxEvents 1' : '-Oldest -MaxEvents 64') +
      " -ErrorAction SilentlyContinue | ForEach-Object {@{id=$_.RecordId;level=$_.Level;at=$_.TimeCreated.ToUniversalTime().ToString('o');text=$_.Message}}); ConvertTo-Json -InputObject $v -Compress"
    const {stdout} = await this.exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',query],{windowsHide:true,timeout:12_000})
    const rows = JSON.parse(stdout.trim() || '[]') as {id:number;level:number;at:string;text:string}[]
    if (cursor < 0) { db.flagAs('smartd-cursor',String(rows[0]?.id ?? 0)); return }
    for (const r of rows) {
      db.smartd(self,r)
      db.flagAs('smartd-cursor',String(r.id))
    }
  }
}
