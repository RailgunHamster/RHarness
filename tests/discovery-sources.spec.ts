import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DiscoveryPlatformReader, readDiscoverySources, readSelectedDiscoveryMessages } from '../src/app/discovery-sources.ts'
import { discoverySummaryContext, recentDiscoveryHistory, scanProactiveDiscovery } from '../src/app/proactive-discovery.ts'

const at = '2026-12-01T23:00:00Z'
const now = Date.parse('2026-12-02T00:00:00Z')
const uid = '12345678-1234-1234-1234-123456789012'

it('reads native Antigravity and compressed DSH records while excluding metadata and automatic context', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-native-histories-'))
  try {
    const ag = join(home,'.gemini','antigravity','brain',uid,'.system_generated','logs')
    const dsh = join(home,'.dsh','sessions','--fixture--',uid)
    mkdirSync(ag,{recursive:true}); mkdirSync(dsh,{recursive:true})
    const created = new Date().toISOString()
    const request = { type:'USER_INPUT', source:'USER_EXPLICIT', created_at:created,
      content:'<USER_REQUEST>Show release changes</USER_REQUEST><ADDITIONAL_METADATA>private context</ADDITIONAL_METADATA>' }
    for (const name of ['transcript.jsonl','transcript_full.jsonl']) writeFileSync(join(ag,name),JSON.stringify(request))
    const frame = (kind:string,body:string) => zstdCompressSync(Buffer.from(JSON.stringify({
      type:'user/message', time:Date.parse(created), data:{ role:'user', source:{kind}, content:[{type:'text',text:body}] }
    })+'\n'))
    writeFileSync(join(dsh,'session.v4.jsonl.zstd'),Buffer.concat([frame('runtime-context','ignore'),frame('user','Read changelog')]))
    const read = await new DiscoveryPlatformReader().read([{provider:'dsh'},{provider:'antigravity'}],Date.now(),new AbortController().signal,home)
    expect(read.unavailable).toBe(0)
    expect(recentDiscoveryHistory(read.messages,Date.now()).sort()).toEqual(['Read changelog','Show release changes'])
    expect(read.coverage.map(c=>c.provider)).toEqual(['dsh','antigravity'])
  } finally { rmSync(home,{recursive:true,force:true}) }
})

