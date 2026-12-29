import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AssistantStoredMessage } from './claw-assistant.ts'
import type { WebSearchHit } from './research-and-ux-plugins.ts'

export const discoveryIntervalMs = 6 * 60 * 60_000
export const discoveryRetryMs = 30 * 60_000
const day = 24 * 60 * 60_000
const maxAge = 7 * day
const sensitive = /password|passwd|passphrase|secret|(?:api|access|auth)[ _-]?(?:key|token)|(?:sk|ghp|gho|xoxb)-?[A-Za-z0-9_-]{12,}|\b(?:\d[ -]?){8,}\d\b|密码|令牌|密钥|口令|证件|身份证/i

export interface DiscoveryCandidate {
  strength?: 'clear' | 'possible' | 'unconfirmed'
  share?: boolean
  id: string
  title: string
  reason: string
  nextStep: string
  firstSeenAt: string
  publishedAt: string
  sources: string[]
}

export interface DiscoveryState {
  day?: string
  delivered?: number
  checkedAt?: string
  nextAt: number
  error?: string
  unavailableSources?: number
  sourceCoverageLimited?: boolean
  coverage?: Array<{ provider: string; files: number; messages: number; unavailable: number; limited: boolean }>
  seen?: Array<{ event: string; url: string; title: string }>
  candidates: DiscoveryCandidate[]
}

export interface DiscoveryServices {
  model: (stage: 'interests' | 'rank', input: unknown, signal: AbortSignal) => Promise<string>
  search: (query: string, signal: AbortSignal) => Promise<WebSearchHit[]>
  headlines?: WebSearchHit[]
}

const topicsSchema = z.object({ topics: z.array(z.object({
  query: z.string().trim().min(3).max(90), why: z.string().trim().min(1).max(160),
})).max(3) })
const rankingSchema = z.object({ picks: z.array(z.object({
  index: z.number().int().nonnegative(),
  event: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(95),
  evidence: z.string().trim().min(12).max(180),
  reason: z.string().trim().min(1).max(200),
  nextStep: z.string().trim().min(1).max(180),
})).max(2) })
const text = (value: string) => value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
const privateText = (value: string) => sensitive.test(value) || /[@\\]|(?:https?:|file:|codex:)|\b[a-z]:[\\/]/i.test(value)
const normalizeTitle = (value: string) => text(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const json = (value: string) => {
  if (value.length > 12_000) throw new Error('Oversized discovery model result')
  return JSON.parse(value.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
}

export function recentDiscoveryHistory(messages: AssistantStoredMessage[], now: number, since?: string): string[] {
  const start = Math.max(now - 30 * day, Date.parse(since ?? '') || 0)
  const unique = new Map<string, AssistantStoredMessage>()
  for (const message of messages) {
    const at = Date.parse(message.at)
    if (message.sender === 'operator' && !message.bot && at >= start && at <= now)
      unique.set(JSON.stringify([at, message.text]), message)
  }
  return [...unique.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-20).map(message => message.text.slice(0, 1500).split(/\r?\n/)
    .filter(line => !privateText(line)).map(text).join(' ').slice(0, 500)).filter(Boolean)
}

export function discoverySummaryContext(notes: AssistantStoredMessage[], now: number): string[] {
  const unique = new Set<string>()
  for (const note of notes.filter(item => Date.parse(item.at) <= now).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
    const cleaned = note.text.split(/\r?\n/).filter(line => !privateText(line)).map(text).join(' ').trim().slice(0, 650)
    if (cleaned) unique.add(cleaned)
    if (unique.size >= 8) break
  }
  return [...unique]
}

function article(hit: WebSearchHit, now: number) {
  try {
    const url = new URL(hit.url)
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !url.hostname.includes('.') || url.hostname.endsWith('.local') ||
        /^[\d.]+$/.test(url.hostname)) return
    url.hash = ''
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^(?:utm_.+|fbclid|gclid|ref)$/i.test(key)) url.searchParams.delete(key)
    }
    url.searchParams.sort()
    const title = text(hit.title).slice(0, 240)
    const snippet = text(hit.snippet).slice(0, 450)
    const date = Date.parse(hit.publishedAt || ((title + ' ' + snippet).match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0] ?? ''))
    if (!title || !Number.isFinite(date) || date > now + day || now - date > maxAge || url.href.length > 1500) return
    return { url: url.href, title, snippet, publishedAt: new Date(date).toISOString() }
  } catch { return }
}

