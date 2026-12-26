import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { existingCoordinator, startTeam } from '../src/server/rteam.ts'

const headers = { 'x-orchestrator-request': '1' }
afterEach(() => vi.unstubAllGlobals())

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
