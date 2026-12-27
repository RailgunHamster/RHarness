import { marked } from 'marked'
import type { NativeMessage } from './federation-types.ts'

export type ResourceKind = 'image' | 'video' | 'audio' | 'html' | 'document' | 'file'
export interface ConversationResource {
  seq: number
  at: number
  kind: ResourceKind
  label: string
  path: string
  node?: string
  /** Embedded sources stay on their original node until a thumbnail or preview needs one. */
  inline?: number
  source?: string
}

export function resourceKey(item: ConversationResource) {
  return item.path ? (item.node ?? '') + '\0' + item.path : item.seq + ':' + item.inline
}

const extensions: Record<ResourceKind, RegExp> = {
  image: /^(png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i,
  video: /^(mp4|webm|mov|m4v|ogv|mkv|3gp)$/i,
  audio: /^(mp3|wav|ogg|m4a|flac)$/i,
  html: /^html?$/i,
  document: /^(md|markdown|txt|json|ya?ml|toml|csv|tsv|log|tsx?|jsx?|mjs|cjs|py|rs|cs|go|cpp|cc|c|hpp|h|java|kt|css|scss|xml|sql|sh|ps1|bat|ini|cfg|conf)$/i,
  file: /^(pdf|zip|docx?|xlsx?|pptx?)$/i,
}

function kindOf(path: string) {
  const ext = /\.([a-z0-9]+)(?::\d+(?:-\d+)?)?(?:[?#].*)?$/i.exec(path)?.[1]
  return ext && (Object.keys(extensions) as ResourceKind[]).find(k => extensions[k].test(ext))
}

type Message = Pick<NativeMessage, 'seq' | 'text' | 'at' | 'images'>

/** Scan only public content. Never follow links, read files, or index command output. */
function extract(m: Message, visit: (item: ConversationResource) => void) {
  const { seq, at } = m
  // RHarness attachment blocks retain the originating node even in a relayed message.
  const nodes = new Map<string, string>()
  if (m.text.includes('[参考资源附件]')) {
    for (const match of m.text.matchAll(/^-[ \t]+!?\[[^\n]*?\]\(<([^<>\r\n]+)>\)（节点：([^，\r\n]{1,120})，路径：/gm)) {
      nodes.set(match[1]!.replaceAll('\\','/'), match[2]!)
    }
  }
  let ordinal = 0
  function embedded(kind: ResourceKind, label: string, source: string) {
    visit({seq, at, kind, path: '', label, inline: ordinal++, source})
  }
  function add(raw: string, label = '', image = false, bare = false) {
    if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[a-z0-9+/=]+$/i.test(raw)) {
      embedded('image', label.slice(0, 100), raw)
      return
    }
    if (!raw || raw.length > 4096 || /[\u0000-\u001f<>]/.test(raw)) return
    let path = raw.trim().replaceAll('\\', '/').replace(/^file:\/\/(?=\/)/i, '').replace(/^\/(?=[a-z]:\/)/i, '')
    const external = /^https?:\/\//i.test(path)
    if (!path || path.startsWith('//') || path.startsWith('#') ||
      (!external && /^[\w+.-]+:/.test(path) && !/^[a-z]:\//i.test(path))) return
    if (!external) {
      path = path.split(/[?#]/)[0]!.replace(/^\.\//, '')
      try { path = decodeURIComponent(path) } catch {}
      if (/[\u0000-\u001f<>]/.test(path) || path.startsWith('//') || (/^[\w+.-]+:/.test(path) && !/^[a-z]:\//i.test(path))) return
    }
    const kind = kindOf(path) || (image && external ? 'image' : undefined)
    if (!kind || (bare && kind === 'document' && !/\.(md|markdown|txt|csv|tsv|json|log)$/i.test(path))) return
    const name = path.split(/[?#]/)[0]!.split('/').pop()
    const node = nodes.get(raw.replaceAll('\\','/')) ?? nodes.get(path)
    visit({seq, at, kind, path, ...(node ? {node} : {}), label: (label || name || path).slice(0, 140)})
  }
  for (const path of m.images ?? []) add(path, '', true)
  if (!/(?:!\[|\]\(|<(?:img|audio|video|source)\b|(?:`{3,}|~{3,})[ \t]*(?:html?|svg)|\.[a-z0-9]{1,8}\b)/i.test(m.text)) return
  try {
    // Walk the same GFM grammar as the reader, including tables and reference links.
    marked.walkTokens(marked.lexer(m.text, {gfm: true, breaks: true}), token => {
      if (token.type === 'image' || token.type === 'link') add(token.href, token.text, token.type === 'image')
      if (token.type === 'code' && /^(?:html?|svg)$/i.test(token.lang?.split(/\s/)[0] ?? '')) {
        embedded('html', token.lang === 'svg' ? 'SVG' : 'HTML', token.text)
      }
      if (token.type === 'html') {
        for (const match of token.raw.matchAll(/<(?:img|video|audio|source)\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) add(match[1]!)
      }
      if (token.type === 'codespan') add(token.text, '', false, true)
      if (token.type === 'text' && !token.tokens) {
        for (const match of token.text.matchAll(/\[[^\]\n]{0,256}\]\(([^()\r\n]{1,4096})\)/g)) add(match[1]!)
        for (const line of token.text.split(/\r?\n/)) {
          if (/^(?:[a-z]:[\\/]|\/|\.{1,2}\/)[^<>"|\r\n]+$/i.test(line.trim())) add(line, '', false, true)
        }
      }
    })
  } catch { /* malformed Markdown must not hide the rest of the conversation */ }
}

export function collectResources(rows: Message[], offset = 0, limit = 256) {
  const seen = new Set<string>()
  const resources: ConversationResource[] = []
  for (let i = rows.length - 1; i >= 0 && resources.length < limit; i--) {
    extract(rows[i]!, item => {
      const key = item.source ?? resourceKey(item)
      if (seen.has(key) || resources.length >= limit) return
      seen.add(key)
      if (seen.size <= offset) return
      delete item.source
      resources.push(item)
    })
  }
  return resources
}

export function embeddedResource(rows: Message[], seq: number, index: number) {
  const row = rows.find(m => m.seq === seq)
  let source: string | undefined
  if (row) extract(row, item => { if (item.inline === index) source = item.source })
  if (!source || source.length > 2_000_000) throw Error('内嵌资源不存在或过大，请查看原消息')
  return source
}
