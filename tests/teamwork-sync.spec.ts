import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { BridgeTeams } from '../src/app/bridge-team.ts'
import { createDeviceGroup, createGroupInvitation, createJoinRequest, ensureDeviceIdentity, redeemGroupInvitation, verifyAndExtractGroupMembers } from '../src/app/device-group.ts'
import { exchangeTeamHistory } from '../src/app/teamwork-sync.ts'
import { KV } from '../src/kv.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'

function seed(dir: string, count: number) {
  const id = randomUUID()
  const db = new DatabaseSync(join(dir, 'bridge-teams.sqlite'))
  db.exec('CREATE TABLE teams(id TEXT PRIMARY KEY,state TEXT NOT NULL); CREATE TABLE events(seq INTEGER PRIMARY KEY,team TEXT,at TEXT,role TEXT,kind TEXT,job TEXT,text TEXT)')
  db.prepare('INSERT INTO teams VALUES(?,?)').run(id, JSON.stringify({ id, title: 'original', branch: 'main', root: '/repo',
    head: 'abc', paused: true, pending: [{ text: 'private pending input' }], jobs: [] }))
  const event = db.prepare('INSERT INTO events(team,at,role,kind,job,text) VALUES(?,?,?,?,?,?)')
  const add = (kind: string, text: string) => event.run(id, new Date().toISOString(), 'bridge', kind, '', text)
  for (let n = 0; n < count; n++) add('message', String(n))
  add('input', 'private driver prompt')
  add('tool/result', 'private tool result')
  return { id, db, add }
}

it('backfills both paired nodes over one connection, resumes after restart, and never adopts remote work', async () => {
  const sourceDir = mkdtempSync(join(tmpdir(), 'team-source-'))
  const sinkDir = mkdtempSync(join(tmpdir(), 'team-sink-'))
  const a = seed(sourceDir, 135), b = seed(sinkDir, 1)
  const driver = vi.fn(async () => { throw new Error('A history read started a worker') })
  const source = new BridgeTeams(sourceDir, driver, async () => { throw new Error('Unexpected model check') }, () => 1)
  const open = () => startStandaloneServer({ port: 0, host: '127.0.0.1', stateDir: sinkDir, liveAgents: false, driver })
  let sink = await open()
  const headers = { 'x-orchestrator-request': '1' }
  const read = async (path: string) => {
    const r = await fetch(sink.url + '/orchestrator/standalone/' + path, { headers })
    expect(r.status).toBe(200)
    return r.json()
  }
  const alice = { ...ensureDeviceIdentity(undefined, 4319), endpoints: ['http://127.0.0.1:1'] }, bob = ensureDeviceIdentity(undefined, sink.port)
  const group = createDeviceGroup(bob)
  const packet = redeemGroupInvitation(bob, group, createGroupInvitation(bob, group, false).token, createJoinRequest(alice))
  const target = verifyAndExtractGroupMembers(packet).find(m => m.deviceId === bob.deviceId)!
  const signal = new AbortController().signal
  const sync = () => exchangeTeamHistory(alice, target, source.replica, sink.url, signal)
  const path = 'bridge/replicas/' + alice.deviceId + '/' + a.id
  try {
    sink.runtime.store.set(KV.deviceGroup.identity, bob)
    sink.runtime.store.set(KV.deviceGroup.packet, packet)
    await expect(exchangeTeamHistory(ensureDeviceIdentity(undefined, 4320), target, source.replica, sink.url, signal)).rejects.toThrow('403')
    expect(await read('bridge')).toMatchObject({ threads: [{ id: b.id }] })
    await sync()
    expect((await read('bridge')).threads).toHaveLength(2)
    const first = await read(path)
    expect(first.live).toBe(false)
    expect(first.thread).toMatchObject({ id: a.id, active: [] })
    expect(first.thread).not.toHaveProperty('pending')
    expect(first.events).toHaveLength(100)
    expect((await read(path + '?after=' + first.events.at(-1).seq)).events).toHaveLength(35)
    expect(source.replica.read(bob.deviceId, b.id, 0)?.events.map(e => e.text)).toEqual(['0'])
    expect(source.list().map(t => t.id)).toEqual([a.id])
    expect(b.db.prepare('SELECT id FROM teams').all().map(r => r.id)).toEqual([b.id])
    const stale = source.replica.page({ epoch: '', after: 0 })
    source.rename(a.id, 'Renamed remotely')
    a.add('message', 'after reconnect')
    await sink.stop()
    sink = await open()
    expect((await read(path)).thread.title).toBe('original')
    await sync()
    await sync()
    expect((await read(path)).thread.title).toBe('Renamed remotely')
    const secure = 'conversations/' + encodeURIComponent('teamwork:' + a.id) + '/messages'
    expect((await read('conversations?source=teamwork')).conversations).toHaveLength(2)
    expect((await read(secure + '?q=after%20reconnect')).messages.map((m: { text: string }) => m.text)).toEqual(['after reconnect'])
    expect((await read(secure + '?q=private')).messages).toHaveLength(0)
    expect(b.db.prepare('SELECT COUNT(*) n FROM replica_events WHERE owner=?').get(alice.deviceId)?.n).toBe(136)
    // A delayed page produced before backfill must not rewind a completed cursor.
    const before = source.replica.cursor(bob.deviceId)
    source.replica.apply(bob.deviceId, stale)
    expect(source.replica.cursor(bob.deviceId)).toEqual(before)
    sink.runtime.store.set(KV.deviceGroup.packet, group)
    expect((await read('bridge')).threads).toHaveLength(1)
    expect((await read('conversations?source=teamwork')).conversations).toHaveLength(1)
    expect((await fetch(sink.url + '/orchestrator/standalone/' + path, { headers })).status).toBe(404)
    expect(driver).not.toHaveBeenCalled()
  } finally {
    await sink.stop()
    await source.close()
    a.db.close()
    b.db.close()
    for (const dir of [sourceDir, sinkDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})