it('reads only individually selected threads across providers and observes later appended messages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rharness-selected-discovery-'))
  const config = join(dir, 'discovery-sources.json')
  try {
    vi.stubEnv('CODEX_HOME', join(dir, '.codex'))
    const logs = join(dir, '.codex', 'sessions', '2026', '12', '01')
    mkdirSync(logs, { recursive: true })
    const codexPrompt = (message: string) => ({ timestamp: at, type: 'event_msg', payload: { type: 'user_message', message } })
    const logsFile = join(logs, 'rollout-2026-12-01-' + uid + '.jsonl')
    writeFileSync(logsFile, JSON.stringify(codexPrompt('Codex chat')) + '\n' + JSON.stringify({ timestamp: at, type: 'event_msg',
      payload: { type: 'agent_message', message: 'ignore assistant' } }) + '\n')
    writeFileSync(join(logs, 'rollout-2026-12-01-00000000-0000-0000-0000-000000000000.jsonl'), JSON.stringify(codexPrompt('unselected')))
    const file = (name: string, rows: unknown[]) => {
      const p = join(dir, name + '.jsonl')
      writeFileSync(p, rows.map(row => JSON.stringify(row)).join('\n'))
      return p
    }
    const sources = [
      { kind: 'rharness', id: 'session:my-dsh' },
      { kind: 'codex', id: 'codex://threads/' + uid },
      { kind: 'file', format: 'claude', provider: 'claude', path: file('claude', [
        { timestamp: at, type: 'user', message: { role: 'user', content: 'Claude chat' } },
        { timestamp: at, type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }, { type: 'text', text: 'tool payload' }] } },
      ]) },
      { kind: 'file', format: 'dsh', provider: 'dsh', path: file('dsh', [
        { at, type: 'user/message', data: { content: [{ type: 'text', text: 'DSH export' }, { type: 'image', text: 'ignore image' }] } },
      ]) },
      { kind: 'file', format: 'antigravity', provider: 'antigravity', path: file('agy', [{ timestamp: at, role: 'user', content: 'Antigravity chat' }]) },
      { kind: 'file', provider: 'cursor', path: file('cursor', [{ at, role: 'user', text: 'Cursor export' }]) },
      { kind: 'file', provider: 'future-harness', path: file('future', [{ at, role: 'user', text: 'Another tool' }]) },
      { kind: 'file', provider: 'missing', path: join(dir, 'missing.jsonl') },
    ]
    const readRharness = vi.fn(async () => [{ id: 'm', sender: 'operator' as const, at, text: 'RHarness thread' }])
    writeFileSync(config, JSON.stringify({ includePersonalAssistant: false, sources }))
    const selected = await readDiscoverySources(dir)
    expect(selected.includePersonalAssistant).toBe(false)
    const first = await readSelectedDiscoveryMessages(selected, readRharness)
    expect(first.unavailable).toBe(1)
    expect(readRharness).toHaveBeenCalledExactlyOnceWith('session:my-dsh')
    const match = recentDiscoveryHistory(first.messages, now)
    expect(match).toEqual(['RHarness thread', 'Codex chat', 'Claude chat', 'DSH export', 'Antigravity chat', 'Cursor export', 'Another tool'])
    appendFileSync(logsFile, JSON.stringify(codexPrompt('new Codex message')) + '\n')
    expect((await readSelectedDiscoveryMessages(selected, readRharness)).messages.map(m => m.text)).toContain('new Codex message')
    writeFileSync(config, JSON.stringify({ includePersonalAssistant: false, sources: sources.filter(item => item.kind !== 'codex') }))
    expect((await readSelectedDiscoveryMessages(await readDiscoverySources(dir), readRharness)).messages.map(m => m.text)).not.toContain('Codex chat')
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('inventories enabled platforms, discovers new threads automatically, and removes revoked platforms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rharness-platform-discovery-'))
  try {
    vi.stubEnv('CODEX_HOME', join(dir, '.codex'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, '.claude'))
    const codex = join(dir, '.codex', 'sessions', '2026', '12', '01')
    const claude = join(dir, '.claude', 'projects', 'my-project')
    const agy = join(dir, '.gemini', 'antigravity', 'brain', uid, '.system_generated', 'logs')
    const cursor = join(dir, '.cursor', 'projects', 'my-project', 'agent-transcripts', uid)
    for (const path of [codex, claude, agy, cursor]) mkdirSync(path, { recursive: true })
    const today = new Date().toISOString()
    const todayMs = Date.parse(today)
    const codexRow = (message: string) => ({ timestamp: today, type: 'event_msg', payload: { type: 'user_message', message } })
    writeFileSync(join(codex, 'rollout-1.jsonl'), JSON.stringify(codexRow('First Codex chat')))
    writeFileSync(join(codex, 'rollout-2.jsonl'), JSON.stringify(codexRow('Second Codex chat')))
    writeFileSync(join(claude, uid + '.jsonl'), JSON.stringify({ timestamp: today, type: 'user', message: { role: 'user', content: 'Claude history' } }))
    writeFileSync(join(agy, 'transcript.jsonl'), JSON.stringify({ timestamp: today, role: 'user', text: 'Antigravity history' }))
    writeFileSync(join(cursor, uid + '.jsonl'), [
      { role: 'user', message: { content: [{ type:'text', text:'<image_files>hidden attachment</image_files>' },
        { type:'text', text:'<user_query>Cursor history</user_query>' }] } },
      { role: 'assistant', text: 'not the user' },
      { role: 'user', message:{content:[{type:'text',text:'<image_files>no operator input</image_files>'}]} },
    ].map(row => JSON.stringify(row)).join('\n'))
    const reader = new DiscoveryPlatformReader()
    const signal = new AbortController().signal
    const read = (providers: string[]) => reader.read(providers.map(provider => ({ provider })), todayMs + 5000, signal, dir)
    const initial = await read(['codex', 'antigravity', 'cursor'])
    expect(initial.unavailable).toBe(0)
    expect(initial.messages.map(m => m.text).sort()).toEqual(['Antigravity history', 'Cursor history', 'First Codex chat', 'Second Codex chat'])
    writeFileSync(join(codex, 'rollout-3.jsonl'), JSON.stringify(codexRow('New Codex chat')))
    expect((await read(['codex'])).messages.map(m => m.text).sort()).toEqual(['First Codex chat', 'New Codex chat', 'Second Codex chat'])
    expect((await read(['claude'])).messages.map(m => m.text)).toEqual(['Claude history'])
    expect((await read([])).messages).toEqual([])
    writeFileSync(join(codex, 'rollout-2026-12-02-' + uid + '_' + uid + '.jsonl'), JSON.stringify({timestamp:today,
      type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'Desktop user message'}]}}}))
    const single=await readSelectedDiscoveryMessages({includePersonalAssistant:false,includeRharnessConversations:false,
      sources:[{kind:'codex',id:uid}],platforms:[],noteFolders:[]},async()=>[],dir)
    expect(single.messages.map(m=>m.text)).toContain('Desktop user message')
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps curated notes separate from chats and skips indexes, code, private lines and assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rharness-curated-discovery-'))
  try {
    for (const name of ['notes', '_meta', 'assets', '.git']) mkdirSync(join(dir, name))
    const stamp = '2026-10-30'
    writeFileSync(join(dir, 'notes', 'decision.md'), [
      '---', 'topic: "Studio interoperability"', 'updated_at: "' + stamp + '"', 'sources: private source list', '---',
      '# Decision', 'Use public integration docs before selecting a 3D workflow.', 'API token: pretend-secret',
      '~~~powershell', 'not a note', '~~~', '[Reference](https://example.org/ref)',
    ].join('\n'))
    for (const path of ['README.md', 'AGENTS.md', 'INDEX.md', '_meta/notice.md', 'assets/image.md', '.git/hidden.md'])
      writeFileSync(join(dir, path), '# Ignore this file')
    const when = Date.parse('2026-12-02T03:00:00Z')
    const signal = new AbortController().signal
    const reader = new DiscoveryPlatformReader()
    const out = await reader.read([{ provider: 'curated-notes', root: dir, format: 'notes' }], when, signal)
    expect(out.messages).toHaveLength(1)
    expect(out.messages[0]?.at).toBe('2026-10-30T00:00:00.000Z')
    const context = discoverySummaryContext(out.messages, when)
    expect(context).toEqual(['Studio interoperability Decision Use public integration docs before selecting a 3D workflow. Reference'])
    const model = vi.fn(async () => '{"topics":[]}')
    const state = await scanProactiveDiscovery({ nextAt: 0, candidates: [] }, when, signal, [], { model, search: vi.fn() }, context)
    expect(model).toHaveBeenCalledExactlyOnceWith('interests', { history: [], summaries: context }, signal)
    expect(state.candidates).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
