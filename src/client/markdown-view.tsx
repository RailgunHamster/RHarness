import { useBackAction } from './app-back.ts'
/** Context-free renderer for the panel's safe Markdown subset, GFM tables, rich local/remote media (images, videos, audio), and document links. */
import { Fragment, createElement, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { inlines, markdownBlocks, type Inline } from './markdown.ts'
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

export function Inlines({
  parts,
  basePath,
  sourceNode,
  onZoom,
}: {
  parts: Inline[]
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
            {part.text}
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
              {part.text}
            </a>
          )
        }
        if (READABLE_DOC_EXT.test(cleaned)) {
          return (
            <button
              key={index}
              type="button"
              className="dt-textlink"
              data-ctx-file-path={cleaned}
              title={`点击在网页阅读器中打开 ${cleaned}`}
              onClick={e => {
                e.preventDefault()
                e.stopPropagation()
                openMarkdownViewer(cleaned, { basePath, sourceNode })
              }}
            >
              {part.text}
            </button>
          )
        }
        const href = buildAssetUrl(target, basePath, sourceNode)
        return (
          <a key={index} className="dt-inline-link" href={href} title={cleaned} data-ctx-file-path={cleaned} {...external}>
            {part.text}
          </a>
        )
      }
      return <a key={index} className="dt-inline-link" href={target} title={target} {...external}>{part.text}</a>
    }
    return <Fragment key={index}>{renderTextWithMdLinks(part.text, basePath, sourceNode)}</Fragment>
  })}</>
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
  return (
    <div className="dt-md">
      {images?.map(src => <MediaFigure key={src} src={src} alt="" basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} />)}
      {markdownBlocks(text).map((block, index) => {
        if (block.kind === 'code') {
          if (/^html?$/i.test(block.language ?? '')) return <HtmlSnippet key={index} source={block.text} />
          return (
            <pre key={index} className="dt-md-pre">
              {block.language && <div className="dt-md-code-lang">{block.language}</div>}
              <code>{block.text}</code>
            </pre>
          )
        }
        if (block.kind === 'heading') {
          const level = Math.min(6, Math.max(1, block.level))
          return createElement(
            `h${Math.min(6, Math.max(2, level))}`,
            { key: index, id: headingAnchorId(idPrefix, index), className: 'dt-md-heading', 'data-level': level },
            <Inlines parts={inlines(block.text)} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} />,
          )
        }
        if (block.kind === 'blockquote') {
          return (
            <blockquote key={index} className="dt-md-blockquote">
              {block.lines.map((line, lIdx) => (
                <p key={lIdx}><Inlines parts={inlines(line)} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} /></p>
              ))}
            </blockquote>
          )
        }
        if (block.kind === 'hr') {
          return <hr key={index} className="dt-md-hr" />
        }
        if (block.kind === 'table') {
          return (
            <div key={index} className="dt-md-table-wrap">
              <table className="dt-table dt-md-table">
                <thead>
                  <tr>
                    {block.headers.map((h, hIdx) => (
                      <th key={hIdx}><Inlines parts={inlines(h)} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} /></th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx}><Inlines parts={inlines(cell)} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} /></td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        if (block.kind !== 'list') {
          const parts = inlines(block.text)
          const hasMedia = parts.some(
            p =>
              p.kind === 'image' ||
              (p.kind === 'link' && (VIDEO_EXT.test(cleanTargetPath(p.url)) || AUDIO_EXT.test(cleanTargetPath(p.url)) || (isLocalPath(p.url) && IMAGE_EXT.test(cleanTargetPath(p.url))))),
          )
          if (hasMedia) {
            return <div key={index} className="dt-md-p"><Inlines parts={parts} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} /></div>
          }
          return <p key={index}><Inlines parts={parts} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} /></p>
        }
        const items = block.items.map((item, at) => (
          <li key={at}><Inlines parts={inlines(item)} basePath={basePath} sourceNode={sourceNode} onZoom={onZoom} /></li>
        ))
        return block.ordered ? <ol key={index} start={block.start}>{items}</ol> : <ul key={index}>{items}</ul>
      })}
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
