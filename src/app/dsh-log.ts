import { zstdDecompressSync } from 'node:zlib'

function zstdFrameEnd(input: Buffer, start: number): number {
  let offset = start
  const advance = (bytes: number) => {
    if (offset + bytes > input.length) return -1
    const p = offset
    offset += bytes
    return p
  }
  if (advance(4) < 0 || input.readUInt32LE(offset - 4) !== 0xfd2fb528) return -1
  const fPos = advance(1)
  if (fPos < 0) return -1
  const flags = input[fPos]!
  const single = !!(flags & 0x20)
  const sizeFlag = flags >>> 6
  const dictFlag = flags & 3
  if (advance((single ? 0 : 1) + (dictFlag === 3 ? 4 : dictFlag) + (sizeFlag ? 1 << sizeFlag : single ? 1 : 0)) < 0) return -1
  let last = false
  while (!last) {
    const hPos = advance(3)
    if (hPos < 0) return -1
    const header = input.readUIntLE(hPos, 3)
    const type = (header >>> 1) & 3
    if (advance(type === 1 ? 1 : header >>> 3) < 0) return -1
    last = !!(header & 1)
  }
  if ((flags & 4) && advance(4) < 0) return -1
  return offset
}

export function decodeZstdLog(buf: Buffer, maxOutput?: number): string {
  let remaining = maxOutput
  const chunks: Buffer[] = []
  let offset = 0
  while (offset < buf.length) {
    const end = zstdFrameEnd(buf, offset)
    if (end < 0) break
    if (remaining !== undefined && remaining <= 0) throw new Error('DSH transcript exceeds the read limit')
    try {
      const part = zstdDecompressSync(buf.subarray(offset, end), remaining === undefined ? {} : { maxOutputLength: remaining })
      chunks.push(part)
      if (remaining !== undefined) remaining -= part.length
    } catch (error) {
      if (maxOutput !== undefined) throw error
      break
    }
    offset = end
  }
  return Buffer.concat(chunks).toString('utf8')
}
