import { useBackAction } from './app-back.ts'
/** Custom themed dropdown menu replacing native `<select>` elements so clicks always toggle cleanly across browsers/modals. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { Icon } from './controls.tsx'

export type SelectMenuOption = { value: string; label: string; title?: string }

export function SelectMenu({
  value,
  options,
  onChange,
  ariaLabel,
  className,
  direction = 'down',
  triggerLabel,
  minMenuWidth = 120,
  columns = 1,
  title,
  disabled,
}: {
  value: string
  options: SelectMenuOption[]
  onChange: (next: string) => void
  ariaLabel: string
  className?: string
  direction?: 'down' | 'up'
  triggerLabel?: string
  minMenuWidth?: number
  columns?: 1 | 2
  title?: string
  disabled?: boolean
}) {
  const listId = useId()
  const [open, setOpen] = useState(false)
  useBackAction(open, 160, () => setOpen(false))
  const [activeIdx, setActiveIdx] = useState(0)
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined)
  const [effectiveDir, setEffectiveDir] = useState<'down' | 'up'>(direction)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const selected = options.find(o => o.value === value) ?? options[0]

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(undefined)
      setEffectiveDir(direction)
      return
    }
    const updatePosition = () => {
      const trig = triggerRef.current
      if (!trig) return
      const rect = trig.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setPopoverStyle(undefined)
        setEffectiveDir(direction)
        return
      }
      const vw = window.innerWidth
      const vh = window.innerHeight
      const spaceBelow = vh - rect.bottom - 12
      const spaceAbove = rect.top - 12
      const preferUp = direction === 'up'
        ? (spaceAbove >= 140 || spaceAbove >= spaceBelow)
        : (spaceBelow < 180 && spaceAbove > spaceBelow)
      const dir: 'down' | 'up' = preferUp ? 'up' : 'down'
      const maxH = Math.max(96, Math.min(Math.round(vh * 0.46), preferUp ? spaceAbove : spaceBelow))
      const minW = Math.min(Math.max(rect.width, minMenuWidth), vw - 16)
      const maxW = Math.min(360, vw - 16)
      const left = Math.max(8, Math.min(rect.left, vw - Math.min(minW, maxW) - 8))
      setEffectiveDir(dir)
      setPopoverStyle({
        position: 'fixed',
        left: `${Math.round(left)}px`,
        right: 'auto',
        ...(dir === 'up'
          ? { bottom: `${Math.round(vh - rect.top + 6)}px`, top: 'auto' }
          : { top: `${Math.round(rect.bottom + 5)}px`, bottom: 'auto' }),
        minWidth: `${Math.round(minW)}px`,
        maxWidth: `${Math.round(maxW)}px`,
        maxHeight: `${Math.round(maxH)}px`,
        zIndex: 2000,
      })
    }
    updatePosition()
    const onScroll = (e: Event) => {
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) return
      updatePosition()
    }
    window.addEventListener('resize', updatePosition)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [open, direction, options.length, minMenuWidth])

  useLayoutEffect(() => {
    const menu = popoverRef.current
    const item = menu?.children[activeIdx] as HTMLElement | undefined
    if (!open || !menu || !item) return
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop
    else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight
  }, [open, activeIdx, popoverStyle])

  useEffect(() => {
    if (!open) return
    const idx = options.findIndex(o => o.value === value)
    setActiveIdx(idx >= 0 ? idx : 0)
    const onDown = (e: globalThis.PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, value, options.length])

  return (
    <div className={`rf-select-wrap${className ? ` ${className}` : ''}`} ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        disabled={disabled}
        className="rf-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && options[activeIdx] ? listId + '-' + activeIdx : undefined}
        aria-expanded={open}
        data-value={value}
        title={title ?? selected?.title ?? selected?.label}
        onClick={() => { if (!disabled) setOpen(v => !v) }}
        onKeyDown={e => {
          if (disabled) return
          const step = e.key === 'ArrowDown' ? columns : e.key === 'ArrowUp' ? -columns
            : columns === 2 && e.key === 'ArrowRight' ? 1 : columns === 2 && e.key === 'ArrowLeft' ? -1 : 0
          if (step) {
            e.preventDefault()
            if (!open) setOpen(true)
            else if (options.length) setActiveIdx(i => (i + step + options.length) % options.length)
          } else if (open && (e.key === 'Home' || e.key === 'End')) {
            e.preventDefault()
            setActiveIdx(e.key === 'Home' ? 0 : Math.max(0, options.length - 1))
          } else if (e.key === 'Enter' && open) {
            e.preventDefault()
            const opt = options[activeIdx]
            if (opt) { onChange(opt.value); setOpen(false) }
          } else if (e.key === 'Escape' && open) {
            e.preventDefault()
            setOpen(false)
          }
        }}
      >
        <span>{triggerLabel ?? selected?.label ?? ''}</span>
        <Icon name="chevron-down" size={12} />
      </button>
      {open && (
        <div
          ref={popoverRef}
          id={listId}
          data-columns={columns}
          className="rf-select-popover"
          data-dir={effectiveDir}
          style={popoverStyle}
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((opt, idx) => (
            <button
              key={`${idx}:${opt.value}`}
              type="button"
              role="option"
              id={listId + '-' + idx}
              aria-selected={opt.value === value}
              data-active={idx === activeIdx ? 'true' : undefined}
              className="rf-select-option"
              title={opt.title ?? opt.label}
              onMouseEnter={() => setActiveIdx(idx)}
              onClick={() => { onChange(opt.value); setOpen(false) }}
            >
              <span>{opt.label}</span>
              {opt.value === value && <span aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
