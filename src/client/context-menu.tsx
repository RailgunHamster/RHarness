import { useBackAction } from './app-back.ts'
/** Full-page desktop-style custom context menu for RHarness, unifying session ID, deep-link, file path, message, and clipboard actions. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { openMarkdownViewer } from './markdown-view.tsx'
import type { Lang } from './node-api.ts'

export interface ContextMenuItem {
  id: string
  label: string
  hint?: string
  separatorBefore?: boolean
  disabled?: boolean
  danger?: boolean
  action: () => void | Promise<void>
}

interface MenuState {
  x: number
  y: number
  items: ContextMenuItem[]
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

function closestAttr(el: HTMLElement | null, attr: string): string | undefined {
  const hit = el?.closest<HTMLElement>(`[${attr}]`)
  const val = hit?.getAttribute(attr)?.trim()
  return val || undefined
}

export function GlobalContextMenu({
  lang,
  onOpenDocuments,
}: {
  lang: Lang
  onOpenDocuments?: () => void
}) {
  const zh = lang === 'zh'
  const [menu, setMenu] = useState<MenuState | null>(null)
  useBackAction(!!menu, 200, () => setMenu(null))
  const [toast, setToast] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const notify = (msg: string) => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 2200)
  }

  const copyWithToast = async (label: string, value: string) => {
    const ok = await copyText(value)
    if (ok) notify(zh ? `已复制${label}` : `Copied ${label}`)
    else notify(zh ? '复制失败，请检查剪贴板权限' : 'Copy failed')
  }

  useEffect(() => {
    // Some Android WebViews still dispatch contextmenu as a MouseEvent after a touch.
    let lastTouch = -Infinity
    const touch = () => { lastTouch = performance.now() }
    const onContextMenu = (event: MouseEvent) => {
      // Allow Shift + Right-Click to open native browser menu (e.g. Inspect Element)
      if (event.shiftKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      const pointer = (event as PointerEvent).pointerType
      const finger = pointer === 'touch' || (!pointer &&
        (performance.now() - lastTouch < 2500 || window.matchMedia?.('(pointer: coarse)').matches))
      if (finger && target?.closest('input, textarea, [contenteditable=true]')) return
      if (finger && (window.getSelection()?.isCollapsed === false ||
        (!target?.closest('button, img, video, audio, [role=button]') && target?.textContent?.trim()))) return
      event.preventDefault()

      const items: ContextMenuItem[] = []
      const push = (item: ContextMenuItem) => items.push(item)

      // 1. Native / Federation Session context
      const nativeId = closestAttr(target, 'data-ctx-native-id')
      const sessionRef = closestAttr(target, 'data-ctx-session-ref')
      const sessionTitle = closestAttr(target, 'data-ctx-session-title')
      const deepLink = closestAttr(target, 'data-ctx-deep-link')
      const rharnessLink = closestAttr(target, 'data-ctx-rharness-link')
      const runtimeLabel = closestAttr(target, 'data-ctx-runtime')
      const emptyAttr = closestAttr(target, 'data-ctx-empty')
      const canDeleteEmpty = emptyAttr !== 'false'
      const cwd = closestAttr(target, 'data-ctx-cwd')
      const spaceId = closestAttr(target, 'data-ctx-space-id')
      const convId = closestAttr(target, 'data-ctx-conversation-id')
      const messageText = closestAttr(target, 'data-ctx-message-text')
      const filePath = closestAttr(target, 'data-ctx-file-path')

      if (nativeId) {
        push({
          id: 'copy-native-id',
          label: zh ? `复制对话 ID${runtimeLabel ? ` (${runtimeLabel})` : ''}` : `Copy session ID${runtimeLabel ? ` (${runtimeLabel})` : ''}`,
          hint: nativeId.length > 22 ? `${nativeId.slice(0, 12)}…` : nativeId,
          action: () => copyWithToast(zh ? '对话 ID' : 'session ID', nativeId),
        })
      }
      if (deepLink) {
        push({
          id: 'copy-deep-link',
          label: zh ? '复制官方深度链接' : 'Copy native deep link',
          hint: deepLink.startsWith('codex://') ? 'codex://' : deepLink.startsWith('http') ? 'URL' : 'Link',
          action: () => copyWithToast(zh ? '官方深度链接' : 'deep link', deepLink),
        })
      }
      if (rharnessLink) {
        push({
          id: 'copy-rharness-link',
          label: zh ? '复制 RHarness 直达链接' : 'Copy RHarness link',
          action: () => copyWithToast(zh ? 'RHarness 直达链接' : 'RHarness link', rharnessLink),
        })
      }
      if (sessionRef) {
        push({
          id: 'group-session',
          label: zh ? '加入或创建协作空间…' : 'Add to or create a space…',
          action: () => { window.dispatchEvent(new CustomEvent('rharness:group-session', { detail: { sessionRef } })) },
        })
        push({
          id: 'rename-session',
          label: zh ? '重命名对话' : 'Rename conversation',
          action: () => {
            window.dispatchEvent(new CustomEvent('rharness:rename-session', {
              detail: { sessionRef, title: sessionTitle ?? '' },
            }))
          },
        })
        if (canDeleteEmpty) {
          push({
            id: 'delete-empty-session',
            label: zh ? '删除空对话' : 'Delete empty session',
            ...(emptyAttr === 'true' ? { hint: zh ? '空草稿' : 'Empty' } : {}),
            danger: true,
            action: () => {
              window.dispatchEvent(new CustomEvent('rharness:delete-empty-session', {
                detail: { sessionRef, title: sessionTitle ?? '' },
              }))
            },
          })
        }
      }
      if (sessionRef && sessionRef !== nativeId) {
        push({
          id: 'copy-session-ref',
          label: zh ? '复制跨设备统一会话引用' : 'Copy unified session ref',
          action: () => copyWithToast(zh ? '统一会话引用' : 'session ref', sessionRef),
        })
      }
      if (cwd) {
        push({
          id: 'copy-cwd',
          label: zh ? '复制工作目录' : 'Copy working directory',
          action: () => copyWithToast(zh ? '工作目录' : 'working directory', cwd),
        })
      }
      if (deepLink && /^(?:https?:\/\/|codex:\/\/)/i.test(deepLink)) {
        push({
          id: 'open-native',
          label: zh ? `在${runtimeLabel || '官方端'}打开 ↗` : `Open in ${runtimeLabel || 'native client'} ↗`,
          action: () => { window.open(deepLink, '_blank', 'noopener,noreferrer') },
        })
      }
      if (spaceId) {
        push({
          id: 'copy-space-id',
          label: zh ? '复制协作空间 ID' : 'Copy space ID',
          hint: spaceId,
          separatorBefore: items.length > 0,
          action: () => copyWithToast(zh ? '协作空间 ID' : 'space ID', spaceId),
        })
      }
      if (convId && !nativeId) {
        push({
          id: 'copy-conv-id',
          label: zh ? '复制当前对话 ID' : 'Copy conversation ID',
          hint: convId.length > 22 ? `${convId.slice(0, 12)}…` : convId,
          action: () => copyWithToast(zh ? '对话 ID' : 'conversation ID', convId),
        })
      }

      // 2. File / Media / Link context
      const anchor = target?.closest<HTMLAnchorElement>('a[href]')
      const img = target?.closest<HTMLImageElement>('img[src]')
      const video = target?.closest<HTMLVideoElement>('video[src]')
      if (filePath) {
        push({
          id: 'copy-file-path',
          label: zh ? '复制文件路径' : 'Copy file path',
          separatorBefore: items.length > 0,
          action: () => copyWithToast(zh ? '文件路径' : 'file path', filePath),
        })
        if (/\.(?:md|markdown|txt|json|ya?ml|toml|csv|log|tsx?|jsx?|py|rs|cs|go|cpp|h|css|html?)$/i.test(filePath)) {
          push({
            id: 'open-md-reader',
            label: zh ? '在文档阅读器中打开' : 'Open in document reader',
            action: () => openMarkdownViewer(filePath),
          })
        }
      }
      if (img?.src) {
        push({
          id: 'open-img',
          label: zh ? '新标签页查看原图 ↗' : 'Open image in new tab ↗',
          separatorBefore: !filePath && items.length > 0,
          action: () => { window.open(img.src, '_blank', 'noopener,noreferrer') },
        })
        push({
          id: 'copy-img-url',
          label: zh ? '复制图片地址' : 'Copy image URL',
          action: () => copyWithToast(zh ? '图片地址' : 'image URL', img.src),
        })
      }
      if (video?.src) {
        push({
          id: 'open-video',
          label: zh ? '新标签页打开视频 ↗' : 'Open video in new tab ↗',
          separatorBefore: !filePath && items.length > 0,
          action: () => { window.open(video.src, '_blank', 'noopener,noreferrer') },
        })
      }
      if (anchor?.href) {
        push({
          id: 'copy-link',
          label: zh ? '复制链接地址' : 'Copy link URL',
          separatorBefore: items.length > 0 && !filePath && !img && !video,
          action: () => copyWithToast(zh ? '链接地址' : 'link URL', anchor.href),
        })
        push({
          id: 'open-link',
          label: zh ? '在新标签页打开链接 ↗' : 'Open link in new tab ↗',
          action: () => { window.open(anchor.href, '_blank', 'noopener,noreferrer') },
        })
      }

      // 3. Selection / Message / Editable input actions
      const selection = window.getSelection()?.toString() ?? ''
      const editable = target?.closest<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
      const hasEdit = Boolean(editable && !editable.readOnly && !editable.disabled)
      if (selection.trim()) {
        push({
          id: 'copy-selection',
          label: zh ? '复制选中文本' : 'Copy selected text',
          separatorBefore: items.length > 0,
          action: () => copyWithToast(zh ? '选中文本' : 'selection', selection),
        })
      } else if (messageText) {
        push({
          id: 'copy-message',
          label: zh ? '复制此条消息全文' : 'Copy full message',
          separatorBefore: items.length > 0,
          action: () => copyWithToast(zh ? '消息全文' : 'message', messageText),
        })
      }
      if (hasEdit && editable) {
        push({
          id: 'paste-input',
          label: zh ? '粘贴' : 'Paste',
          separatorBefore: items.length > 0 && !selection.trim(),
          action: async () => {
            try {
              const clip = await navigator.clipboard.readText()
              if (!clip) return
              const start = editable.selectionStart ?? editable.value.length
              const end = editable.selectionEnd ?? editable.value.length
              const next = editable.value.slice(0, start) + clip + editable.value.slice(end)
              const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editable), 'value')?.set
              setter?.call(editable, next)
              editable.dispatchEvent(new Event('input', { bubbles: true }))
              editable.focus()
              editable.setSelectionRange(start + clip.length, start + clip.length)
            } catch {
              notify(zh ? '浏览器拒绝读取剪贴板，请使用 Ctrl+V' : 'Use Ctrl+V to paste')
            }
          },
        })
        push({
          id: 'select-all-input',
          label: zh ? '全选输入内容' : 'Select all',
          action: () => { editable.focus(); editable.select() },
        })
      }

      // 4. Global page utilities
      push({
        id: 'copy-page-url',
        label: zh ? '复制当前页面链接' : 'Copy page URL',
        separatorBefore: items.length > 0,
        action: () => copyWithToast(zh ? '当前页面链接' : 'page URL', window.location.href),
      })
      if (onOpenDocuments) {
        push({
          id: 'open-docs',
          label: zh ? '打开文档阅读器' : 'Open document reader',
          action: onOpenDocuments,
        })
      }
      push({
        id: 'reload-page',
        label: zh ? '刷新工作台' : 'Reload workspace',
        hint: 'F5',
        action: () => window.location.reload(),
      })

      setMenu({ x: event.clientX, y: event.clientY, items })
    }

    const close = () => setMenu(null)
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null) }
    window.addEventListener('touchstart', touch, {passive:true, capture:true})
    window.addEventListener('contextmenu', onContextMenu)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('touchstart', touch, true)
      window.removeEventListener('contextmenu', onContextMenu)
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [zh, onOpenDocuments])

  // Clamp menu within viewport
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return
    const rect = menuRef.current.getBoundingClientRect()
    const pad = 8
    const clampedX = Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad))
    const clampedY = Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad))
    if (clampedX !== menu.x || clampedY !== menu.y) {
      menuRef.current.style.left = `${clampedX}px`
      menuRef.current.style.top = `${clampedY}px`
    }
  }, [menu])

  if (typeof document === 'undefined') return null
  return createPortal(
    <>
      {menu && (
        <div
          ref={menuRef}
          className="dt-ctx-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={e => e.stopPropagation()}
          onContextMenu={e => e.preventDefault()}
        >
          {menu.items.map(item => (
            <div key={item.id}>
              {item.separatorBefore && <div className="dt-ctx-sep" role="separator" />}
              <button
                type="button"
                role="menuitem"
                className="dt-ctx-item"
                data-danger={item.danger ? 'true' : undefined}
                disabled={item.disabled}
                onClick={() => {
                  setMenu(null)
                  void item.action()
                }}
              >
                <span>{item.label}</span>
                {item.hint && <small>{item.hint}</small>}
              </button>
            </div>
          ))}
          <div className="dt-ctx-foot">{zh ? 'Shift + 右键打开浏览器菜单' : 'Shift + Right-click for browser menu'}</div>
        </div>
      )}
      {toast && (
        <div className="dt-ctx-toast" role="status" aria-live="polite">
          ✓ {toast}
        </div>
      )}
    </>,
    document.body,
  )
}
