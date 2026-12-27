import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cleanReport, scrub, traceBytes, traceCount, traceWindowMs } from '../src/app/diagnostic-report.ts'
import { TraceBuffer, trace } from '../src/client/diagnostics.ts'
import { standaloneFetch } from '../src/client/node-api.ts'
import { execFileSync } from 'node:child_process'
import { createDeviceGroup, ensureDeviceIdentity, signClaim, verifySignedClaim } from '../src/app/device-group.ts'
import { pruneReports, reportTarget, type ReportStore } from '../src/server/diagnostics.ts'
import { ServerCore } from '../src/server/server-core.ts'
import { teamProfile } from '../src/server/server-profile.ts'

afterEach(() => { vi.unstubAllGlobals(); trace.setLevel('off') })

it('respects the selected trace level, coalesces typing bursts and clears on downgrade', () => {
  const recorder = new TraceBuffer()
  const data = { target: 'chat', length: 5, text: 'draft' }
  recorder.record('input', data, 0)
  expect(recorder.snapshot(0)).toEqual([])
  recorder.setLevel('activity')
  recorder.record('input', data, 1)
  expect(recorder.snapshot(1)[0]?.data).toEqual({ target: 'chat', length: 5 })
  recorder.setLevel('text')
  recorder.record('input', data, 800)
  recorder.record('input', { ...data, text: 'final' }, 820)
  expect(recorder.snapshot(820).map(e => e.data.text)).toEqual([undefined, 'final'])
  const frozen = recorder.snapshot(820)
  recorder.record('input', data, 840)
  expect(frozen.at(-1)?.data.text).toBe('final')
  recorder.setLevel('activity')
  expect(recorder.snapshot(840)).toEqual([])
  recorder.record('screen', {}, 850)
  recorder.setLevel('off')
  expect(recorder.snapshot(850)).toEqual([])
})

it('evicts by count, encoded byte size and age', () => {
  const recorder = new TraceBuffer()
  recorder.setLevel('text')
  for (let i = 0; i < traceCount + 5; i++) recorder.record('screen', { op: i }, i)
  expect(recorder.snapshot(2000)[0]?.data.op).toBe(5)
  for (let i = 0; i < 60; i++) recorder.record('send', { text: '界'.repeat(5000) }, 2000 + i)
  const events = recorder.snapshot(2060)
  expect(Buffer.byteLength(JSON.stringify(events))).toBeLessThanOrEqual(traceBytes + 1)
  expect(events.at(-1)?.data.text).toHaveLength(4096)
  expect(recorder.snapshot(2060 + traceWindowMs)).toEqual([])
})

it('drops unrecognized keys, arbitrary body fields, secrets and opted-out draft text', () => {
  const report = cleanReport({ schema: 1, product: 'RHarness', client: 'web', description: 'bug', capturedAt: 3,
    includeText: false, events: [
      { kind: 'input', at: 1, data: { text: 'draft', ...{ headers: 'sensitive' } } },
      { kind: 'response', at: 2, data: { text: 'private', status: 201 } },
    ] })
  expect(report.events.map(e => e.data)).toEqual([{}, { status: 201 }])
  expect(() => cleanReport({ ...report, capturedAt: traceWindowMs + 10 })).toThrow()
  for (const value of ['Authorization: Bearer SECRET', 'Cookie: SECRET', 'https://host/path?t=SECRET',
    'api_key=SECRET', 'sk-SECRET', '"password": "SECRET"', '密码：SECRET', '-----BEGIN PRIVATE KEY-----\nSECRET']) {
    expect(scrub(value)).not.toContain('SECRET')
  }
})

it('identifies the actual group and selected sessions even when another chat is open', async () => {
  trace.setLevel('text')
  vi.stubGlobal('fetch', async () => Response.json({ok:true}))
  await standaloneFetch('federation/space-action', 'POST', {
    action:'add_sessions', spaceId:'engine', sessionRefs:['a','b'], title:'SECRET', text:'SECRET',
  })
  const events = trace.snapshot()
  const op = events[0]!.data.op
  expect(events.filter(e=>e.kind==='workspace').map(e=>e.data)).toEqual([
    {op, action:'add_sessions', target:'engine', session:'a'},
    {op, action:'add_sessions', target:'engine', session:'b'},
  ])
  expect(JSON.stringify(events)).not.toContain('SECRET')
})

it('correlates a failed message with an identifier, without raw responses, query strings or attachments', async () => {
  trace.setLevel('text')
  vi.stubGlobal('fetch', async () => Response.json({ error: '状态变化 SECRET' }, { status: 409 }))
  await expect(standaloneFetch('federation/send?token=SECRET', 'POST', {
    requestId: 'test-message', mode: 'steer', text: 'follow up', attachments: [{ name: 'SECRET' }],
  })).rejects.toThrow('状态变化')
  const events = trace.snapshot()
  expect(events.map(e => e.kind)).toEqual(['request', 'send', 'response'])
  expect(events[0]?.data.op).toBe(events[2]?.data.op)
  expect(events[1]?.data.text).toBe('follow up')
  expect(events[2]?.data).toMatchObject({ status: 409, reason: 'turn-changed', requestId: 'test-message' })
  expect(JSON.stringify(events)).not.toContain('SECRET')
})

