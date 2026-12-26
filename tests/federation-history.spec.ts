import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { historyPage, historyRequest, ArchiveCache, readTranscript, transcriptMessages } from '../src/app/federation-history.ts'
import { projectCodexRolloutTail, readCodexArchive } from '../src/app/federation-codex.ts'
import { parseClaudeTranscript } from '../src/app/federation-claude.ts'
import { parseCursorTranscript } from '../src/app/federation-cursor.ts'
import { parseAgyTranscript } from '../src/app/federation-antigravity.ts'
import type { NativeView } from '../src/app/federation-types.ts'

const dirs: string[] = []
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'federation-pages-'))
  dirs.push(dir)
  return join(dir,'thread.jsonl')
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true}) })
const thread = {id:'demo'}
const codexLine = (i: number) => JSON.stringify({type:'event_msg', payload:{
  type: i % 2 ? 'agent_message' : 'user_message', message:'中文 ' + i + (i === 2 ? ' Rare' : ''),
}}) + '\r\n'

it('keeps byte cursors stable for UTF-8 and CRLF across tail shifts, compressed history and appends', async () => {
  const path = fixture()
  const data = Array.from({length:400},(_,i) => codexLine(i) + JSON.stringify({type:'tool',output:'👍'.repeat(1024)}) + '\r\n').join('')
  writeFileSync(path, data)
  writeFileSync(path+'.zst', zstdCompressSync(Buffer.from(data)))
  const preview = projectCodexRolloutTail(thread,path,undefined,'preview')
  const all = await readCodexArchive(thread,path+'.zst')
  expect(all).toHaveLength(400)
  expect(preview.hasMore).toBe(true)
  expect(preview.messages.map(m=>m.seq)).toEqual(all.slice(-preview.messages.length).map(m=>m.seq))
  appendFileSync(path,codexLine(400))
  const expanded = await readCodexArchive(thread,path)
  expect(expanded.slice(0,400).map(m=>m.seq)).toEqual(all.map(m=>m.seq))
  const snapshot = {...preview, messages:expanded, hasMore:false}
  const first = historyPage(snapshot,{mode:'latest'})
  expect(first.messages).toHaveLength(12)
  const older = historyPage(snapshot,{mode:'before',seq:first.messages[0]!.seq})
  expect(older.messages).toEqual(expanded.slice(-44,-12))
  expect(historyPage(snapshot,{mode:'after',seq:older.messages.at(-1)!.seq}).messages).toEqual(first.messages)
  const prompts = historyPage(snapshot,{mode:'prompts'})
  expect(prompts.messages).toHaveLength(0)
  expect(prompts.history!.prompts).toHaveLength(201)
  const matches = historyPage(snapshot,{mode:'matches',query:'RARE'})
  expect(matches.history!.matches).toEqual([all[2]!.seq])
  expect(historyPage(snapshot,{mode:'around',seq:all[2]!.seq}).messages[2]?.text).toContain('Rare')
  expect(historyPage(snapshot,{mode:'first'}).history?.newer).toBe(true)
})

it('shares simultaneous reads, invalidates cached archives on change and does not accept file paths as cursors', async () => {
  const path = fixture()
  writeFileSync(path,codexLine(0))
  const cache = new ArchiveCache()
  let reads = 0
  const get = () => cache.get(path,()=> { reads++; return readCodexArchive(thread,path) })
  await Promise.all([get(),get()])
  expect(reads).toBe(1)
  appendFileSync(path,codexLine(1))
  expect(await get()).toHaveLength(2)
  expect(reads).toBe(2)
  expect(historyRequest.safeParse({mode:'before',seq:-1}).success).toBe(false)
  expect(historyRequest.safeParse({mode:'around',seq:path}).success).toBe(false)
  expect(historyPage({messages:[]} as unknown as NativeView, {mode:'matches',query:'rare'}).history?.matches).toEqual([])
})

it('searches beyond the last 180 messages and preserves source offsets across tail windows', async () => {
  const path = fixture()
  const raw = Array.from({length:400},(_,n)=>JSON.stringify({role:'user',content:'Q'+n,ignored:'a'.repeat(1750)})).join('\n')
  writeFileSync(path,raw)
  const tail = await readTranscript(path)
  expect(tail.offset).toBeGreaterThan(0)
  const parse = (line:string,offset:number) => parseClaudeTranscript(line,{},offset)
  const all = await transcriptMessages(path,parse)
  expect(all).toHaveLength(400)
  expect(parse(tail.raw,tail.offset).at(-1)?.seq).toBe(all.at(-1)?.seq)
  const text = Array.from({length:215},(_,n)=>JSON.stringify({role:'user',text:'Q'+n,message:{content:[{type:'text', text:'Q'+n}]}})).join('\n')
  expect(parseCursorTranscript(text,100,0)).toHaveLength(215)
  expect(parseAgyTranscript(text,{},0)).toHaveLength(215)
})

it('keeps early legacy messages when the same Codex log switches to item events', async () => {
  const path = fixture()
  const item = JSON.stringify({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage', id:'n',text:'中文 4'}}})
  writeFileSync(path, codexLine(0) + codexLine(1) + codexLine(4) + item + '\n')
  const rows = await readCodexArchive(thread,path)
  expect(rows.map(m=>m.text)).toEqual(['中文 0','中文 1','中文 4'])
  expect(rows.at(-1)?.nativeItemId).toBe('n')
})
