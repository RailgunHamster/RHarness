import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runCodexTurn, runCursorTurn } from '../src/app/local-drivers.ts'
import { assistantMediaFile, needsWriteReview, processSiyuanArchive, sendFeishuImageMessage, uploadFeishuImage, type callSiyuanApi } from '../src/app/personal-skills.ts'
import { WorkspaceRecords } from '../src/app/workspace-records.ts'
import { buildDataSqlPluginTools } from '../src/app/research-and-ux-plugins.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'

const dirs: string[] = []
function temp() { const dir = mkdtempSync(join(tmpdir(), 'rh-assistant-')); dirs.push(dir); return dir }
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it.each(['claw-assistant-main', 'btw-123'])('rejects unrestricted native drivers before starting a process for %s', async sessionId => {
  const input = { sessionId, cwd: temp(), systemPrompt: '', model: 'auto', messages: [], tools: new Map(), signal: AbortSignal.timeout(5000) }
  await expect(runCodexTurn(input)).rejects.toThrow('业务工具')
  await expect(runCursorTurn(input)).rejects.toThrow('业务工具')
})

it('confines personal media and CSV queries to the configured inbox and permitted formats', async () => {
  const dir = temp(), inbox = join(dir, 'media')
  mkdirSync(inbox); vi.stubEnv('RHARNESS_ASSISTANT_MEDIA_DIR', inbox)
  for (const file of [join(dir, 'other.pdf'), join(inbox, 'mine.pdf'), join(inbox, 'note.txt')]) writeFileSync(file, 'fixture')
  expect(assistantMediaFile('mine.pdf', ['.pdf'])).toBe(join(inbox, 'mine.pdf'))
  expect(() => assistantMediaFile('../other.pdf', ['.pdf'])).toThrow()
  expect(() => assistantMediaFile('note.txt', ['.pdf'])).toThrow()
  const [sql] = buildDataSqlPluginTools(() => true, path => assistantMediaFile(path, ['.csv']))
  writeFileSync(join(inbox, 'table.csv'), 'value\n42')
  const query = (path: string) => sql!.execute({ dataset: 'csv', csv_path: path, sql: 'SELECT value FROM data' }, { signal: AbortSignal.timeout(1000) })
  expect(await query('table.csv')).toMatchObject({ ok: true, rows: [{ value: '42' }] })
  await expect(query('../other.pdf')).rejects.toThrow()
})

it.each(['create', 'append'])('previews a SiYuan %s, validates the destination at approval, and writes once', async action => {
  const id = '20260101000000-abcdefg', notebookId = '20260101000000-1234567'
  const args = { instance: 'siyuan-rh', action, notebookId, documentId: id, path: '/notes/plan', markdown: 'Reviewed body' }
  let moved = false
  const call = vi.fn(async (_instance: string, path: string) => {
    if (path === '/api/notebook/lsNotebooks') return { notebooks: [{ id: notebookId, name: 'My book' }] }
    if (path === '/api/filetree/getIDsByHPath') return (action === 'append') !== moved ? [id] : []
    return action === 'append' ? [] : id
  })
  const api = call as unknown as typeof callSiyuanApi
  const preview = await processSiyuanArchive(args, false, api)
  expect(call).toHaveBeenCalledTimes(2)
  expect(needsWriteReview('siyuan_archive', args)).toBe(true)
  const approved = { ...args, ...preview }
  moved = true
  await expect(processSiyuanArchive(approved, true, api)).rejects.toThrow()
  moved = false
  await expect(processSiyuanArchive({ ...approved, instance: undefined }, true, api)).rejects.toThrow()
  const db = new WorkspaceRecords(':memory:')
  try {
    const proposal = db.propose('claw-assistant-main', 'siyuan_archive', 'connector', approved)
    const perform = () => processSiyuanArchive(approved, true, api)
    const [first, duplicate] = await Promise.allSettled([db.decide(proposal.id, 1, true, perform), db.decide(proposal.id, 1, true, perform)])
    expect(first).toMatchObject({ status: 'fulfilled', value: { state: 'done', result: expect.stringContaining('siyuan://blocks/' + id) } })
    expect(duplicate.status).toBe('rejected')
    const writes = call.mock.calls.filter(c => /createDocWithMd|appendBlock/.test(c[1]))
    expect(writes).toEqual([[args.instance, action === 'append' ? '/api/block/appendBlock' : '/api/filetree/createDocWithMd',
      action === 'append' ? { parentID: id, dataType: 'markdown', data: args.markdown } : { notebook: notebookId, path: args.path, markdown: args.markdown }, false]])
  } finally { db.close() }
})

