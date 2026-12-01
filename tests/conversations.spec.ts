import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'

let dir: string
let server: Awaited<ReturnType<typeof startStandaloneServer>>
const base = '/orchestrator/standalone/conversations'
const date = '2026-11-30T12:00:00.000Z'
const request = (path: string, options: RequestInit = {}) =>
  fetch(server.url + path, {
    ...options,
    headers: { 'x-orchestrator-request': '1', ...options.headers },
  })
const get = async (path: string) => {
  const result = await request(path)
  expect(result.status).toBe(200)
  return result.json()
}

beforeEach(async () => {
  vi.stubEnv('RHARNESS_CONVERSATIONS_PERSONAL_TOKEN', '')
  vi.stubEnv('RHARNESS_CONVERSATIONS_ENGINEERING_TOKEN', '')
  dir = mkdtempSync(join(tmpdir(), 'rharness-conversations-'))
  mkdirSync(join(dir, 'sessions'))
  const file = (id: string) => join(dir, 'sessions', encodeURIComponent(id) + '.json')
  writeFileSync(
    file('worker-old'),
    JSON.stringify({
      id: 'worker-old',
      title: 'Archived build',
      cwd: '/my project',
      events: [
        { type: 'user/message', at: date, data: { content: [{ type: 'text', text: 'Check build' }] } },
        { type: 'assistant/step', at: date, data: { messageId: 'turn:1', text: 'Ready', streaming: true } },
        {
          type: 'assistant/message',
          at: date,
          data: {
            messageId: 'turn:1',
            message: {
              content: [
                { type: 'reasoning', text: 'private payload' },
                { type: 'text', text: 'Ready now' },
              ],
            },
          },
        },
        {
          type: 'tool/call',
          at: date,
          data: { tool: 'orchestrator_report', arguments: { summary: 'Tests passed', state: 'ready' } },
        },
      ],
    }),
  )
  writeFileSync(file('claw-assistant-main'), JSON.stringify({ id: 'claw-assistant-main', events: [] }))
  writeFileSync(file('btw-old'), JSON.stringify({ id: 'btw-old', events: [] }))
  server = await startStandaloneServer({ stateDir: dir, port: 0, host: '127.0.0.1', liveAgents: false })
})
afterEach(async () => {
  await server?.stop()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  vi.unstubAllEnvs()
})

it('discovers archived sessions and orphaned panel topics and reads text, images and Markdown through the same links', async () => {
  const key = '中文/A:B %20'
  const store = server.runtime.store
  store.set(KV.panel.messages(key), [
    { id: 'p', at: date, conversation: key, sender: 'operator', text: '检查中文项目' },
  ])
  const first = { id: 'a', at: date, sender: 'operator' as const, text: 'hello' }
  store.set(KV.assistant.messages, [
    first,
    {
      id: 'b',
      at: date,
      sender: 'claw-assistant',
      bot: true,
      text: 'world',
      sticker: { id: 'sticker-1', name: '波浪', tags: [] },
      content: [{ type: 'image', image: { id: 'blob', bytes: 12, mediaType: 'image/png', path: 'private-path' } }],
    },
  ])
  const all = []
  let path: string | null = base + '?limit=1'
  while (path) {
    const page = await get(path)
    all.push(...page.conversations)
    path = page.next
  }
  expect(new Set(all.map((c) => c.id)).size).toBe(all.length)
  expect(all.map((c) => c.id)).toEqual(expect.arrayContaining(['session:worker-old', 'panel:' + key, 'assistant:main']))
  expect(all.some((c) => c.id.includes('btw-old') || c.id.includes('claw-assistant-main'))).toBe(false)
  expect((await get(all.find((c) => c.id === 'panel:' + key).href)).messages[0].text).toBe('检查中文项目')
  const matching = await get(base + '?scope=engineering&source=session&q=my%20project')
  expect(matching.conversations).toHaveLength(1)
  const worker = await get(matching.conversations[0].href)
  expect(worker.messages.map((m: { text: string }) => m.text)).toEqual(['Check build', 'Ready now', 'Tests passed'])
  expect(worker.messages.at(-1)).toMatchObject({ kind: 'tool/call', tool: 'orchestrator_report' })
  expect(JSON.stringify(worker)).not.toContain('private payload')
  const personal = all.find((c) => c.id === 'assistant:main').href
  const latest = await get(personal + '?order=desc&limit=1')
  expect(latest.messages[0].attachments).toEqual([
    { type: 'image', id: 'blob', mediaType: 'image/png' },
    { type: 'sticker', id: 'sticker-1', name: '波浪' },
  ])
  expect(JSON.stringify(latest)).not.toContain('private-path')
  expect((await get(latest.next)).messages[0].id).toBe('a')
  const md = await request(personal + '?format=markdown&limit=1')
  expect(md.headers.get('content-type')).toContain('text/markdown')
  expect(await md.text()).toContain('hello')
  expect(md.headers.get('link')).toContain('rel="next"')
  const personalCursor = latest.next
  await server.stop()
  server = await startStandaloneServer({ stateDir: dir, port: 0, host: '127.0.0.1', liveAgents: false })
  expect((await get(personalCursor)).messages[0].id).toBe('a')
  expect((await get(matching.conversations[0].href)).messages.at(-1).text).toBe('Tests passed')
  expect((await get(personal + '?q=ORLD')).messages.map((m: { id: string }) => m.id)).toEqual(['b'])
  const search = await get(base + '?match=text&q=ORLD')
  expect(search.conversations.map((c: { id: string }) => c.id)).toEqual(['assistant:main'])
  expect((await get(search.conversations[0].matchesHref)).messages[0].text).toBe('world')
  expect((await get(base + '?scope=engineering&match=text&q=world')).conversations).toEqual([])
  server.runtime.store.set(KV.assistant.messages, [first])
  expect((await request(latest.next)).status).toBe(409)
  expect((await request(base + '?limit=0')).status).toBe(400)
  expect((await request(base + '?after=bad')).status).toBe(400)
  expect((await request(base + '/session%3Amissing/messages')).status).toBe(404)
  expect((await request(base + '/session%3Aclaw-assistant-main/messages')).status).toBe(404)
  expect((await request(base, { method: 'POST' })).status).toBe(405)
  expect((await request(base, { headers: { 'x-forwarded-for': '192.0.2.1' } })).status).toBe(401)
})

