import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cleanReport, scrub, traceBytes, traceCount, traceWindowMs } from '../src/app/diagnostic-report.ts'
import { TraceBuffer, trace } from '../src/client/diagnostics.ts'
import { standaloneFetch } from '../src/client/node-api.ts'
import { pruneReports } from '../src/server/diagnostics.ts'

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
