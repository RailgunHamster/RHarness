import { useBackAction } from './app-back.ts'
/** Context-free renderer for the panel's safe Markdown subset, GFM tables, rich local/remote media (images, videos, audio), and document links. */
import { Fragment, createElement, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { marked, type MarkedToken, type Token, type Tokens } from 'marked'
import { inlines, isSafeDestination, type Inline } from './markdown.ts'
import { HtmlSnippet } from './html-preview.tsx'
import { CustomVideoPlayer } from './video-player.tsx'

const external = { target: '_blank', rel: 'noopener noreferrer' } as const

export interface OpenMarkdownEventDetail {
  path: string
  line?: number
  anchor?: string
  basePath?: string
  sourceNode?: string
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif|ico)(?:[?#].*)?$/i
const VIDEO_EXT = /\.(?:mp4|webm|mov|m4v|ogv|mkv|3gp)(?:[?#].*)?$/i
const AUDIO_EXT = /\.(?:mp3|wav|ogg|m4a|flac)(?:[?#].*)?$/i
const PDF_EXT = /\.pdf(?:[?#].*)?$/i
const READABLE_DOC_EXT = /\.(?:md|markdown|txt|json|ya?ml|toml|csv|tsv|log|tsx?|jsx?|mjs|cjs|py|rs|cs|go|cpp|cc|c|hpp|h|java|kt|css|scss|html?|xml|sql|sh|ps1|bat|ini|cfg|conf)(?::\d+(?:-\d+)?)?(?:#[\w-]+)?$/i

function cleanTargetPath(raw: string): string {
  let s = raw.trim()
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim()
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '')
    if (/^\/[a-zA-Z]:[\\/]/.test(s)) s = s.slice(1)
  }
  try { s = decodeURIComponent(s) } catch {}
  return s.trim()
}

function fileBasename(raw: string): string {
  const cleaned = cleanTargetPath(raw).split(/[?#]/)[0] ?? raw
  return cleaned.replaceAll('\\', '/').split('/').at(-1) || cleaned
}

export function buildAssetUrl(rawSrc: string, basePath?: string, sourceNode?: string): string {
  const trimmed = rawSrc.trim()
  if (/^(?:https?:\/\/|data:image\/|blob:)/i.test(trimmed)) return trimmed
  const cleaned = cleanTargetPath(trimmed)
  const qs = new URLSearchParams({ path: cleaned })
  if (basePath?.trim()) qs.set('base', basePath.trim())
  if (sourceNode?.trim()) qs.set('node', sourceNode.trim())
  return `/orchestrator/standalone/markdown/asset?${qs.toString()}`
}

export function openMarkdownViewer(rawTarget: string, extra?: { basePath?: string; sourceNode?: string }): void {
  const trimmed = cleanTargetPath(rawTarget)
  if (!trimmed || typeof window === 'undefined') return
  let target = trimmed
  let anchor: string | undefined
  let line: number | undefined
  const hashIdx = target.indexOf('#')
  if (hashIdx >= 0) {
    const hashPart = target.slice(hashIdx + 1)
    target = target.slice(0, hashIdx)
    const ghLine = /^L(\d+)(?:-L?\d+)?$/i.exec(hashPart)
    if (ghLine) line = Number(ghLine[1])
    else anchor = hashPart
  }
  const lineMatch = /^(.+?\.[a-z0-9]{1,12}):(\d+)(?:-\d+)?$/i.exec(target)
  if (lineMatch) {
    target = lineMatch[1]!
    line = line ?? Number(lineMatch[2])
  }
  window.dispatchEvent(
    new CustomEvent<OpenMarkdownEventDetail>('rharness:open-markdown', {
      detail: {
        path: target,
        ...(line !== undefined ? { line } : {}),
        ...(anchor ? { anchor } : {}),
        ...(extra?.basePath ? { basePath: extra.basePath } : {}),
        ...(extra?.sourceNode ? { sourceNode: extra.sourceNode } : {}),
      },
    }),
  )
}

export function isMarkdownFilePath(value: string): boolean {
  const s = cleanTargetPath(value)
  if (!s || /^https?:\/\//i.test(s) || (/^[a-z]+:/i.test(s) && !/^[a-zA-Z]:[\\/]/.test(s))) return false
  return /\.(?:md|html?)(?::\d+(?:-\d+)?)?(?:#[\w-]+)?$/i.test(s)
}

function isLocalPath(value: string): boolean {
  const s = value.trim()
  if (!s || /^(?:https?:\/\/|mailto:|tel:|codex:\/\/|#)/i.test(s)) return false
  if (/^file:\/\//i.test(s)) return true
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true
  if (/^(?:\/|\.{1,2}\/)/.test(s)) return true
  return !/^[a-z][a-z0-9+.-]*:/i.test(s)
}

function renderTextWithMdLinks(text: string, basePath?: string, sourceNode?: string): ReactNode[] {
  // Match bare file paths ending in `.md` (with optional `:line`), without breaking words
  const pattern = /(?<![\w/\\.-])((?:[a-zA-Z]:[\\/]|(?:\.{0,2}[\\/])?[\w.-]+[\\/])[\w./\\-]*\.(?:md|html?)(?::\d+(?:-\d+)?)?|\b(?:README|SETUP|AGENTS)\.md\b|[\w.-]+\.html?\b)/gi
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  let keySeq = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(<Fragment key={`t-${keySeq++}`}>{text.slice(lastIndex, match.index)}</Fragment>)
    }
    const targetPath = (match[1] ?? '').trim()
    if (targetPath && !/^https?:\/\//i.test(targetPath)) {
      nodes.push(
        <button
          key={`md-${keySeq++}`}
          type="button"
          className="dt-textlink"
          data-ctx-file-path={targetPath}
          title={`点击在网页阅读器中打开 ${targetPath}`}
          onClick={e => {
            e.preventDefault()
            e.stopPropagation()
            openMarkdownViewer(targetPath, { basePath, sourceNode })
          }}
        >
          {targetPath}
        </button>,
      )
    } else {
      nodes.push(<Fragment key={`raw-${keySeq++}`}>{match[0]}</Fragment>)
    }
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) {
    nodes.push(<Fragment key={`tail-${keySeq++}`}>{text.slice(lastIndex)}</Fragment>)
  }
  return nodes.length ? nodes : [<Fragment key="full">{text}</Fragment>]
}

// Retain only dimensions for recently seen resources, never inline image data.
const mediaSizes = new Map<string, { width: number; height: number }>()

function MediaFigure({
  src,
  alt,
  basePath,
  sourceNode,
  onZoom,
}: {
  src: string
  alt: string
  basePath?: string
  sourceNode?: string
  onZoom?: (src: string, alt: string) => void
}) {
  const resolved = buildAssetUrl(src, basePath, sourceNode)
  const label = alt.trim() || fileBasename(src)
  if (VIDEO_EXT.test(src)) {
    return (
      <span className="dt-md-media dt-md-media-video" data-ctx-file-path={src}>
        <CustomVideoPlayer src={resolved} title={label} filePath={src} />
      </span>
    )
  }
  if (AUDIO_EXT.test(src)) {
    return (
      <span className="dt-md-media" data-ctx-file-path={src}>
        <audio className="dt-md-audio" controls preload="metadata" src={resolved} />
        <span className="dt-md-media-caption">
          <span>🎵 {label}</span>
          <a className="dt-inline-link" href={resolved} {...external}>下载 ↗</a>
        </span>
      </span>
    )
  }
  return (
    <span className="dt-md-media" data-ctx-file-path={src}>
      <img
        className="dt-md-img"
        src={resolved}
        alt={label}
        loading="lazy"
        {...mediaSizes.get(resolved)}
        onLoad={e => {
          const {naturalWidth: width, naturalHeight: height} = e.currentTarget
          if (!width || !height || resolved.length > 2048 || resolved.startsWith('data:')) return
          if (mediaSizes.size >= 256) mediaSizes.delete(mediaSizes.keys().next().value!)
          mediaSizes.set(resolved, {width, height})
        }}
        onClick={() => onZoom?.(resolved, label)}
      />
      {alt.trim() && <span className="dt-md-media-caption">{alt.trim()}</span>}
    </span>
  )
}

export function headingAnchorId(prefix: string, index: number): string {
  return `${prefix}-heading-${index}`
}

export function markdownTokens(text: string): Token[] {
  try { return marked.lexer(text.replace(/^\uFEFF/, ''), {gfm:true, breaks:true}) }
  catch { return [{ type:'text', text, raw:text }] }
}

export function Inlines({
  parts,
  label,
  basePath,
  sourceNode,
  onZoom,
}: {
  parts: Inline[]
  label?: ReactNode
  basePath?: string
  sourceNode?: string
  onZoom?: (src: string, alt: string) => void
}) {
  return <>{parts.map((part, index) => {
    if (part.kind === 'bold') return <strong key={index}>{part.text}</strong>
    if (part.kind === 'italic') return <em key={index}>{part.text}</em>
    if (part.kind === 'strike') return <del key={index}>{part.text}</del>
    if (part.kind === 'code') {
      if (isMarkdownFilePath(part.text)) {
        return (
          <code key={index} className="dt-code">
            <button
              type="button"
              className="dt-textlink dt-mono"
              data-ctx-file-path={part.text}
              title={`点击在网页阅读器中打开 ${part.text}`}
              onClick={e => {
                e.preventDefault()
                e.stopPropagation()
                openMarkdownViewer(part.text, { basePath, sourceNode })
              }}
            >
              {part.text}
            </button>
          </code>
        )
      }
      return <code key={index} className="dt-code">{part.text}</code>
    }
    if (part.kind === 'image') {
      return <MediaFigure key={index} src={part.src} alt={part.alt} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} />
    }
    if (part.kind === 'link') {
      const content = label ?? part.text
      const target = part.url
      if (/^#(?:federation|spaces)(?:\?|$)/i.test(target.trim())) {
        let sessionRefAttr: string | undefined
        try {
          const q = target.split('?')[1]
          if (q) sessionRefAttr = new URLSearchParams(q).get('session') ?? undefined
        } catch {}
        return (
          <button
            key={index}
            type="button"
            className="dt-textlink"
            {...(sessionRefAttr ? { 'data-ctx-session-ref': sessionRefAttr } : {})}
            title={`点击跳转到协调中介：${part.text}`}
            onClick={e => {
              e.preventDefault()
              e.stopPropagation()
              if (typeof window !== 'undefined') window.location.hash = target.trim()
            }}
          >
            {content}
          </button>
        )
      }
      const cleaned = cleanTargetPath(target)
      if (VIDEO_EXT.test(cleaned) || AUDIO_EXT.test(cleaned)) {
        return <MediaFigure key={index} src={target} alt={part.text} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} />
      }
      if (isLocalPath(target)) {
        if (IMAGE_EXT.test(cleaned)) {
          return <MediaFigure key={index} src={target} alt={part.text} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} />
        }
        if (PDF_EXT.test(cleaned)) {
          const href = buildAssetUrl(target, basePath, sourceNode)
          return (
            <a key={index} className="dt-inline-link" href={href} title={cleaned} data-ctx-file-path={cleaned} {...external}>
              {content}
            </a>
          )
        }
        if (READABLE_DOC_EXT.test(cleaned)) {
          const pasted = /[\\/]\.codex[\\/]attachments[\\/].+\.txt$/i.test(cleaned)
          return (
            <button
              key={index}
              type="button"
              className={pasted ? 'dt-textlink rf-pasted' : 'dt-textlink'}
              data-ctx-file-path={cleaned}
              title={`点击在网页阅读器中打开 ${cleaned}`}
              onClick={e => {
                e.preventDefault()
                e.stopPropagation()
                openMarkdownViewer(cleaned, { basePath, sourceNode })
              }}
            >
              {pasted ? <><strong>{fileBasename(cleaned)}</strong><span>{content}</span></> : content}
            </button>
          )
        }
        const href = buildAssetUrl(target, basePath, sourceNode)
        return (
          <a key={index} className="dt-inline-link" href={href} title={cleaned} data-ctx-file-path={cleaned} {...external}>
            {content}
          </a>
        )
      }
      return <a key={index} className="dt-inline-link" href={target} title={target} {...external}>{content}</a>
    }
    return <Fragment key={index}>{renderTextWithMdLinks(part.text, basePath, sourceNode)}</Fragment>
  })}</>
}

// Earlier RHarness versions encoded uploads as a Markdown list with repeated local paths.
// Match only complete generated blocks, so examples in code and ordinary lists stay intact.
function resourceList(token: Token | undefined) {
  if (token?.type !== 'list' || token.ordered) return
  const files = []
  for (const item of token.items as Tokens.ListItem[]) {
    const match = /^- (!?)\[([^\[\]\r\n]+)\]\(<((?:[a-z]:[\\/]|\/(?!\/))[^<>\r\n]+)>\)（(?:节点：(.+?)，)?路径：`\3`）$/i.exec(item.raw.trimEnd())
    if (!match) return
    const [, image, label, path, node] = match
    files.push({image: !!image, label: label!, path: path!.replaceAll('\\', '/'), node})
  }
  return files
}

export function MarkdownText({
  text,
  images,
  idPrefix = 'md',
  basePath,
  sourceNode,
}: {
  text: string
  images?: string[]
  idPrefix?: string
  basePath?: string
  sourceNode?: string
}) {
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null)
  useBackAction(!!zoom, 150, () => setZoom(null))
  const onZoom = (src: string, alt: string) => setZoom({ src, alt })
  const props = {basePath, sourceNode, onZoom}
  // Use the lexer only. Never insert the parser's HTML into the document.
  function render(tokens: Token[], depth = 0, inLink = false): ReactNode {
    if (depth > 32) return tokens.map(t => t.raw).join('')
    return tokens.map((value, index) => {
      const token = value as MarkedToken
      const children = (nested: Token[]) => render(nested, depth + 1, inLink)
      const part = (item: Inline, label?: ReactNode) =>
        <Inlines key={index} parts={[item]} {...props} label={label} />
      if (depth === 0 && resources.has(index)) {
        return resources.get(index)?.map(({path, image, label, node}, i) => {
          const fileProps = {...props, sourceNode: node || sourceNode}
          if (image && images?.some(src => src.replaceAll('\\', '/') === path)) return null
          return image
            ? <MediaFigure key={i} src={path} alt="" {...fileProps} />
            : <div key={i}><Inlines parts={[{kind:'link', text:label, url:path}]} {...fileProps} /></div>
        })
      }
      switch (token.type) {
        case 'space': case 'def': return null
        case 'br': return <br key={index} />
        case 'hr': return <hr key={index} className="dt-md-hr" />
        case 'heading':
          return createElement('h' + Math.max(2,token.depth), {
            key:index, id:depth ? undefined : headingAnchorId(idPrefix,index),
            className:'dt-md-heading', 'data-level':token.depth,
          }, children(token.tokens))
        case 'paragraph':
          return <div className="dt-md-p" key={index}>{children(token.tokens)}</div>
        case 'blockquote':
          return <blockquote key={index} className="dt-md-blockquote">{children(token.tokens)}</blockquote>
        case 'strong': return <strong key={index}>{children(token.tokens)}</strong>
        case 'em': return <em key={index}>{children(token.tokens)}</em>
        case 'del': return <del key={index}>{children(token.tokens)}</del>
        case 'escape': return token.text
        case 'codespan': return inLink ? <code key={index} className="dt-code">{token.text}</code> : part({kind:'code',text:token.text})
        case 'code': {
          const language = token.lang?.split(/\s+/)[0]
          if (/^(?:html?|svg)$/i.test(language ?? '')) return <HtmlSnippet key={index} source={token.text} />
          return <pre key={index} className="dt-md-pre">
            {language && <span className="dt-md-code-lang">{language}</span>}
            <code>{token.text}</code>
          </pre>
        }
        case 'list': {
          const items = token.items.map((item,i) => <li key={i} data-task={item.task || undefined}>{children(item.tokens)}</li>)
          return token.ordered ? <ol key={index} start={Number(token.start)}>{items}</ol> : <ul key={index}>{items}</ul>
        }
        case 'checkbox': return <input key={index} type="checkbox" checked={token.checked} disabled />
        case 'table': {
          const cells = (tag:'th'|'td', row:Tokens.TableCell[]) => row.map((cell,i) =>
            createElement(tag,{key:i,style:{textAlign:cell.align ?? undefined}},children(cell.tokens)))
          return <div key={index} className="dt-md-table-wrap">
            <table className="dt-table dt-md-table">
              <thead><tr>{cells('th',token.header)}</tr></thead>
              <tbody>{token.rows.map((row,i) => <tr key={i}>{cells('td',row)}</tr>)}</tbody>
            </table>
          </div>
        }
        case 'link':
          if (inLink || !isSafeDestination(token.href)) return token.raw
          return part({kind:'link',text:token.text,url:token.href}, render(token.tokens,depth+1,true))
        case 'image':
          return isSafeDestination(token.href,true) ? part({kind:'image',alt:token.text,src:token.href}) : token.raw
        case 'html':
          if (/^<br\s*\/?\s*>$/i.test(token.raw)) return <br key={index} />
          if (/^<\/video>$/i.test(token.raw)) return null
          if (/^<(?:img|video)\b[^>]*>(?:<\/video>)?\s*$/i.test(token.raw)) {
            const media = inlines(token.raw.trim())[0]
            if (media?.kind === 'image') return part(media)
          }
          return token.raw
        case 'text':
          if (token.tokens) return <Fragment key={index}>{children(token.tokens)}</Fragment>
          if (inLink) return token.text
          // Keep native links to unescaped Windows paths with spaces from older transcripts.
          if (/\]\([A-Za-z]:[\\/]/.test(token.text)) return <Inlines key={index} parts={inlines(token.text)} {...props} />
          return part({kind:'text',text:token.text})
        default: return value.raw
      }
    })
  }
  const {tokens, resources} = useMemo(() => {
    const tokens = markdownTokens(text)
    const resources = new Map<number, ReturnType<typeof resourceList>>()
    if (text.includes('[参考资源附件]')) tokens.forEach((token, i) => {
      if (token.type !== 'paragraph' || token.text !== '[参考资源附件]') return
      const files = resourceList(tokens[i + 1])
      if (files?.length) {
        resources.set(i, files)
        resources.set(i + 1, undefined)
      }
    })
    return {tokens, resources}
  }, [text])
  return (
    <div className="dt-md">
      {images?.map(src => <MediaFigure key={src} src={src} alt="" {...props} />)}
      {render(tokens)}
      {zoom && typeof document !== 'undefined' && createPortal(
        <div className="dt-md-lightbox" role="dialog" aria-modal="true" aria-label={zoom.alt} onClick={() => setZoom(null)}>
          <div className="dt-md-lightbox-inner" onClick={e => e.stopPropagation()}>
            <img src={zoom.src} alt={zoom.alt} />
            <div className="dt-md-lightbox-bar">
              <span>{zoom.alt}</span>
              <div>
                <a className="dt-inline-link" href={zoom.src} {...external}>原图 ↗</a>
                <button type="button" className="dt-btn dt-btn-sm" onClick={() => setZoom(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
