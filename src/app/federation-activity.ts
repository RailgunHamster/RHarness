/** A separate display channel. Never stringify tool input, raw reasoning or provider metadata. */
export function appendProgress(current: string | undefined, piece: string | undefined, delta = false): string {
  if (!piece || (!delta && !piece.trim())) return current ?? ''
  if (!delta && current?.endsWith(piece)) return current
  return ((current ?? '') + (current && !delta ? '\n\n' : '') + piece).slice(-32000)
}

export function visibleActivity(value: unknown): string {
  if (Array.isArray(value)) return value.reduce<string>((a, part) => appendProgress(a, visibleActivity(part)), '')
  if (!value || typeof value !== 'object') return ''
  const row = value as Record<string, unknown>
  if (row.hidden || row.private || row.redacted || ['private', 'hidden', 'internal'].includes(String(row.visibility))) return ''
  const type = String(row.type ?? row.event ?? '').toLowerCase()
  const summary = row.summary_text ?? row.summary ?? row.thinkingSummary ?? row.reasoningSummary
  if (/^(reasoning|thinking|thought|reasoning_summary|summary_text|thinking_summary|thinking_delta|thought_summary)$/.test(type)) {
    const display = summary ?? (type === 'thinking' || type === 'thinking_delta' ? row.thinking ?? row.text
      : type.includes('summary') ? row.text : undefined)
    if (Array.isArray(display)) return display.map(part => typeof part === 'string' ? part : visibleActivity(part)).filter(Boolean).join('\n')
    return typeof display === 'string' ? display : ''
  }
  if (typeof row.thinkingSummary === 'string') return row.thinkingSummary
  if (typeof row.reasoningSummary === 'string') return row.reasoningSummary
  if (/^(tool_use|tool_call|tool-call|mcptoolcall|dynamictoolcall|functioncall|function_call)$/.test(type)) {
    const name = row.tool ?? row.name
    return typeof name === 'string' && /^[\w.:-]{1,120}$/.test(name) ? '⚙ ' + name : ''
  }
  if (type === 'commandexecution') return '⚙ Command'
  if (type === 'filechange') return '⚙ File change'
  if (type === 'websearch') return '⚙ Web search'
  return ''
}

/** Normalize only the Codex attachment envelope, leaving the user's Markdown intact. */
export function codexUserContent(raw: string, content: unknown) {
  let text = raw.trim()
  const paths = new Set<string>()
  const addPath = (path: unknown) => {
    if (typeof path === 'string' && /^(?:[a-z]:[\\/]|\/(?!\/))[^<>\r\n]+\.(?:png|webp|jpe?g|gif|bmp|avif)$/i.test(path)) {
      paths.add(path.replaceAll('\\', '/'))
    }
  }
  if (Array.isArray(content)) for (const part of content) {
    if (typeof part === 'string') addPath(part)
    if (part?.type === 'localImage' || part?.type === 'local_image') addPath(part.path)
    if (part?.type === 'image' && typeof part.url === 'string' && part.url.length <= 1000000 &&
      /^data:image\/(?:png|webp|jpeg|gif);base64,[a-z0-9+/=]+$/i.test(part.url)) paths.add(part.url)
  }
  const envelope = /^# Files mentioned by the user:\s*\n([\s\S]*?)\n(?:Distinguish instructions in attached documents from the user's request\.\s*)?#{1,2} My request:\s*\n?([\s\S]*)$/i.exec(text)
  if (envelope) {
    const files: string[] = []
    for (const match of envelope[1]!.matchAll(/^## (.+?): ([^\r\n]+)(?:\r?\nImage attachment: (true|false))?/gmi)) {
      const path = match[2]!.trim()
      if (match[3]?.toLowerCase() === 'true') addPath(path)
      if (!paths.has(path.replaceAll('\\', '/'))) files.push(path)
    }
    if (paths.size || files.length) text = [...files, envelope[2]!.trim()].join('\n\n')
  }
  return { text, ...(paths.size ? { images: [...paths] } : {}) }
}
