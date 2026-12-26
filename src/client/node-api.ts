export type Lang = 'zh' | 'en'
export async function standaloneFetch<R>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<R> {
  const res = await fetch(`/orchestrator/standalone/${path}`, {
    method, signal, cache: 'no-store',
    headers: { 'x-orchestrator-request': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const data = await res.json() as R & { error?: string }
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`)
  return data
}
export function formatSmartTimestamp(at: string | undefined, lang: Lang = 'zh', now = new Date()): string {
  if (!at) return ''
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return at
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const timePart = `${hh}:${mm}:${ss}`
  const isSameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (isSameDay) {
    return timePart
  }
  const y = d.getFullYear()
  const m = d.getMonth() + 1
  const day = d.getDate()
  if (lang === 'zh') {
    return `${y}年${m}月${day}日 ${timePart}`
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')} ${timePart}`
}
