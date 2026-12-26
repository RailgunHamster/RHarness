import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createZstdDecompress } from 'node:zlib'

const block = 256 * 1024
const limit = 24 * 1024 * 1024

// Reject irrelevant JSONL records before decoding large binary attachments or tool output.
// Both Codex and DSH can store many concatenated Zstandard frames in one log.
export async function scanRecords(path: string, signal: AbortSignal, relevant: RegExp, visit: (line: string, offset: number) => void) {
  const file = createReadStream(path, {signal, highWaterMark: block})
  const decoder = /\.zstd?$/i.test(path) ? createZstdDecompress({chunkSize: block}) : undefined
  const stream = decoder ?? file
  if (decoder) {
    file.on('error', error => decoder.destroy(error))
    file.pipe(decoder)
  }
  const parts: Buffer[] = []
  let size = 0, ignore = false, position = 0, lineStart = 0
  try {
    for await (const chunk of stream) {
      signal.throwIfAborted()
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start)
        const end = newline < 0 ? chunk.length : newline
        if (!ignore && !size && (end - start >= 256 || newline >= 0)) {
          ignore = !relevant.test(chunk.toString('latin1', start, Math.min(end, start + 256)))
        }
        if (!ignore) {
          const piece = chunk.subarray(start, end)
          if (size + piece.length > limit) throw new Error('单条记录过大')
          if (newline < 0 || size) {
            parts.push(piece)
            size += piece.length
            if (newline >= 0) visit(Buffer.concat(parts, size).toString(), lineStart)
          } else visit(piece.toString(), lineStart)
        }
        if (newline < 0) break
        start = newline + 1
        lineStart = position + start
        ignore = false
        parts.length = size = 0
      }
      position += chunk.length
    }
    if (size) visit(Buffer.concat(parts, size).toString(), lineStart)
  } finally {
    file.destroy()
    stream.destroy()
  }
}

type Entry = { stamp: string; texts: string[]; bytes: number }

/** Keeps only visible message strings in a bounded, process-local cache. Nothing is persisted. */
export class MessageSearch {
  private entries = new Map<string, Entry>()
  private used = 0

  async find(path: string, signal: AbortSignal, relevant: RegExp, project: (line: string) => string | undefined,
    match: (text: string) => string | undefined) {
    const info = await stat(path)
    const stamp = info.size + ':' + info.mtimeMs
    const cached = this.entries.get(path)
    if (cached?.stamp === stamp) {
      for (let i = cached.texts.length - 1; i >= 0; i--) {
        const hit = match(cached.texts[i]!)
        if (hit) return hit
      }
      return
    }
    const entry: Entry = {stamp, texts: [], bytes: 0}
    let hit: string | undefined
    await scanRecords(path, signal, relevant, line => {
      const text = project(line)
      if (!text || text === entry.texts.at(-1)) return
      hit = match(text) ?? hit
      entry.bytes += 48 + text.length * 2
      if (entry.bytes <= limit) entry.texts.push(text)
    })
    if (entry.bytes <= limit) {
      const remove = (key: string) => {
        this.used -= this.entries.get(key)?.bytes ?? 0
        this.entries.delete(key)
      }
      remove(path)
      while (this.used + entry.bytes > limit || this.entries.size >= 512) remove(this.entries.keys().next().value!)
      this.entries.set(path, entry)
      this.used += entry.bytes
    }
    return hit
  }
}
