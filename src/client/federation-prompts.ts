import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { HistoryPage, HistoryPrompt } from '../app/federation-history.ts'
import type { NativeView } from '../app/federation-types.ts'
import { standaloneFetch } from './node-api.ts'

type Directory = { rows: HistoryPrompt[]; through: number; incomplete?: boolean }
type Entry = { data?: Directory; error?: string; loading?: AbortController }
const empty: Entry = {}

function recentPrompts(view?: NativeView): HistoryPrompt[] {
  return (view?.messages ?? []).filter(m => m.role === 'user')
    .map(({seq, at, text, requestId}) => ({seq, at, text: text.slice(0, 240), requestId}))
}

/** In-memory prompt directories and pending requests shared across menus and workspace tabs. */
export class PromptCache {
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  get(key: string) { return this.entries.get(key) ?? empty }
  clear() {
    for (const entry of this.entries.values()) entry.loading?.abort()
    this.entries.clear()
    this.notify()
  }
  private notify() { for (const fn of this.listeners) fn() }

  private put(key: string, entry: Entry) {
    this.entries.delete(key)
    this.entries.set(key, entry)
    let count = 0
    for (const item of this.entries.values()) count += item.data?.rows.length ?? 0
    while (this.entries.size > 1 && (this.entries.size > 12 || count > 20000)) {
      const oldest = this.entries.keys().next().value!
      const item = this.entries.get(oldest)!
      count -= item.data?.rows.length ?? 0
      item.loading?.abort()
      this.entries.delete(oldest)
    }
    this.notify()
  }

  remember(key: string, data: Directory) {
    if (!this.get(key).loading) this.put(key, {data})
  }

  async read(key: string, id: string, through: number, after?: number) {
    const previous = this.get(key)
    if (previous.loading) return
    const loading = new AbortController()
    this.put(key, {data: previous.data, loading})
    try {
      const result = await standaloneFetch<{id:string; history: HistoryPage}>('federation/history', 'POST',
        {id, page: {mode:'prompts', after}}, AbortSignal.any([loading.signal, AbortSignal.timeout(35000)]))
      if (this.get(key).loading !== loading) return
      const page = result.history
      if (result.id !== id || !Array.isArray(page?.prompts)) throw Error('Invalid prompt index')
      // Older peers ignore "after" and send a complete directory. Only merge an acknowledged delta.
      const rows = after !== undefined && page.promptsAfter === after && previous.data
        ? previous.data.rows.concat(page.prompts) : page.prompts
      // The archive can be newer than the visible snapshot. Keep the snapshot watermark
      // separate so a prompt received during this request is not mistaken for a rewind.
      this.put(key, {data:{rows, through, incomplete:page.incomplete}})
    } catch (err) {
      if (this.get(key).loading === loading) this.put(key, {data:previous.data, error:String(err)})
    }
  }
}

export function usePromptDirectory(cache: PromptCache, view: NativeView | undefined, open: boolean, stale: boolean, zh: boolean) {
  const key = view ? JSON.stringify([view.deviceId, view.runtime, view.id]) : ''
  const entry = useSyncExternalStore(cache.subscribe, () => cache.get(key))
  const saved = entry.data
  const tail = view?.messages ?? []
  const first = tail[0]?.seq
  const end = tail.at(-1)?.seq ?? view?.cursor ?? 0
  const partial = !!(view?.history && view.hasMore)
  const recent = useMemo(() => recentPrompts(view), [view])
  const regressed = !!saved && end < saved.through
  const covered = Math.max(saved?.through ?? 0, saved?.rows.at(-1)?.seq ?? 0)
  const gap = !!saved && first !== undefined && first > covered
  const needsRead = partial && (!saved || (!stale && (gap || regressed)))
  const after = gap && !saved?.incomplete ? covered : undefined
  let rows = recent
  if (saved && (stale || (partial && !regressed))) {
    rows = saved.rows
    if (!stale && !regressed && first !== undefined && end >= covered) {
      // A live page usually overlaps our high-water mark. Reconcile the overlap locally,
      // including edits, instead of invalidating every prompt after each assistant reply.
      let keep = rows.length
      while (keep && rows[keep-1]!.seq >= first) keep--
      if (keep + recent.length !== rows.length || recent.some((m,i) =>
        m.seq !== rows[keep+i]?.seq || m.text !== rows[keep+i]?.text || m.requestId !== rows[keep+i]?.requestId)) {
        rows = rows.slice(0,keep).concat(recent)
      }
    }
  }
  const id = view?.id
  const read = () => {
    if (id && needsRead) void cache.read(key, id, end, after)
  }
  useEffect(() => {
    if (!key || stale || needsRead || entry.loading || (!saved && !open)) return
    if (!saved || end !== saved.through || (rows !== saved.rows && partial)) {
      cache.remember(key, {rows, through:end, incomplete:partial && saved?.incomplete})
    }
  }, [key, end, rows, saved, partial, stale, entry.loading, needsRead, cache, open])
  useEffect(() => {
    if (open) read()
  }, [open, key, needsRead, after])
  return {
    userTurns: rows, partial: needsRead, read,
    failed: needsRead && !!entry.error,
    warning: needsRead && entry.error ? (zh ? '读取失败，点击重试' : 'Could not load. Retry')
      : saved?.incomplete ? (zh ? '原生记录不完整' : 'Partial history') : '',
  }
}
