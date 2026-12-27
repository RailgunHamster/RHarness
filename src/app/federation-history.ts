import { collectResources, embeddedResource, type ConversationResource } from './federation-resources.ts'
import { scanRecords } from './federation-search.ts'
import { z } from 'zod'
import { open, stat } from 'node:fs/promises'
import type { NativeMessage, NativeView } from './federation-types.ts'

const seq = z.number().int().nonnegative()
export const historyRequest = z.discriminatedUnion('mode', [
  z.object({mode: z.literal('latest')}),
  z.object({mode: z.literal('preview')}),
  z.object({mode: z.literal('before'), seq}),
  z.object({mode: z.literal('after'), seq}),
  z.object({mode: z.literal('around'), seq}),
  z.object({mode: z.literal('first')}),
  z.object({mode: z.literal('resources'), offset: seq.optional()}),
  z.object({mode: z.literal('resource'), seq, index: seq}),
  z.object({mode: z.literal('prompts'), after: seq.optional()}),
  z.object({mode: z.literal('matches'), query: z.string().trim().min(1).max(4096)}),
])
export type HistoryRequest = z.infer<typeof historyRequest>
export type HistoryPrompt = Pick<NativeMessage, 'seq' | 'text' | 'at' | 'requestId'>
export interface HistoryPage {
  newer: boolean
  incomplete?: boolean
  resources?: ConversationResource[]
  nextOffset?: number
  source?: string
  prompts?: HistoryPrompt[]
  promptsAfter?: number
  matches?: number[]
}
export function needsArchive(request?: HistoryRequest) {
  return request && request.mode !== 'latest' && request.mode !== 'preview'
}

// Run on the device that owns the transcript. Internal audit reads keep their original sequence contract.
export function historyPage(view: NativeView, request?: HistoryRequest): NativeView {
  if (!request) return view
  const rows = view.messages
  const archive = needsArchive(request)
  const size = archive ? 32 : 12
  const page: HistoryPage = { newer: false, ...(archive && view.hasMore ? {incomplete:true} : {}) }
  if (request.mode === 'matches' || request.mode === 'prompts' || request.mode === 'resources' || request.mode === 'resource') {
    if (request.mode === 'resources') {
      const offset = request.offset ?? 0
      page.resources = collectResources(rows, offset, 257)
      if (page.resources.length > 256) {
        page.resources.pop()
        page.nextOffset = offset + 256
      }
    } else if (request.mode === 'resource') {
      page.source = embeddedResource(rows, request.seq, request.index)
    } else if (request.mode === 'prompts') {
      const after = request.after
      if (after !== undefined) page.promptsAfter = after
      page.prompts = rows.filter(m => m.role === 'user' && (after === undefined || m.seq > after)).map(({seq,text,at,requestId}) => ({seq,text:text.slice(0,240),at,requestId}))
    } else {
      const needle = request.query.toLowerCase()
      page.matches = rows.filter(m => m.text.toLowerCase().includes(needle)).map(m => m.seq)
    }
    return { ...view, messages: [], live: '', liveProgress: undefined, codexQueue: undefined, history: page }
  }
  let end = rows.length
  let start = Math.max(0, end - size)
  if (request.mode === 'first') { start = 0; end = size }
  if (request.mode === 'before') {
    const i = rows.findIndex(m => m.seq >= request.seq)
    end = i === -1 ? rows.length : i
    start = Math.max(0, end - size)
  }
  if (request.mode === 'after') {
    const i = rows.findIndex(m => m.seq > request.seq)
    start = i === -1 ? rows.length : i
    end = start + size
  }
  if (request.mode === 'around') {
    const i = rows.findIndex(m => m.seq === request.seq)
    if (i < 0) throw Error('原生会话中已找不到该消息')
    start = Math.max(0, i - size / 2)
    end = start + size
  }
  page.newer = end < rows.length
  return { ...view, messages: rows.slice(start, end), hasMore: start > 0 || !!view.hasMore, history: page }
}

// File offsets are stable across appends, unlike a position counted from a moving tail.
export async function readTranscript(path: string) {
  const file = await open(path, 'r')
  try {
    const {size} = await file.stat()
    const start = Math.max(0, size - 512 * 1024)
    const buf = Buffer.alloc(size - start)
    let n = 0
    while (n < buf.length) {
      const {bytesRead} = await file.read(buf, n, buf.length - n, start + n)
      if (!bytesRead) break
      n += bytesRead
    }
    const first = start ? buf.indexOf(10) + 1 : 0
    return { raw: start && !first ? '' : buf.toString('utf8', first, n), offset: start + first }
  } finally { await file.close() }
}

/** Shared, bounded cache of projected public messages. Concurrent page and search reads share one scan. */
export class ArchiveCache {
  private entries = new Map<string, { stamp: string; data: Promise<NativeMessage[]>; bytes: number }>()
  private bytes = 0

  async get(path: string, load: () => Promise<NativeMessage[]>) {
    const info = await stat(path)
    const stamp = [info.ino, info.mtimeMs, info.size].join(':')
    const existing = this.entries.get(path)
    if (existing?.stamp === stamp) return existing.data
    const remove = (key: string) => {
      this.bytes -= this.entries.get(key)?.bytes ?? 0
      this.entries.delete(key)
    }
    remove(path)
    const item = {stamp, data:load(), bytes:0}
    this.entries.set(path, item)
    try {
      const messages = await item.data
      if (this.entries.get(path) === item) {
        item.bytes = messages.reduce((n, m) => n + 160 + 2 * (m.text.length + (m.progress?.length ?? 0) +
          (m.images?.reduce((length, image) => length + image.length, 0) ?? 0)), 0)
        this.bytes += item.bytes
        while (this.entries.size > 12 || this.bytes > 32 * 1024 * 1024) remove(this.entries.keys().next().value!)
      }
      return messages
    } catch (error) {
      if (this.entries.get(path) === item) remove(path)
      throw error
    }
  }
}

export async function transcriptMessages(path: string, parse: (line: string, offset: number) => NativeMessage[]) {
  const messages: NativeMessage[] = []
  let turn = 0
  await scanRecords(path, AbortSignal.timeout(26000), /./, (line, offset) => {
    for (const message of parse(line, offset)) {
      if (message.role === 'user') turn++
      messages.push({...message, turn:Math.max(1, turn)})
    }
  })
  return messages
}
