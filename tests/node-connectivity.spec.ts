import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { startStandaloneServer } from '../src/server/standalone.ts'
import { createDeviceGroup, createGroupInvitation, createJoinRequest, ensureDeviceIdentity, redeemGroupInvitation } from '../src/app/device-group.ts'
import { diagnosticEndpoints, type NetworkReport } from '../src/app/node-connectivity.ts'
import { KV } from '../src/kv.ts'

it('measures directed paths between three paired servers and distinguishes a missing reporter from its failed inbound paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rharness-connectivity-'))
  const servers = new Map<string, Awaited<ReturnType<typeof startStandaloneServer>>>()
  try {
    for (const name of ['Alpha', 'Beta', 'Gamma']) {
      servers.set(name, await startStandaloneServer({ host: '127.0.0.1', port: 0, stateDir: join(dir, name), repoDir: dir, liveAgents: false }))
    }
    const identities = [...servers].map(([name, s]) => ({ ...ensureDeviceIdentity(undefined, s.port),
      deviceName: name, hostname: '127.0.0.1', tailscaleDnsName: 'localhost', tailscaleIps: [], lanIps: [],
      endpoints: name === 'Beta' ? ['http://127.0.0.1:1', s.url] : [s.url] }))
    const [a, b, c] = identities
    let packet = createDeviceGroup(a!)
    for (const peer of identities.slice(1)) {
      packet = redeemGroupInvitation(a!, packet, createGroupInvitation(a!, packet, false).token, createJoinRequest(peer))
    }
    for (const identity of identities) {
      const s = servers.get(identity.deviceName)!
      s.runtime.store.set(KV.deviceGroup.identity, identity)
      s.runtime.store.set(KV.deviceGroup.packet, packet)
    }
    const url = servers.get('Alpha')!.url + '/orchestrator/standalone/network/'
    const headers = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }
    const run = async () => {
      const res = await fetch(url + 'test', { method: 'POST', headers })
      expect(res.status).toBe(200)
      return await res.json() as NetworkReport
    }
    expect((await fetch(url + 'test', { method: 'POST' })).status).toBe(403)
    expect((await fetch(url + 'peer', { method: 'POST', headers, body: JSON.stringify({ action: 'row' }) })).status).toBe(403)
    const health = await (await fetch(url + 'health', { headers })).json()
    expect(health.row.links).toHaveLength(2)
    expect(health.row.links[0].samples).toHaveLength(1)
    const first = await run()
    expect(first.rows).toHaveLength(3)
    expect(first.missing).toEqual([])
    for (const row of first.rows) {
      expect(row.links).toHaveLength(2)
      expect(row.links.some(l => l.target === row.source)).toBe(false)
      for (const link of row.links) {
        expect(link).toMatchObject({ state: 'online', lost: 0, queued: 0 })
        expect(link.samples).toHaveLength(3)
        expect(link.median).toBeGreaterThan(0)
        expect(link.downloadMbps).toBeGreaterThan(0)
      }
    }
    expect(first.row.links.find(l => l.target === b!.deviceId)?.attempts[0]?.url).toBe('http://127.0.0.1:1')
    await servers.get('Gamma')!.stop()
    servers.delete('Gamma')
    const offline = await run()
    expect(offline.missing).toContainEqual({ source: c!.deviceId, reason: 'unreachable' })
    expect(offline.rows).toHaveLength(2)
    for (const row of offline.rows) {
      expect(row.links.find(l => l.target === c!.deviceId)).toMatchObject({ state: 'unreachable', samples: [], lastSuccess: expect.any(String) })
    }
  } finally {
    await Promise.all([...servers.values()].map(s => s.stop()))
    rmSync(dir, { recursive: true, force: true })
  }
}, 45_000)

it('uses unique configured HTTP origins and excludes credentials, paths and unsupported protocols', () => {
  expect(diagnosticEndpoints(['local', 'file:///tmp', 'http://u:p@node:4318', 'http://node:4318/token',
    'http://node:4318/?token=x', 'http://node:4318', 'http://node:4318/'])).toEqual(['http://node:4318'])
})
