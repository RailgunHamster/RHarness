import { expect, it, vi } from 'vitest'
import { discoveryIntervalMs, recentDiscoveryHistory, scanProactiveDiscovery, type DiscoveryServices } from '../src/app/proactive-discovery.ts'
import type { WebSearchHit } from '../src/app/research-and-ux-plugins.ts'

const t = Date.parse('2026-12-02T03:00:00Z')
const signal = new AbortController().signal
const initial = { nextAt: 0, candidates: [] }
const catalog: WebSearchHit[] = [
  { title: 'NoteForge launches official agent search plugin', snippet: 'Find untagged details in a private local notebook.',
    url: 'https://noteforge.example/news/plugin', source: 'mock', publishedAt: '2026-12-01' },
  { title: 'ModelForge launches official agent integration', snippet: 'The integration uses existing Studio credits.',
    url: 'https://modelforge.example/blog/studio', source: 'mock', publishedAt: '2026-12-01' },
  { title: 'Generic news without a date', snippet: 'Latest game and project updates.', url: 'https://elsewhere.example/news', source: 'mock' },
]

function harness() {
  const model = vi.fn<DiscoveryServices['model']>(async (stage, data) => {
    if (stage === 'interests') {
      const { history } = data as { history: string[] }
      if (history.at(-1)?.includes('removed') || !history.some(m => m.includes('Forge'))) return '{"topics":[]}'
      const entity = history.some(m => m.includes('NoteForge')) ? 'NoteForge' : 'ModelForge'
      return JSON.stringify({ topics: [{ query: entity + ' official integration news', why: 'Active project' }] })
    }
    const { topics, articles } = data as { topics: Array<{ query: string }>; articles: WebSearchHit[] }
    const name = topics[0]?.query.split(' ')[0] ?? ''
    const index = articles.findIndex(a => a.title.includes(name))
    if (index < 0) return '{"picks":[]}'
    return JSON.stringify({ picks: [{ index, event: name.toLowerCase() + '-official-plugin', evidence: articles[index]?.snippet,
      reason: 'This is useful for the active project.', nextStep: 'Try with a sample asset.' }] })
  })
  const search = vi.fn<DiscoveryServices['search']>(async () => catalog)
  return { model, search }
}

it('uses different topics and picks for different chats against the same catalog', async () => {
  const services = harness()
  const a = await scanProactiveDiscovery(initial, t, signal, ['I use NoteForge and need an agent to find untagged details'], services)
  const b = await scanProactiveDiscovery(initial, t, signal, ['Can the agent use my ModelForge Studio subscription?'], services)
  expect(a.candidates.map(x => x.title)).toEqual([catalog[0]?.title])
  expect(b.candidates.map(x => x.title)).toEqual([catalog[1]?.title])
  expect(services.search.mock.calls.map(([query]) => query)).toEqual(['NoteForge official integration news', 'ModelForge official integration news'])
  expect((services.model.mock.calls[1]?.[1] as { articles: WebSearchHit[] }).articles).toHaveLength(2)
})

it('stays quiet without applicable history, including later removal', async () => {
  const services = harness()
  for (const history of [[], ['A passing unrelated remark.'], ['Using NoteForge', 'I removed NoteForge']]) {
    expect((await scanProactiveDiscovery(initial, t, signal, history, services)).candidates).toEqual([])
  }
  expect(services.search).not.toHaveBeenCalled()
})

it('deduplicates the event after restart and alternate/tracking URLs', async () => {
  const services = harness()
  const history = ['Active project: NoteForge search']
  const first = await scanProactiveDiscovery(initial, t, signal, history, services)
  const saved = JSON.parse(JSON.stringify(first))
  expect(await scanProactiveDiscovery(saved, t + 10, signal, history, services)).toBe(saved)
  services.search.mockResolvedValue([{ ...catalog[0]!, url: 'https://news.example/news/new?utm_medium=social' }])
  const repeated = await scanProactiveDiscovery(saved, t + discoveryIntervalMs, signal, history, services)
  expect(repeated.candidates).toEqual(first.candidates)
})

it('distinguishes a failed provider from an empty result', async () => {
  const services = harness()
  services.search.mockRejectedValueOnce(new Error('temporarily down')).mockResolvedValueOnce([])
  const failed = await scanProactiveDiscovery(initial, t, signal, ['Interested in NoteForge'], services)
  expect(failed.error).toMatch(/unavailable/)
  expect(failed.nextAt).toBeLessThan(t + discoveryIntervalMs)
  const empty = await scanProactiveDiscovery(failed, failed.nextAt, signal, ['Interested in NoteForge'], services)
  expect(empty.error).toBeUndefined()
})

it('filters sensitive lines, bot messages, and history before reset', () => {
  const at = new Date(t).toISOString()
  expect(recentDiscoveryHistory([
    { id: 'old', at: '2026-10-01T00:00:00Z', sender: 'operator', text: 'old' },
    { id: 'reset', at: '2026-11-25T00:00:00Z', sender: 'operator', text: 'prior reset' },
    { id: 'user', at, sender: 'operator', text: 'I use NoteForge\nAPI token is abcdef\nmail example@example.com' },
    { id: 'bot', at, sender: 'claw-assistant', text: 'not operator' },
  ], t, '2026-11-29T00:00:00Z')).toEqual(['I use NoteForge'])
})

it('rejects private search terms and unsupported model claims', async () => {
  const services = harness()
  services.model.mockResolvedValueOnce(JSON.stringify({ topics: [{ query: 'my-secret@example.com news', why: 'interest' }] }))
  expect((await scanProactiveDiscovery(initial, t, signal, ['NoteForge'], services)).candidates).toEqual([])
  expect(services.search).not.toHaveBeenCalled()
  services.model.mockResolvedValueOnce(JSON.stringify({ topics: [{ query: 'NoteForge news', why: 'interest' }] }))
    .mockResolvedValueOnce(JSON.stringify({ picks: [{ index: 0, event: 'note-news', evidence: 'Made-up certification claim',
      reason: 'A reason', nextStep: 'A step' }] }))
  expect((await scanProactiveDiscovery(initial, t, signal, ['NoteForge'], services)).candidates).toEqual([])
})