it('forwards to a signed Hub, preserves the source, and resolves the newest arrival even after a retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'report-forward-'))
  const source: ReportStore = { stateDir: join(root, 'client'), buildId: () => 'worker-build', target: 'auto' }
  const sink: ReportStore = { stateDir: join(root, 'hub'), buildId: () => 'hub-build', target: 'auto' }
  const client = new ServerCore(teamProfile(), source)
  const hub = new ServerCore(teamProfile(), sink)
  const center = { ...ensureDeviceIdentity(undefined, 4318, ['数据中心']), deviceName: 'hub-test' }
  const worker = { ...ensureDeviceIdentity(undefined, 4319, []), deviceName: 'paired-test' }
  const receiver = verifySignedClaim(createDeviceGroup(center, 'test').root)
  const sender = verifySignedClaim(signClaim({
    v: 1, kind: 'member', groupId: receiver.groupId, groupName: receiver.groupName,
    deviceId: worker.deviceId, deviceName: worker.deviceName, publicKeyB64: worker.publicKeyB64,
    issuerPublicKeyB64: center.publicKeyB64, endpoints: [], tags: [], canInvite: false,
    nonce: 'report-test-1', issuedAt: new Date().toISOString(),
  }, center.privateKeyPem))
  async function listen(core: ServerCore) {
    const port = await core.listen('127.0.0.1', 0, async (req, res) => {
      if (!await core.route(req, res, new URL(req.url!, 'http://localhost'), true)) res.writeHead(404).end()
    })
    return 'http://127.0.0.1:' + port
  }
  try {
    const [a, b] = await Promise.all([listen(client), listen(hub)])
    let connected = true
    await hub.coordination(join(root, 'team.js'), { stateDir: sink.stateDir, peers: {
      identity: () => center, members: () => [sender], endpoints: () => [], baseUrl: () => b,
    } })
    await client.coordination(join(root, 'team.js'), { stateDir: source.stateDir, peers: {
      identity: () => worker, members: () => [receiver], endpoints: () => connected ? [b] : [], baseUrl: () => a,
    } })
    const url = a + '/orchestrator/standalone/federation/diagnostics/'
    const headers = { 'x-orchestrator-request': '1', 'content-type': 'application/json' }
    expect(await (await fetch(url + 'target', { headers })).json()).toEqual({
      id: center.deviceId, name: 'hub-test', local: false,
    })
    expect(reportTarget({ ...source, target: 'local' }).local).toBe(true)
    expect(reportTarget({ ...source, target: center.deviceId }).id).toBe(center.deviceId)
    expect(() => reportTarget({ ...source, target: 'unknown' })).toThrow()
    const submit = (description: string, capturedAt = 42) => fetch(url + 'report', { method: 'POST',
      headers: { ...headers, 'x-report-target': center.deviceId },
      body: JSON.stringify({ schema: 1, capturedAt, description, client: 'web', product: 'RTeam', includeText: true,
        target: 'local', events: [{ at: capturedAt, kind: 'input', data: { text: 'draft token=SECRET' } }] }),
    })
    const latest = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
      'scripts/latest-report.mjs', '--state-dir', sink.stateDir, ...args,
    ], { encoding: 'utf8' }))
    expect(latest()).toEqual({ found: false })
    connected = false
    expect((await submit('offline')).status).toBe(503)
    connected = true
    await expect(readdir(join(source.stateDir, 'bug-reports'))).rejects.toMatchObject({ code: 'ENOENT' })
    const first = await submit('first')
    expect(first.status).toBe(200)
    const receipt = await first.json()
    expect(receipt.target).toBe('hub-test')
    const record = latest('--full')
    expect(record.file).toBe(receipt.file)
    expect(record.report).toMatchObject({ source: { deviceName: 'paired-test', deviceId: worker.deviceId },
      buildId: 'worker-build', receiverBuildId: 'hub-build', events: [{ data: { text: 'draft [redacted]' } }] })
    expect(JSON.stringify(record)).not.toMatch(/SECRET|privateKey|publicKey/)
    expect((await submit('newer arrival', 1)).ok).toBe(true)
    expect(await (await submit('first')).json()).toEqual(receipt)
    const summary = latest()
    expect(summary.report.description).toBe('newer arrival')
    expect(summary.report.events).toBeUndefined()
    expect(latest('--file', receipt.file, '--full')).toEqual(record)
    expect(await readdir(join(sink.stateDir, 'bug-reports'))).toHaveLength(2)
    await expect(readdir(join(source.stateDir, 'bug-reports'))).rejects.toMatchObject({ code: 'ENOENT' })
    sink.target = worker.deviceId
    expect((await submit('no loops')).status).toBe(503)
  } finally {
    await client.close()
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('only prunes expired or excess diagnostic JSON files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'report-prune-'))
  try {
    const unrelated = join(dir, 'untouched.json')
    await writeFile(unrelated, 'keep')
    const file = (i: number) => join(dir, 'bug-' + i.toString(16).padStart(32, '0') + '.json')
    for (let i = 0; i < 102; i++) await writeFile(file(i), '{}')
    await utimes(file(0), 0, 0)
    await pruneReports(dir)
    expect(await readdir(dir)).toHaveLength(101)
    expect(await readFile(unrelated, 'utf8')).toBe('keep')
    await expect(readFile(file(0))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
