import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createDeviceGroup, ensureDeviceIdentity } from '../src/app/device-group.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { serverProfile, teamProfile, unavailablePlugins } from '../src/server/server-profile.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'

const dirs: string[] = []
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'node-profile-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it('keeps unpaired servers and hubs full while preserving special worker responsibilities', () => {
  const dir = temporary()
  expect(serverProfile(dir, []).preset).toBe('full')
  expect(serverProfile(dir, ['worker', 'workstation']).preset).toBe('custom')
  expect(serverProfile(dir, ['worker', '数据中心'], { preset: 'worker' })).toMatchObject({ preset: 'full', source: 'hub' })
  expect(serverProfile(dir, ['worker'], undefined, true).preset).toBe('full')
  expect(serverProfile(dir, ['linux','cloud','rhtoolkit','siyuan']).modules).toEqual([
    ...teamProfile().modules, 'cluster', 'execution', 'storage', 'toolkit', 'siyuan',
  ])
  expect(unavailablePlugins(serverProfile(dir, ['worker']))).toContain('dsh-claw-assistant')
  expect(() => serverProfile(dir, [], { preset: 'worker', include: ['assistant'] })).toThrow()
})

it('validates local selections and lets an explicit preset override the file', () => {
  const dir = temporary()
  const path = join(dir, 'server-profile.json')
  writeFileSync(path, '{"preset":"custom","include":["browser","browser"]}')
  expect(serverProfile(dir, ['worker'])).toMatchObject({ preset: 'custom', source: 'file',
    modules: [...teamProfile().modules, 'cluster', 'execution', 'workspace', 'browser'] })
  writeFileSync(path, '{"preset":"worker","include":["bad"]}')
  expect(() => serverProfile(dir, [])).toThrow()
  expect(serverProfile(dir, [], { preset: 'full' }).source).toBe('override')
})

it('starts and restarts a signed worker without workspace routes, retaining the cluster and execution protocol', async () => {
  const stateDir = temporary()
  const identity = ensureDeviceIdentity(undefined, 4318, ['worker'])
  const store = new Store(join(stateDir, 'orchestrator.sqlite'))
  store.set(KV.deviceGroup.identity, identity)
  store.set(KV.deviceGroup.packet, createDeviceGroup(identity))
  store.close()
  const headers = { 'x-orchestrator-request': '1' }
  for (const auto of [true, false]) {
    const app = await startStandaloneServer({ stateDir, host: '127.0.0.1', port: 0, liveAgents: false,
      profile: auto ? undefined : { preset: 'worker', include: ['siyuan'] } })
    try {
      const base = app.url + '/orchestrator/standalone/'
      const info = await (await fetch(base + 'cluster-update/node-status')).json()
      expect(info.serverProfile).toMatchObject({ preset: 'worker', source: auto ? 'roles' : 'override' })
      expect([...info.serverProfile.modules].sort()).toEqual(['execution', 'team-web', 'http', 'cluster', auto ? 'storage' : 'siyuan'].sort())
      expect(await (await fetch(base + 'server-profile', { headers })).json()).toEqual(info.serverProfile)
      expect(app.host.routes).toHaveLength(0)
      expect((await fetch(app.url)).url).toBe(app.url + '/rteam/')
      expect((await fetch(app.url + '/orchestrator/api/status', { headers })).status).toBe(404)
      for (const route of ['assistant/messages', 'native/status', 'workspace/file', 'plugins', 'browser/status', 'discovery/settings', 'rhtoolkit/state']) {
        expect((await fetch(base + route, { headers })).status, route).toBe(404)
      }
      const response = await fetch(base + 'worker-node/execute', { method: 'HEAD' })
      expect(response.headers.get('x-turn-peer')).toBe(identity.deviceId)
      expect(response.headers.get('x-turn-protocol')).toBe('1')
      expect((await fetch(base + 'siyuan/search', { headers })).status).toBe(auto ? 404 : 200)
    } finally { await app.stop() }
  }
}, 30000)
