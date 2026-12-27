import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { historyPage, historyRequest, ArchiveCache, readTranscript, transcriptMessages } from '../src/app/federation-history.ts'
import { readDshArchive } from '../src/app/federation-dsh.ts'
import { projectCodexRolloutTail, readCodexArchive, readCodexPrompts } from '../src/app/federation-codex.ts'
import { parseClaudeTranscript } from '../src/app/federation-claude.ts'
import { parseCursorTranscript } from '../src/app/federation-cursor.ts'
import { parseAgyTranscript } from '../src/app/federation-antigravity.ts'
import type { NativeView } from '../src/app/federation-types.ts'

const dirs: string[] = []

it('lists all public resource types newest first and fetches embedded previews separately', () => {
  const message = {seq: 1, role:'user', text:'![old](fig.png) [手册](<notes/read me.pdf>)', at:1, turn:1} as const
  const view = {id:'demo', messages:[message, {
    ...message, seq:2, images:['fig.png', 'data:image/png;base64,AAAA'], progress:'[secret](log.txt)',
    text:['[影片](video.mp4) [音频](music.ogg) [文档](<C:/demo/已粘贴的文本.txt>) [网页](a.html)',
      '[invalid](javascript:bad.html)', '```md','![x](test.png)','```', '```html','<main>Hello</main>','```',
      '<img src="images/s.png">'].join('\n'),
  }]} as NativeView
  const page = historyPage(view,historyRequest.parse({mode:'resources'}))
  expect(page.messages).toEqual([])
  expect(page.history?.resources?.map(r => [r.seq,r.kind,r.path])).toEqual([
    [2,'image','fig.png'],[2,'image',''],[2,'video','video.mp4'],[2,'audio','music.ogg'],
    [2,'document','C:/demo/已粘贴的文本.txt'],[2,'html','a.html'],[2,'html',''],[2,'image','images/s.png'],[1,'file','notes/read me.pdf'],
  ])
  expect(JSON.stringify(page)).not.toMatch(/AAAA|Hello|secret|test\.png/)
  expect(historyPage(view,{mode:'resource',seq:2,index:1}).history?.source).toBe('<main>Hello</main>')
  expect(() => historyPage(view,{mode:'resource',seq:1,index:1})).toThrow()
  expect(historyRequest.safeParse({mode:'resources',offset:-1}).success).toBe(false)
  const relayed = {...view, messages:['mac','pc'].map((node,seq) => ({...message, seq,
    text:'[参考资源附件]\n- [page](</work/a.html>)（节点：'+node+'，路径：`/work/a.html`）'}))}
  expect(historyPage(relayed,{mode:'resources'}).history?.resources?.map(r => r.node)).toEqual(['pc','mac'])
  const large = {...view,messages:Array.from({length:300},(_,i) => ({...message,seq:i, text:'[file]('+i+'.html)'}))}
  const first = historyPage(large,{mode:'resources'}).history!
  expect(first.nextOffset).toBe(256)
  expect(historyPage(large,{mode:'resources',offset:first.nextOffset}).history?.resources).toHaveLength(44)
})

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

it('keeps background Codex audit cursors aligned with pages after a large UTF-8 window shift', () => {
  const path = fixture()
  const pad = JSON.stringify({type:'tool',output:'👍'.repeat(16*1024)}) + '\r\n'
  writeFileSync(path, Array.from({length:144},(_,i)=>codexLine(i)+pad).join(''))
  const before = projectCodexRolloutTail(thread,path)
  const end = before.messages.at(-1)!
  appendFileSync(path, pad.repeat(24)+codexLine(145))
  const after = projectCodexRolloutTail(thread,path)
  expect(after.messages.length).toBeLessThan(before.messages.length)
  expect(after.messages.find(m=>m.text===end.text)?.seq).toBe(end.seq)
  expect(after.messages.at(-1)!.seq).toBeGreaterThan(end.seq)
  expect(after.messages.at(-1)?.seq).toBe(projectCodexRolloutTail(thread,path,undefined,true).messages.at(-1)?.seq)
  expect(after.sequenceSpace).toBe(before.sequenceSpace)
})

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
  const compressed = await readCodexPrompts(thread,path+'.zst')
  expect(compressed.map(m=>m.seq)).toEqual(prompts.history!.prompts!.slice(0,200).map(m=>m.seq))
  const after = all.at(-1)!.seq
  const delta = historyPage(snapshot,historyRequest.parse({mode:'prompts',after})).history!
  expect(delta.promptsAfter).toBe(after)
  expect(delta.prompts).toEqual(prompts.history!.prompts!.slice(-1))
  expect(historyRequest.safeParse({mode:'prompts',after:-1}).success).toBe(false)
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

it('indexes DSH user prompts without replies, tool events or internal goal reminders', async () => {
  const path = fixture()+'.zst'
  const content = [{type:'text',text:'提问'.repeat(200)}]
  const raw = [
    {type:'user/message',seq:5,data:{source:{kind:'user',rpcId:'r'},content}},
    {type:'user/message',seq:6,data:{source:{kind:'system'},content}},
    {type:'assistant/message',seq:7,data:{message:{content}}},
    {type:'tool/result',seq:8,data:{content}},
  ].map(x=>JSON.stringify(x)).join('\n')
  writeFileSync(path,zstdCompressSync(Buffer.from(raw)))
  const prompts = await readDshArchive(path,true)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatchObject({seq:5,requestId:'r',text:'提问'.repeat(120)})
  const full = await readDshArchive(path,false)
  expect(full.map(m=>m.seq)).toEqual([5,7])
  expect(full[0]?.text).toHaveLength(400)
})

it('keeps early legacy messages when the same Codex log switches to item events', async () => {
  const path = fixture()
  const item = JSON.stringify({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage', id:'n',text:'中文 4'}}})
  writeFileSync(path, codexLine(0) + codexLine(1) + codexLine(4) + item + '\n')
  const rows = await readCodexArchive(thread,path)
  expect(rows.map(m=>m.text)).toEqual(['中文 0','中文 1','中文 4'])
  expect(rows.at(-1)?.nativeItemId).toBe('n')
  expect((await readCodexPrompts(thread,path)).map(m=>m.seq)).toEqual([rows[0]!.seq, rows[2]!.seq])
})
