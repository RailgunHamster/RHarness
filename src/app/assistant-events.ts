import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { snapshotSchema, type Snapshot } from './storage-health.ts'

const key = z.string().trim().min(1).max(180)
export const eventInput = z.object({
  source: key, key, title: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(6000),
  type: key.optional(), data: z.json().refine(v => JSON.stringify(v).length <= 8192, 'Event data exceeds 8 KiB').optional(),
  severity: z.enum(['info', 'warning', 'critical', 'recovery']).default('info'), at: z.iso.datetime().optional(),
})
export const eventSchema = eventInput.extend({ id: z.string(), origin: key, at: z.iso.datetime(), kind: z.literal('event') })
export type AssistantEvent = z.infer<typeof eventSchema>
type Input = z.input<typeof eventInput>
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const decode = <T>(row?: { data?: unknown }): T | undefined => row ? JSON.parse(String(row.data)) : undefined

/** Saves source-owned events, delivery receipts, incident transitions and dated storage snapshots. */
export class AssistantEvents {
  private db: DatabaseSync
  private readonly maxSnapshotsPerNode: () => number
  constructor(path: string, options?: { maxSnapshotsPerNode?: number | (() => number) }) {
    this.db = new DatabaseSync(path)
    const cap = options?.maxSnapshotsPerNode
    this.maxSnapshotsPerNode = typeof cap === 'function' ? cap : () => cap ?? 180
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,origin TEXT,at TEXT,data TEXT,delivery TEXT);
      CREATE INDEX IF NOT EXISTS event_date ON events(origin,at DESC);
      CREATE TABLE IF NOT EXISTS snapshots(node TEXT,at TEXT,data TEXT,PRIMARY KEY(node,at));
      CREATE TABLE IF NOT EXISTS flags(id TEXT PRIMARY KEY,value TEXT);
    `)
  }
  close() { this.db.close() }
  flag(key: string) { return this.db.prepare('SELECT value FROM flags WHERE id=?').get(key)?.value as string | undefined }
  flagAs(key: string, value: string) { this.db.prepare('INSERT OR REPLACE INTO flags VALUES(?,?)').run(key, value) }
  publish(origin: string, input: Input, local = true): AssistantEvent {
    const parsed = eventInput.parse(input)
    const id = digest(JSON.stringify([origin, parsed.source, parsed.key]))
    const event: AssistantEvent = { ...parsed, id, origin, kind: 'event', at: parsed.at ?? new Date().toISOString() }
    this.db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?)').run(id, origin, event.at, JSON.stringify(event), local && event.severity === 'critical' ? 'pending' : 'none')
    return decode<AssistantEvent>(this.db.prepare('SELECT data FROM events WHERE id=?').get(id))!
  }
  list(origin?: string, limit = 50) {
    const rows = origin ? this.db.prepare('SELECT data FROM events WHERE origin=? ORDER BY at DESC,id LIMIT ?').all(origin,limit)
      : this.db.prepare('SELECT data FROM events ORDER BY at DESC,id LIMIT ?').all(limit)
    return rows.map(r => decode<AssistantEvent>(r)!)
  }
  pending() { return this.db.prepare("SELECT data FROM events WHERE delivery='pending' ORDER BY at LIMIT 12").all().map(r => decode<AssistantEvent>(r)!) }
  smartd(node: string, r: {id:number;at:string;text:string;level:number}) {
    const text = (r.text ?? '').trim().slice(0,6000)
    const recovery = /returned to normal|no longer|temperature.*below.*limit/i.test(text)
    if (!text || (!recovery && r.level > 3)) return
    const slot = /Device:\s*([^,\s]+)/i.exec(text)?.[1] ?? 'smartd'
    const condition = /temperatur/i.test(text) ? 'temperature' : /self.test/i.test(text) ? 'self-test'
      : /pending sector/i.test(text) ? 'pending' : /uncorrectable/i.test(text) ? 'uncorrectable' : text.replace(/\d+/g,'#')
    const severity = recovery ? 'recovery' : r.level <= 2 || /FAILED|uncorrectable|pending sector|critical/i.test(text) ? 'critical' : 'warning'
    const flag = 'smartd/' + node + '/' + slot + '/' + condition
    if (this.flag(flag) === severity) return
    this.publish(node,{source:'smartd',key:'windows/' + r.id + '/' + r.at,at:new Date(r.at).toISOString(),title:'smartd · ' + (recovery ? '恢复' : '硬盘告警'),text,severity})
    this.flagAs(flag,severity)
  }
  delivered(id: string) { this.db.prepare("UPDATE events SET delivery='sent' WHERE id=?").run(id) }
  history(node: string, count = 1) {
    return this.db.prepare('SELECT data FROM snapshots WHERE node=? ORDER BY at DESC LIMIT ?').all(node,count).map(r => decode<Snapshot>(r)!)
  }
  save(node: string, raw: Snapshot, local = true) {
    const next = snapshotSchema.parse(raw)
    const last = this.history(node)[0]
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO snapshots VALUES(?,?,?)').run(node, next.at, JSON.stringify(next)).changes
      if (inserted && local && (!last || next.at > last.at)) this.compare(node, next, last)
      const limit = Math.max(1, Math.floor(this.maxSnapshotsPerNode()))
      this.db.prepare('DELETE FROM snapshots WHERE node=? AND at NOT IN (SELECT at FROM snapshots WHERE node=? ORDER BY at DESC LIMIT ?)').run(node, node, limit)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  private compare(node: string, next: Snapshot, last?: Snapshot) {
    const incident = (id: string, state: 'info' | 'warning' | 'critical', subject: string, detail: string) => {
      const k = JSON.stringify([node,id]), prev = this.flag(k)
      if (prev === state) return
      this.flagAs(k,state)
      if (!prev && state === 'info') return
      const recovery = state === 'info'
      this.publish(node, { source: 'storage', key: digest(k + next.at), at: next.at, severity: recovery ? 'recovery' : state,
        title: subject + (recovery ? ' · 已恢复' : ' · 异常'), text: detail })
    }
    for (const d of next.disks.filter(d => d.state === 'awake')) {
      if (d.passed !== undefined) incident(d.id + '/health', d.passed ? 'info' : 'critical', d.model + ' SMART', d.passed ? '健康检查通过' : '硬盘报告健康检查失败')
      if (d.testPassed !== undefined) incident(d.id + '/test', d.testPassed ? 'info' : 'critical', d.model + ' 自检', d.test ?? '')
      if (d.temperature !== undefined) incident(d.id + '/temp', d.temperature >= (d.critical ?? 55) ? 'critical' : d.temperature >= (d.warning ?? 48) ? 'warning' : 'info', d.model + ' 温度', d.temperature + ' °C')
      const previous = last?.disks.find(x => x.id === d.id)
      for (const [attr, value] of Object.entries(d.counters)) {
        const before = previous?.counters[attr]
        if (before !== undefined && value > before) this.publish(node, { source: 'storage', key: digest(d.id + '/' + attr + next.at),
          severity: ['5','197','198'].includes(attr) ? 'critical' : 'warning', at: next.at, title: d.model + ' · SMART ' + Number(attr).toString(16).toUpperCase().padStart(2,'0') + ' 增长', text: before + ' → ' + value })
      }
    }
    for (const p of next.pools) if (p.status !== 'Unknown') incident('pool/' + p.layout + '/' + p.name, p.status === 'Healthy' ? 'info' : 'critical', p.name + ' · ' + p.layout, p.status)
  }
}
