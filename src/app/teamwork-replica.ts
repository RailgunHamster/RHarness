import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { BridgeEvent, BridgeThreadView } from './bridge-team.ts'

// Streamed model steps are mutable. Only the append-only conversation timeline is shared.
const timeline = ['message', 'model', 'progress', 'preflight', 'assigned', 'amended', 'report', 'accept', 'accepted', 'rework', 'blocked', 'status', 'error']
const timelineKinds = timeline.map(kind => "'" + kind + "'").join(',')
export interface TeamOrigin { deviceId: string; name: string; url?: string }
export type ReplicaCursor = { epoch: string; after: number }
type Change = { team: string; state: BridgeThreadView } | { team: string; event: BridgeEvent }
export interface TeamPage { base: ReplicaCursor; epoch: string; next: number; more: boolean; changes: Change[] }

/** The two owner tables are deliberately separate from executable teams and their input queue. */
export class TeamworkReplica {
  readonly epoch: string
  constructor(private db: DatabaseSync, private project: (id: string) => BridgeThreadView) {
    db.exec(`CREATE TABLE IF NOT EXISTS team_feed_info(epoch TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS team_changes(rev INTEGER PRIMARY KEY AUTOINCREMENT,team TEXT NOT NULL,event INTEGER NOT NULL,UNIQUE(team,event));
      CREATE TABLE IF NOT EXISTS replica_cursors(owner TEXT PRIMARY KEY,epoch TEXT NOT NULL,seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS replica_teams(owner TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS replica_events(owner TEXT NOT NULL,team TEXT NOT NULL,seq INTEGER NOT NULL,at TEXT NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,job TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(owner,team,seq));
      CREATE TRIGGER IF NOT EXISTS publish_team AFTER INSERT ON teams BEGIN
        INSERT OR REPLACE INTO team_changes(team,event) VALUES(NEW.id,0); END;
      CREATE TRIGGER IF NOT EXISTS publish_team_event AFTER INSERT ON events WHEN NEW.kind IN (${timelineKinds}) BEGIN
        INSERT INTO team_changes(team,event) VALUES(NEW.team,NEW.seq); END;`)
    const info = db.prepare('SELECT epoch FROM team_feed_info').get()
    this.epoch = String(info?.epoch ?? randomUUID())
    if (!info) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(`INSERT OR IGNORE INTO team_changes(team,event) SELECT id,0 FROM teams ORDER BY rowid;
          INSERT OR IGNORE INTO team_changes(team,event) SELECT team,seq FROM events WHERE kind IN (${timelineKinds}) ORDER BY seq`)
        db.prepare('INSERT INTO team_feed_info VALUES(?)').run(this.epoch)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    }
  }

  cursor(owner: string): ReplicaCursor {
    const row = this.db.prepare('SELECT epoch,seq FROM replica_cursors WHERE owner=?').get(owner)
    return { epoch: String(row?.epoch ?? ''), after: Number(row?.seq ?? 0) }
  }
  page(base: ReplicaCursor): TeamPage {
    const tip = Number(this.db.prepare('SELECT MAX(rev) tip FROM team_changes').get()?.tip ?? 0)
    // A restored or newly created source database requires a fresh snapshot.
    const after = base.epoch === this.epoch && base.after <= tip ? base.after : 0
    const rows = this.db.prepare('SELECT rev,team,event FROM team_changes WHERE rev>? ORDER BY rev LIMIT 64').all(after)
    const changes: Change[] = []
    let next = after, bytes = 0
    for (const row of rows) {
      const team = String(row.team)
      let change: Change
      if (row.event) {
        const event = this.db.prepare('SELECT seq,at,role,kind,job,text FROM events WHERE team=? AND seq=?').get(team, row.event)
        change = { team, event: event as unknown as BridgeEvent }
      } else {
        change = { team, state: { ...this.project(team), active: [] } }
      }
      const size = Buffer.byteLength(JSON.stringify(change))
      if (changes.length && bytes + size > 512 * 1024) break
      changes.push(change)
      bytes += size
      next = Number(row.rev)
    }
    return { base, epoch: this.epoch, next, more: next < tip, changes }
  }

  apply(owner: string, page: TeamPage) {
    if (!page || typeof page.epoch !== 'string' || !page.epoch || !page.base ||
        !Number.isSafeInteger(page.next) || page.next < 0 || !Array.isArray(page.changes) || page.changes.length > 64)
      throw new Error('Invalid Teamwork history page')
    const current = this.cursor(owner)
    // Pull and push may race. Only a contiguous page for the current cursor can advance it.
    if (page.base.after !== current.after || page.base.epoch !== current.epoch) return
    if (!page.changes.length && current.epoch === page.epoch && current.after === page.next) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (page.epoch !== current.epoch || page.next < current.after) {
        this.db.prepare('DELETE FROM replica_events WHERE owner=?').run(owner)
        this.db.prepare('DELETE FROM replica_teams WHERE owner=?').run(owner)
      }
      const state = this.db.prepare('INSERT OR REPLACE INTO replica_teams VALUES(?,?,?)')
      const event = this.db.prepare('INSERT OR REPLACE INTO replica_events VALUES(?,?,?,?,?,?,?,?)')
      for (const change of page.changes) {
        if ('state' in change) {
          if (change.team !== change.state.id) throw new Error('Invalid Teamwork thread identity')
          state.run(owner, change.team, JSON.stringify(change.state))
        } else {
          const e = change.event
          if (!Number.isSafeInteger(e.seq) || e.seq < 1 || !timeline.includes(e.kind))
            throw new Error('Invalid Teamwork timeline event')
          event.run(owner, change.team, e.seq, e.at, e.role, e.kind, e.job, e.text)
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO replica_cursors VALUES(?,?,?)').run(owner, page.epoch, page.next)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  list(owners: readonly TeamOrigin[]) {
    const rows = this.db.prepare(`SELECT owner,id,json_extract(state,'$.title') title,json_extract(state,'$.branch') branch,
      json_extract(state,'$.paused') paused FROM replica_teams WHERE owner IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC`)
      .all(JSON.stringify(owners.map(o => o.deviceId)))
    return rows.map(r => ({ id: String(r.id), title: String(r.title), branch: String(r.branch), paused: !!r.paused,
      origin: owners.find(o => o.deviceId === r.owner)! }))
  }
  read(owner: string, id: string, after: number) {
    const row = this.db.prepare('SELECT state FROM replica_teams WHERE owner=? AND id=?').get(owner, id)
    if (!row) return
    const events = this.db.prepare('SELECT seq,at,role,kind,job,text FROM replica_events WHERE owner=? AND team=? AND seq>? ORDER BY seq LIMIT 100').all(owner, id, after)
    return { thread: JSON.parse(String(row.state)) as BridgeThreadView, events: events as unknown as BridgeEvent[] }
  }
}
