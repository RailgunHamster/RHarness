import { useBackAction } from './app-back.ts'
/** Custom themed dropdown menu replacing native `<select>` elements so clicks always toggle cleanly across browsers/modals. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { Icon } from './controls.tsx'

export type SelectMenuOption = { value: string; label: string; title?: string }

export function SelectMenu({
  value,
  options,
  onChange,
  ariaLabel,
  className,
  direction = 'down',
  title,
  disabled,
}: {
  value: string
  options: SelectMenuOption[]
  onChange: (next: string) => void
  ariaLabel: string
  className?: string
  direction?: 'down' | 'up'
  title?: string
  disabled?: boolean
}) {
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
      const minW = Math.min(Math.max(rect.width, 120), vw - 16)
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
  }, [open, direction, options.length])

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
        aria-expanded={open}
        data-value={value}
        title={title ?? selected?.title ?? selected?.label}
        onClick={() => { if (!disabled) setOpen(v => !v) }}
        onKeyDown={e => {
          if (disabled) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (!open) setOpen(true)
            else setActiveIdx(i => (i + 1) % Math.max(1, options.length))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) setOpen(true)
            else setActiveIdx(i => (i - 1 + Math.max(1, options.length)) % Math.max(1, options.length))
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
        <span>{selected?.label ?? ''}</span>
        <Icon name="chevron-down" size={12} />
      </button>
      {open && (
        <div
          ref={popoverRef}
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