it('keeps read scopes on search, pagination and direct links, even when a client knows the other id', async () => {
  vi.stubEnv('RHARNESS_CONVERSATIONS_PERSONAL_TOKEN', 'personal-example')
  vi.stubEnv('RHARNESS_CONVERSATIONS_ENGINEERING_TOKEN', 'engineering-example')
  const token = (s: string) => ({ headers: { authorization: 'Bearer ' + s } })
  expect((await request(base)).status).toBe(401)
  expect((await request(base, token('other'))).status).toBe(401)
  const p = await (await request(base, token('personal-example'))).json()
  expect(p.conversations.map((c: { id: string }) => c.id)).toEqual(['assistant:main'])
  expect((await request(p.conversations[0].href, token('engineering-example'))).status).toBe(404)
  expect((await request(base + '/session%3Aworker-old/messages', token('personal-example'))).status).toBe(404)
  expect((await request(base + '?scope=personal', token('engineering-example'))).status).toBe(403)
  const eng = await (await request(base + '?limit=1', token('engineering-example'))).json()
  expect(eng.next).toBeTruthy()
  expect((await request(eng.next)).status).toBe(401)
})

it('reads durable workgroup conversations, reports and audit decisions without initiating recovery', async () => {
  await get(base)
  const db = new DatabaseSync(join(dir, 'bridge-teams.sqlite'))
  const state = JSON.stringify({
    id: 'old-team',
    title: 'Audit',
    root: '/project',
    paused: false,
    pending: [{ text: 'private payload' }],
    jobs: [{ id: 'job', title: 'Build', stage: 'working' }],
  })
  try {
    db.exec(
      'CREATE TABLE teams(id TEXT PRIMARY KEY,state TEXT); CREATE TABLE events(seq INTEGER PRIMARY KEY,team TEXT,at TEXT,role TEXT,kind TEXT,job TEXT,text TEXT)',
    )
    db.prepare('INSERT INTO teams VALUES(?,?)').run('old-team', state)
    const add = db.prepare('INSERT INTO events(team,at,role,kind,job,text) VALUES(?,?,?,?,?,?)')
    add.run('old-team', date, 'user', 'message', '', 'start')
    add.run('old-team', date, 'bridge', 'input', '', 'private payload')
    add.run('old-team', date, 'worker', 'report', 'job', 'Ready')
    add.run('old-team', date, 'auditor', 'accept', 'job', 'Verified')
    const [item] = (await get(base + '?source=teamwork')).conversations
    const a = await get(item.href + '?limit=1')
    const b = await get(a.next)
    const c = await get(b.next)
    expect([a, b, c].map((p) => p.messages[0].text)).toEqual(['start', 'Ready', 'Verified'])
    expect(c.next).toBeNull()
    expect(c.jobs).toEqual([{ id: 'job', title: 'Build', stage: 'working' }])
    expect((await get(item.href + '?q=ready&order=desc')).messages[0]).toMatchObject({ jobId: 'job', actor: 'worker' })
    expect(db.prepare('SELECT state FROM teams').get()?.state).toBe(state)
  } finally {
    db.close()
  }
})
