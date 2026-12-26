/** Lightweight parser for the Markdown subset used in reports, chats, and questions; never interprets raw HTML into DOM. */

export type Inline =
  | { kind: 'text' | 'bold' | 'italic' | 'strike' | 'code'; text: string }
  | { kind: 'link'; text: string; url: string }
  | { kind: 'image'; alt: string; src: string }

export type Block =
  | { kind: 'heading'; level: number; text: string; line?: number }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; start?: number; items: string[] }
  | { kind: 'code'; language?: string; text: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'hr' }

function parseTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(c => c.trim())
}

function isTableSeparator(line: string | undefined): boolean {
  if (!line || !line.includes('|')) return false
  const cells = parseTableCells(line)
  return cells.length >= 2 && cells.every(c => /^:?-+:?$/.test(c))
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) {
    void error /* Not a URL after all; show it as written. */
    return url
  }
}

/** Splits plain text into text and bare-URL link nodes, excluding trailing sentence punctuation from URLs. */
export function linkify(text: string): Inline[] {
  return text
    .split(/(https?:\/\/[^\s)<>，。]*[^\s)<>，。.,;:!?'"])/)
    .filter(Boolean)
    .map((part): Inline => (/^https?:\/\//.test(part) ? { kind: 'link', text: shortUrl(part), url: part } : { kind: 'text', text: part }))
}

function stripDestination(raw: string): string {
  const s = raw.trim()
  if (s.startsWith('<') && s.endsWith('>')) return s.slice(1, -1).trim()
  // Strip optional Markdown title: `path "title"` or `path 'title'`
  const titled = /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(s)
  return titled ? titled[1]! : s
}

export function isSafeDestination(dest: string, allowDataImage = false): boolean {
  const s = dest.trim()
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return false
  // Windows drive path (e.g. C:/... or D:\...)
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true
  if (/^(?:https?:\/\/|file:\/\/|mailto:|codex:\/\/|#)/i.test(s)) return true
  if (allowDataImage && /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,/i.test(s)) return true
  // Reject dangerous or unrecognized URI schemes (javascript:, data:text/html, vbscript:, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return false
  return true
}

/**
 * Parses Markdown inline tokens: inline code, images `![alt](<dest>|dest)`, links `[label](<dest>|dest)`,
 * safe HTML `<img src="...">` / `<video src="...">`, bold `**...**`, strikethrough `~~...~~`, and bare URLs.
 */
export function inlines(text: string): Inline[] {
  const pattern =
    /(`[^`]+`|!\[[^\]]*\]\((?:<[^>\n]+>|[^)\n]+)\)|\[[^\]]+\]\((?:<[^>\n]+>|[^)\n]+)\)|<(?:img|video)\b[^>]*\bsrc=["']([^"']+)["'][^>]*>(?:<\/video>)?|\*\*[^*\n]+\*\*|~~[^~\n]+~~)/gi
  const out: Inline[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(...linkify(text.slice(lastIndex, match.index)))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      out.push({ kind: 'code', text: token.slice(1, -1) })
    } else if (token.startsWith('![')) {
      const img = /^!\[([^\]]*)\]\((<[^>\n]+>|[^)\n]+)\)$/.exec(token)
      const dest = img ? stripDestination(img[2]!) : ''
      if (img && isSafeDestination(dest, true)) {
        out.push({ kind: 'image', alt: img[1]!, src: dest })
      } else {
        out.push({ kind: 'text', text: token })
      }
    } else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\((<[^>\n]+>|[^)\n]+)\)$/.exec(token)
      const dest = link ? stripDestination(link[2]!) : ''
      if (link && isSafeDestination(dest, false)) {
        out.push({ kind: 'link', text: link[1]!, url: dest })
      } else {
        out.push({ kind: 'text', text: token })
      }
    } else if (/^<(?:img|video)\b/i.test(token)) {
      const src = (match[2] ?? '').trim()
      const alt = /\balt=["']([^"']*)["']/i.exec(token)?.[1] ?? ''
      if (src && isSafeDestination(src, true)) out.push({ kind: 'image', alt, src })
      else out.push({ kind: 'text', text: token })
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push({ kind: 'bold', text: token.slice(2, -2) })
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push({ kind: 'strike', text: token.slice(2, -2) })
    } else {
      out.push({ kind: 'text', text: token })
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < text.length) {
    out.push(...linkify(text.slice(lastIndex)))
  }
  return out
}

export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = []
  let list: Extract<Block, { kind: 'list' }> | undefined
  let quote: Extract<Block, { kind: 'blockquote' }> | undefined
  let code: { language?: string; lines: string[] } | undefined
  const flushCode = () => {
    if (!code) return
    blocks.push({ kind: 'code', ...(code.language ? { language: code.language } : {}), text: code.lines.join('\n') })
    code = undefined
  }
  // Always normalize CRLF (`\r\n`) and lone CR (`\r`) to `\n` so regexes using `.` and `$` match Windows files accurately.
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    if (code) {
      const end = /^\s*```\s*$/.test(line)
      if (end) flushCode()
      else code.lines.push(line)
      continue
    }
    const fence = /^\s*```\s*([\w-]+)?\s*$/.exec(line)
    if (fence) {
      list = undefined
      quote = undefined
      code = { ...(fence[1] ? { language: fence[1] } : {}), lines: [] }
      continue
    }
    if (line.includes('|') && isTableSeparator(rawLines[i + 1])) {
      list = undefined
      quote = undefined
      const headers = parseTableCells(line)
      const rows: string[][] = []
      i++ // skip separator line
      while (i + 1 < rawLines.length && rawLines[i + 1]!.trim().startsWith('|') && rawLines[i + 1]!.includes('|')) {
        i++
        rows.push(parseTableCells(rawLines[i]!))
      }
      blocks.push({ kind: 'table', headers, rows })
      continue
    }
    const bq = /^\s*>\s?(.*)$/.exec(line)
    if (bq) {
      list = undefined
      if (!quote) blocks.push(quote = { kind: 'blockquote', lines: [] })
      if (bq[1]!.trim()) quote.lines.push(bq[1]!.trim())
      continue
    }
    quote = undefined
    if (/^\s*(?:[-]{3,}|[*]{3,}|[_]{3,})\s*$/.test(line)) {
      list = undefined
      blocks.push({ kind: 'hr' })
      continue
    }
    const item = /^\s*[-*+]\s+(.*)$/.exec(line) ?? /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (item) {
      const ordered = !/^\s*[-*+]/.test(line)
      if (!list || list.ordered !== ordered) {
        const start = ordered ? Number.parseInt(line, 10) : 1
        blocks.push(list = { kind: 'list', ordered, ...(Number.isSafeInteger(start) && start !== 1 ? { start } : {}), items: [] })
      }
      list.items.push(item[1]!)
      continue
    }
    list = undefined
    const heading = /^\s*(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
    if (line.trim()) {
      blocks.push(
        heading
          ? { kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() }
          : { kind: 'paragraph', text: line },
      )
    }
  }
  flushCode()
  return blocks
}