export async function scanProactiveDiscovery(
  state: DiscoveryState, now: number, signal: AbortSignal, history: string[], services: DiscoveryServices, summaries: string[] = [],
): Promise<DiscoveryState> {
  if (now < state.nextAt || signal.aborted) return state
  const checkedAt = new Date(now).toISOString()
  const baseline = { checkedAt, nextAt: now + discoveryIntervalMs, candidates: state.candidates, seen: state.seen ?? [] }
  if (!history.length && !summaries.length) return baseline
  try {
    const topics = topicsSchema.parse(json(await services.model('interests', { history, ...(summaries.length ? { summaries } : {}) }, signal))).topics
      .filter(topic => /^[\p{L}\p{N} .+&()#-]+$/u.test(topic.query) && !privateText(topic.query) &&
        !/\b(?:CVE-\d{4}|exploit|weapon|bioweapon)\b|漏洞利用|武器化/i.test(topic.query) && !privateText(topic.why))
    if (!topics.length || signal.aborted) return signal.aborted ? state : baseline
    const queries = [...new Set(topics.map(t => t.query))]
    const results = await Promise.allSettled(queries.map(q => services.search(q, signal)))
    if (signal.aborted) return state
    const failures = results.some(result => result.status === 'rejected')
    const hits = results.flatMap(result => result.status === 'fulfilled' ? result.value.slice(0, 6) : [])
    const usable = new Map<string, NonNullable<ReturnType<typeof article>>>()
    for (const hit of [...hits, ...(services.headlines ?? []).slice(0, 20)]) {
      const item = article(hit, now)
      if (item && !usable.has(item.url) && !baseline.seen.some(seen => seen.url === item.url)) usable.set(item.url, item)
    }
    const articles = Array.from(usable.values()).slice(0, 18)
    const result = failures ? { ...baseline, nextAt: now + discoveryRetryMs, error: 'Some news searches were unavailable.' } : baseline
    if (!articles.length) return result
    // Pass only inert, bounded excerpts to a tool-free ranker. Links come from the search runtime, not the model.
    const picks = rankingSchema.parse(json(await services.model('rank', { topics, articles }, signal))).picks
    if (signal.aborted) return state
    const seen = [...baseline.seen]
    const candidates: DiscoveryCandidate[] = []
    for (const pick of picks) {
      const item = articles[pick.index]
      if (!item || !text(item.title + ' ' + item.snippet).toLowerCase().includes(text(pick.evidence).toLowerCase()) ||
          privateText(pick.reason) || privateText(pick.nextStep)) continue
      const title = normalizeTitle(item.title)
      if (seen.some(old => old.event === pick.event || old.url === item.url || old.title === title)) continue
      seen.push({ event: pick.event, url: item.url, title })
      candidates.push({
        id: 'discovery-' + createHash('sha256').update(pick.event).digest('hex').slice(0, 24),
        title: item.title, reason: text(pick.reason), nextStep: text(pick.nextStep),
        firstSeenAt: checkedAt, publishedAt: item.publishedAt, sources: [item.url],
      })
    }
    return { ...result, seen: seen.slice(-300), candidates: [...candidates, ...state.candidates].slice(0, 50) }
  } catch {
    if (signal.aborted) return state
    return { ...baseline, nextAt: now + discoveryRetryMs, error: 'Discovery could not complete; check the configured model and search provider.' }
  }
}