it('delivers the original GIF on the tool-only turn, ignores quoted IDs, and reports missing originals', async () => {
  const dir = temp(), bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
  vi.stubEnv('RHARNESS_STICKERS_DIR', join(dir, 'stickers'))
  let id = '', mode = 'send'
  const server = await startStandaloneServer({ port: 0, stateDir: dir, liveAgents: false, driver: async req => {
    if (req.sessionId !== 'claw-assistant-main') return ''
    if (mode === 'quote') return 'The gallery ID is ' + id
    try {
      const result = await req.tools.get('sticker_send')!.execute({ id }, { signal: req.signal })
      req.onEvent('tool/result', { tool: 'sticker_send', output: JSON.stringify(result) })
      return ''
    } catch (err) { return String(err) }
  } })
  const post = async (path: string, data?: unknown) => {
    const res = await fetch(server.url + '/orchestrator/standalone/' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { 'x-orchestrator-request': '1', 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) })
    expect(res.status).toBe(200); return res.json()
  }
  try {
    const saved = await post('assistant/stickers', { name: '3D别急', dataBase64: bytes.toString('base64') })
    id = saved.sticker.id
    await post('assistant/messages', { text: '再来一张 3D别急' })
    await vi.waitFor(async () => expect((await post('assistant/messages')).messages.at(-1)).toMatchObject({ bot: true, sticker: { id } }))
    const res = await fetch(server.url + '/orchestrator/standalone/assistant/stickers/' + id + '/content', { headers: { 'x-orchestrator-request': '1' } })
    expect(res.headers.get('content-type')).toBe('image/gif'); expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes)
    mode = 'quote'; await post('assistant/messages', { text: '讨论这个 ID' })
    await vi.waitFor(async () => expect((await post('assistant/messages')).messages.at(-1)).toMatchObject({ bot: true, text: 'The gallery ID is ' + id }))
    expect((await post('assistant/messages')).messages.at(-1).sticker).toBeUndefined()
    rmSync(join(dir, 'stickers', saved.sticker.fileName)); mode = 'send'
    await post('assistant/messages', { text: '再发一张' })
    await vi.waitFor(async () => expect((await post('assistant/messages')).messages.at(-1).text).toContain('原图缺失'))
  } finally { await server.stop() }
})

it('uploads the original GIF, sends the returned image key to the owner, and surfaces each Feishu failure', async () => {
  const cred = join(temp(), 'credentials.json')
  writeFileSync(cred, JSON.stringify({ appId: 'fixture', appSecret: 'example', ownerOpenId: 'test-owner' }))
  vi.stubEnv('RHARNESS_FEISHU_CRED', cred)
  const bytes = Buffer.from('GIF89a-test')
  let errorCode = 0
  const transport = vi.fn(async (url: string, req: RequestInit) => {
    if (url.endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
    if (url.endsWith('/images')) {
      const image = (req.body as FormData).get('image') as File
      expect(image.type).toBe('image/gif')
      expect(image.name).toBe('sticker.gif')
      expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes)
      return Response.json({ code: errorCode, data: { image_key: 'test-image' } })
    }
    expect(url).toContain('/messages?receive_id_type=open_id')
    expect(JSON.parse(req.body as string)).toEqual({ receive_id: 'test-owner', msg_type: 'image', content: JSON.stringify({ image_key: 'test-image' }) })
    return Response.json({ code: errorCode })
  })
  vi.stubGlobal('fetch', transport)
  await sendFeishuImageMessage(await uploadFeishuImage(bytes, 'image/gif'))
  errorCode = 42
  await expect(uploadFeishuImage(bytes, 'image/gif')).rejects.toThrow(/上传失败.*42/)
  await expect(sendFeishuImageMessage('test-image')).rejects.toThrow(/投递失败.*42/)
  expect(transport).toHaveBeenCalledTimes(8)
})
