import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { existingCoordinator, startTeam } from '../src/server/rteam.ts'
import { ServerCore } from '../src/server/server-core.ts'
import { teamProfile } from '../src/server/server-profile.ts'

const headers = { 'x-orchestrator-request': '1' }
afterEach(() => vi.unstubAllGlobals())

it('serves versioned UI bundles and only the companion APK for the active product', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'team-release-'))
  const core = new ServerCore(teamProfile())
  const bundle = join(dir, 'rteam-web.js')
  try {
    writeFileSync(bundle, 'version1')
    mkdirSync(join(dir, 'client-updates'))
    for (const file of ['RHarness.apk','RTeam.apk','RTeam.json','unrelated.txt']) {
      writeFileSync(join(dir, 'client-updates', file), file)
    }
    await core.coordination(bundle)
    const port = await core.listen('127.0.0.1', 0, async (req, res) => {
      if (!await core.route(req, res, new URL(req.url!, 'http://localhost'), true)) res.writeHead(404).end()
    })
    const base = 'http://127.0.0.1:' + port
    const url = base + '/rteam-web.js'
    const head = await fetch(url, { method: 'HEAD' })
    const rev = head.headers.get('x-client-revision')
    expect(rev).toMatch(/^[a-f0-9]{64}$/)
    expect(await (await fetch(base + '/rteam/')).text()).toContain('/rteam-web.js?v=' + rev)
    const version = await fetch(url + '?v=' + rev)
    expect(version.headers.get('cache-control')).toContain('immutable')
    expect(await version.text()).toBe('version1')
    writeFileSync(bundle, 'next version')
    const changed = await fetch(url + '?v=' + rev)
    expect(changed.headers.get('cache-control')).toBe('no-store')
    expect(changed.headers.get('x-client-revision')).not.toBe(rev)
    expect(await changed.text()).toBe('next version')
    const prefix = base + '/client-updates/'
    expect(await (await fetch(prefix + 'RTeam.json')).text()).toBe('RTeam.json')
    const pkg = await fetch(prefix + 'RTeam.apk')
    expect(pkg.headers.get('content-type')).toContain('package-archive')
    expect(await pkg.text()).toBe('RTeam.apk')
    for (const file of ['RHarness.apk','unrelated.txt','RTeam%2f.apk','RTeam.apk.bak']) {
      expect((await fetch(prefix + file)).status).toBe(404)
    }
  } finally {
    await core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('mounts the same coordinator without unrelated RHarness routes and reuses its listener', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'team-node-'))
  const app = await startTeam({ stateDir, port: 0 })
  try {
    const base = app.url + '/orchestrator/standalone/'
    const status = await fetch(app.url + '/rteam/status')
    expect(await status.json()).toEqual({ product: 'RTeam', protocol: 1, coordinator: true })
    expect(await (await fetch(base + 'server-profile', { headers })).json()).toEqual({
      preset: 'rteam', source: 'distribution', modules: ['coordinator', 'team-web', 'http'],
    })
    expect(await existingCoordinator(Number(new URL(app.url).port))).toBe(app.url + '/rteam/')
    const page = await (await fetch(app.url)).text()
    expect(page).toContain('/rteam-web.js')
    expect(page).not.toContain('/standalone-web.js')
    expect((await fetch(base + 'federation/index')).status).toBe(403)
    expect((await fetch(base + 'federation/index', { headers: { ...headers, origin: 'https://outside.invalid' } })).status).toBe(403)
    for (const route of ['diagnostics', 'assistant/messages', 'storage/peer', 'cluster-update/status']) {
      expect((await fetch(base + route, { headers })).status).toBe(404)
    }
    const path = join(stateDir, 'report.htm')
    writeFileSync(path, '<p>Report</p>')
    const read = base + 'markdown/read?path=' + encodeURIComponent(path)
    expect((await fetch(read)).status).toBe(404)
    expect(await (await fetch(read, { headers })).json()).toMatchObject({ content: '<p>Report</p>' })
    expect((await fetch(read.replace('/read?', '/asset?'), { headers })).status).toBe(415)
  } finally {
    await app.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('reuses RHarness and only falls back when there is no listener', async () => {
  const probe = vi.fn()
  vi.stubGlobal('fetch', probe)
  probe.mockResolvedValueOnce(Response.json({ product: 'RHarness', coordinator: true, protocol: 1 }))
  await expect(existingCoordinator()).resolves.toBe('http://127.0.0.1:4318/rteam/')
  probe.mockResolvedValueOnce(Response.json({ product: 'RHarness', coordinator: false, protocol: 1 }))
  await expect(existingCoordinator()).rejects.toThrow('未启用')
  probe.mockRejectedValueOnce(new Error('timeout'))
  await expect(existingCoordinator()).rejects.toThrow('未启动第二个')
  probe.mockRejectedValueOnce(new Error('no service', { cause: { code: 'ECONNREFUSED' } }))
  await expect(existingCoordinator()).resolves.toBeUndefined()
})
