import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { agyReadArgs, agyReadCompleted } from '../src/app/federation-antigravity.ts'
import { parseDshMetaFromJsonl } from '../src/app/federation-dsh.ts'
import { parseCursorTranscript } from '../src/app/federation-cursor.ts'
import { projectCodexThread } from '../src/app/federation-codex.ts'
import { issueSeeds, matchingProof } from '../src/app/federation-findings.ts'
import { FederationAudit } from '../src/app/federation-audit.ts'
import { acceptanceChange, haltNative, operationSignals, summarizeProgress } from '../src/app/federation-review.ts'
import type { AuditConfig, NativeMessage, NativeView } from '../src/app/federation-types.ts'

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

function session(id: string): NativeView {
  return { id, title: 'PRIVATE_TITLE', cwd: 'PRIVATE_CWD', running: false, pending: [], messages: [], live: 'PRIVATE_LIVE', cursor: 0 }
}
function message(view: NativeView, role: NativeMessage['role'], text: string, requestId?: string) {
  const turn = (view.messages.at(-1)?.turn ?? 0) + (role === 'user' ? 1 : 0)
  const m = { seq: view.cursor++, at: Date.now(), role, text, turn, requestId }
  view.messages.push(m)
  return m
}
function deliver(view: NativeView, text: string) {
  view.delivered = message(view, 'assistant', text).seq
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rh-audit-'))
  const main = session('main'), audit = session('audit'), other = session('other'), fourth = session('fourth')
  const config: AuditConfig = { executor: main.id, auditor: audit.id, auto: true, maxReworks: 2, prompt: '检查输出格式' }
  const sent: { id: string; text: string; requestId: string; mode?: string; sharedTurnId?: string }[] = []
  const halted: { id: string; reason?: string }[] = []
  const flags = { offline: '', loseAck: false, noEcho: false, echoId: true, onRead: (_id: string) => {} }
  const get = (id: string) => [main, audit, other, fourth].find(v => v.id === id)!
  const io = {
    async view(id: string) {
      if (flags.offline === id) throw new Error('PRIVATE_DIAGNOSTIC')
      flags.onRead(id)
      return structuredClone(get(id))
    },
    async send(id: string, text: string, requestId: string, mode?: 'steer' | 'queue', sharedTurnId?: string) {
      sent.push({ id, text, requestId, mode, sharedTurnId })
      if (!flags.noEcho) message(get(id), 'user', text, flags.echoId ? requestId : undefined)
      if (flags.loseAck) throw new Error('lost ACK')
    },
    async halt(id: string, reason?: string) {
      halted.push({ id, reason })
    },
  }
  let machine = new FederationAudit(dir, io)
  cleanups.push(() => { machine.close(); rmSync(dir, { recursive: true, force: true }) })
  const restart = () => { machine.close(); machine = new FederationAudit(dir, io) }
  const bind = (overrides: Partial<AuditConfig> = {}) => machine.bind({ ...config, ...overrides })
  const tick = () => machine.tick()
  const state = () => machine.list()[0]!
  const action = (a: Parameters<FederationAudit['action']>[1], text?: string) => machine.action(main.id, a, text)
  const verdict = (decision: string, text: string, id = sent.at(-1)!.requestId) =>
    message(audit, 'assistant', JSON.stringify({ id, decision, text }))
  async function start(overrides: Partial<AuditConfig> = {}) {
    await bind(overrides)
    message(main, 'user', '实现目标')
    deliver(main, '首次交付')
    await tick()
  }
  return { dir, main, audit, other, fourth, flags, sent, halted, bind, action, tick, restart, state, verdict, start, list: () => machine.list() }
}

it('enforces role disjointness (no cycles), allows 1:N and M:1 bindings, integer bounds, and clean unbind across restarts', async () => {
  const f = fixture()
  for (const maxReworks of [-1, 1.5, 1000, NaN]) await expect(f.bind({ maxReworks })).rejects.toThrow()
  await expect(f.bind({ maxDurationMinutes: -5 })).rejects.toThrow()
  await expect(f.bind({ maxDurationMinutes: 1441 })).rejects.toThrow()
  await expect(f.bind({ maxNoProgressRounds: 21 })).rejects.toThrow()
  await expect(f.bind({ auditor: 'main' })).rejects.toThrow()

  // M:1 (shared auditor across multiple executors) AND 1:N (multiple auditors for one executor) are allowed
  await f.bind({ executor: 'main', auditor: 'audit', focus: '逻辑正确性' })
  await f.bind({ executor: 'other', auditor: 'audit', focus: '兼容性' })
  await f.bind({ executor: 'main', auditor: 'fourth', focus: '性能与安全' })
  expect(f.list()).toHaveLength(3)

  f.restart()
  // Role inversion / cycles are still rejected
  await expect(f.bind({ executor: 'audit', auditor: 'main' })).rejects.toThrow()
  await expect(f.bind({ executor: 'audit', auditor: 'other' })).rejects.toThrow()
  await expect(f.bind({ executor: 'fourth', auditor: 'main' })).rejects.toThrow()

  // Unbind a single pair or all pairs for an executor cleanly
  await f.action('unbind')
  expect(f.list().map(b => `${b.executor}->${b.auditor}`)).toEqual(['other->audit'])
  // Remove remaining binding so 'audit' can swap roles
  await expect(f.bind({ executor: 'audit', auditor: 'main' })).rejects.toThrow()
  f.restart()
  expect(f.list()).toHaveLength(1)
})

it('keeps offline space members, preserves pending reviews across pause and drops removed managed pairs only', async () => {
  const f = fixture()
  const dir = mkdtempSync(join(tmpdir(), 'rh-roster-'))
  const views = [f.main, f.audit, f.other, f.fourth]
  const audit = new FederationAudit(dir, {
    view: async id => {
      if (id === 'audit' && f.flags.offline) throw Error('offline')
      return views.find(v => v.id === id)!
    },
    send: async (id, text, requestId) => { f.sent.push({ id, text, requestId }) },
  })
  cleanups.push(() => { audit.close(); rmSync(dir, { recursive: true, force: true }) })
  const config = { executor: 'main', auditor: 'audit', auto: true, prompt: '', maxReworks: 1 }
  f.flags.offline = 'audit'
  await audit.bind(config, 'space')
  await audit.bind({ ...config, executor: 'other', auditor: 'fourth' })
  message(f.main, 'user', '任务')
  deliver(f.main, '交付')
  await audit.tick(() => ['audit'])
  expect(f.sent).toHaveLength(0)
  f.flags.offline = ''
  await audit.tick(() => ['audit'])
  await audit.bind({ ...config, paused: true }, 'space')
  await audit.syncPause('main', 'audit', true)
  await audit.syncPause('main', 'audit', false)
  expect(audit.list()[0]?.phase).toBe('reviewing')
  await audit.tick(() => [])
  expect(audit.list().map(b => b.executor)).toEqual(['other'])
  expect(f.sent).toHaveLength(1)
})

it('waits through an outage and restart, merging both findings into one rework for the same delivery', async () => {
  const f = fixture()
  await f.bind()
  await f.bind({ auditor: 'fourth' })
  f.flags.offline = 'fourth'
  message(f.main, 'user', '计算合计')
  deliver(f.main, '27')
  await f.tick()
  f.verdict('rework', '缺少算式')
  await f.tick()
  expect(f.sent.map(s => s.id)).toEqual(['audit'])
  f.restart()
  f.flags.offline = ''
  await f.tick()
  expect(f.sent.map(s => s.id)).toEqual(['audit', 'fourth'])
  message(f.fourth, 'assistant', JSON.stringify({ id: f.sent[1]!.requestId, decision: 'rework', text: '缺少单位' }))
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.sent.map(s => s.id)).toEqual(['audit', 'fourth', 'main'])
  expect(f.sent[2]!.text).toContain('缺少算式')
  expect(f.sent[2]!.text).toContain('缺少单位')
  deliver(f.main, '24 + 3 = 27 件')
  await f.tick()
  expect(f.sent.slice(3).map(s => s.id)).toEqual(['audit', 'fourth'])
})

it('rejects a verdict if a native final changed in place even with the same sequence', async () => {
  const f = fixture()
  await f.start()
  f.verdict('approve', 'OK')
  f.main.messages.at(-1)!.text = '未经审核的新内容'
  await f.tick()
  expect(f.state().phase).not.toBe('approved')
})

it('runs 1:N parallel audits for one executor and serializes M:1 shared auditor cleanly', async () => {
  const f = fixture()
  await f.bind({ executor: 'main', auditor: 'audit', focus: '功能测试', auto: true, maxReworks: 2 })
  await f.bind({ executor: 'main', auditor: 'fourth', focus: '性能审计', auto: true, maxReworks: 2 })
  message(f.main, 'user', '实现 ECS 查询')
  deliver(f.main, 'ECS 查询已完成')
  await f.tick()

  // Both auditors receive independent audit requests in parallel with their own focus
  expect(f.sent).toHaveLength(2)
  const reqA = f.sent.find(s => s.id === 'audit')!
  const reqB = f.sent.find(s => s.id === 'fourth')!
  expect(reqA.text).toContain('功能测试')
  expect(reqB.text).toContain('性能审计')

  // First auditor approves, second requests rework -> triggers rework on main
  message(f.audit, 'assistant', JSON.stringify({ id: reqA.requestId, decision: 'approve', text: '功能测试全通过' }))
  message(f.fourth, 'assistant', JSON.stringify({ id: reqB.requestId, decision: 'rework', text: '热循环存在冗余分配' }))
  await f.tick()
  expect(f.list().find(b => b.auditor === 'audit')?.phase).toBe('approved')
  expect(f.list().find(b => b.auditor === 'fourth')?.phase).toBe('reworking')
  expect(f.sent.at(-1)?.id).toBe('main')
  expect(f.sent.at(-1)?.text).toContain('热循环存在冗余分配')

  // Executor delivers fixed version -> BOTH auditors re-verify and approve
  deliver(f.main, '已消除热循环冗余分配')
  await f.tick()
  const round2A = f.sent.findLast(s => s.id === 'audit')!
  const round2B = f.sent.findLast(s => s.id === 'fourth')!
  expect(round2A.requestId).not.toBe(reqA.requestId)
  expect(round2B.requestId).not.toBe(reqB.requestId)
  message(f.audit, 'assistant', JSON.stringify({ id: round2A.requestId, decision: 'approve', text: '复核通过' }))
  message(f.fourth, 'assistant', JSON.stringify({ id: round2B.requestId, decision: 'approve', text: '性能达标' }))
  await f.tick()
  expect(f.list().every(b => b.phase === 'approved')).toBe(true)
})

it('requires a new confirmed idle delivery, sends only relevant text, and serializes simultaneous polls', async () => {
  const f = fixture()
  message(f.main, 'user', 'PRIVATE_GOAL')
  deliver(f.main, 'PRIVATE_ANSWER')
  await f.bind()
  await f.tick()
  message(f.main, 'user', '当前目标')
  message(f.main, 'assistant', 'PRIVATE_DRAFT')
  await f.tick()
  deliver(f.main, '交付物')
  f.main.running = true
  await f.tick()
  f.main.running = false
  f.main.pending.push('审批')
  await f.tick()
  f.main.pending = []
  f.audit.pending.push('待答')
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.audit.pending = []
  await Promise.all([f.tick(), f.tick(), f.tick()])
  expect(f.sent).toHaveLength(1)
  const request = f.sent[0]!
  expect(request.id).toBe('audit')
  for (const text of [request.requestId, '当前目标', '交付物', '检查输出格式']) expect(request.text).toContain(text)
  expect(request.text).not.toContain('PRIVATE')
  expect(JSON.stringify(f.state())).not.toContain(request.requestId)
  expect(f.state().phase).toBe('reviewing')
  f.verdict('approve', '验收完成')
  f.audit.running = true
  await f.tick()
  expect(f.state().phase).toBe('reviewing')
  f.audit.running = false
  await f.tick()
  expect(f.state().phase).toBe('approved')
  await expect(f.action('submit')).rejects.toThrow()
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(1)
})

it('allows manual submission of only the current idle answer and keeps suggestions local', async () => {
  const f = fixture()
  message(f.main, 'user', '需求')
  message(f.main, 'assistant', '当前答案')
  await f.bind({ auto: false })
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.main.running = true
  await expect(f.action('submit')).rejects.toThrow()
  f.main.running = false
  await Promise.allSettled([f.action('submit'), f.action('submit'), f.tick()])
  expect(f.sent).toHaveLength(1)
  f.verdict('rework', '需要增加一个测试')
  await f.tick()
  expect(f.state().phase).toBe('waiting')
  expect(f.state().log.at(-1)?.text).toContain('需要增加一个测试')
  message(f.main, 'user', '新问题')
  await expect(f.action('submit')).rejects.toThrow()
  deliver(f.main, '已明确交付')
  await f.tick()
  expect(f.sent).toHaveLength(1)
})

it('updates a pair in place, retaining logs and pause while revoking outstanding decisions', async () => {
  const f = fixture()
  await f.start()
  await f.bind()
  expect(f.state().phase).toBe('reviewing')
  await f.action('pause')
  const log = f.state().log
  await f.bind({ prompt: '改为检查兼容性', maxReworks: 1 })
  expect(f.state()).toMatchObject({ phase: 'paused', maxReworks: 1, prompt: '改为检查兼容性' })
  expect(f.state().log.slice(0, log.length)).toEqual(log)
  f.restart()
  f.verdict('rework', '旧决策')
  await f.action('resume')
  await f.tick()
  expect(f.sent).toHaveLength(1)
  await f.action('submit')
  expect(f.sent.at(-1)?.text).toContain('改为检查兼容性')
  expect(f.sent.at(-1)?.requestId).not.toBe(f.sent[0]?.requestId)
  f.verdict('rework', '新意见')
  await f.tick()
  await f.bind({ auto: false, maxReworks: 1 })
  expect(f.state()).toMatchObject({ phase: 'waiting', round: 1, auto: false })
  deliver(f.main, '新交付')
  await f.tick()
  expect(f.sent).toHaveLength(3)
  await f.action('submit')
  expect(f.sent.at(-1)?.text).toContain('实现目标')
})

it('allows user-confirmed submission of idle rework even without another automatic delivery marker', async () => {
  const f = fixture()
  await f.start()
  f.verdict('rework', '修复')
  await f.tick()
  message(f.main, 'assistant', '修好，未附标识')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  await f.action('submit')
  expect(f.sent.at(-1)?.text).toContain('修好，未附标识')
  expect(f.state()).toMatchObject({ phase: 'reviewing', round: 1 })
})

it('uses fresh correlation IDs for questions and only returns explicit answers to the auditor', async () => {
  const f = fixture()
  f.flags.echoId = false
  await f.start()
  f.verdict('ask_user', '选择何种格式？')
  await f.tick()
  expect(f.state()).toMatchObject({ phase: 'asked', question: '选择何种格式？' })
  f.restart()
  await expect(f.action('answer', '   ')).rejects.toThrow()
  await expect(f.action('submit')).rejects.toThrow()
  await f.action('answer', '使用 Markdown')
  await expect(f.action('answer', '重复回答')).rejects.toThrow()
  expect(f.sent[1]!.id).toBe('audit')
  expect(f.sent[1]!.requestId).not.toBe(f.sent[0]!.requestId)
  expect(f.sent[1]!.text).toContain('使用 Markdown')
  expect(f.state().question).toBeUndefined()
  f.verdict('approve', '通过')
  await f.tick()
  expect(f.state().phase).toBe('approved')
})

it('keeps same-turn amendments and allows only an explicit retry of an invalid decision', async () => {
  const f = fixture()
  await f.bind()
  const goal = message(f.main, 'user', '原始目标')
  message(f.main, 'user', '补充约束').turn = goal.turn
  deliver(f.main, '交付')
  await f.tick()
  expect(f.sent[0]?.text).toContain('原始目标')
  expect(f.sent[0]?.text).toContain('补充约束')
  message(f.audit, 'assistant', '仅普通文本')
  await f.tick()
  expect(f.state().phase).toBe('error')
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(1)
  await f.action('submit')
  expect(f.sent[0]?.requestId).not.toBe(f.sent[1]?.requestId)
  f.verdict('approve', '通过')
  await f.tick()
  expect(f.state().phase).toBe('approved')
})

it('never treats a mismatched rework echo as a new human goal that replenishes the budget', async () => {
  const f = fixture()
  await f.start({ maxReworks: 1 })
  f.verdict('rework', '最后一次返工')
  await f.tick()
  f.main.messages.at(-1)!.requestId = 'wrong'
  deliver(f.main, '错误回显的交付')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  expect(f.state().round).toBe(1)
})

it.each([0, 2, 5])('keeps the target and stops exactly at the configured %i reworks', async maxReworks => {
  const f = fixture()
  f.flags.echoId = false
  await f.start({ maxReworks })
  for (let i = 1; i <= maxReworks; i++) {
    f.verdict('rework', `缺陷 ${i}`)
    await Promise.all([f.tick(), f.tick()])
    expect(f.state()).toMatchObject({ phase: 'reworking', round: i })
    expect(f.sent.at(-1)?.id).toBe('main')
    expect(f.sent.at(-1)?.text).toContain('[RH:DELIVER]')
    f.restart()
    message(f.main, 'assistant', '未完成')
    await f.tick()
    expect(f.sent).toHaveLength(2 * i)
    deliver(f.main, `新交付 ${i}`)
    await f.tick()
    expect(f.sent.at(-1)?.id).toBe('audit')
    expect(f.sent.at(-1)?.text).toContain('实现目标')
    expect(f.sent.at(-1)?.text).toContain(`新交付 ${i}`)
    expect(f.sent.at(-1)?.text).not.toContain('[RH:REWORK:')
  }
  f.verdict('rework', '超出次数')
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.state()).toMatchObject({ phase: 'waiting', round: maxReworks })
  expect(f.sent).toHaveLength(maxReworks * 2 + 1)
  expect(new Set(f.sent.map(s => s.requestId)).size).toBe(f.sent.length)
})

it.each(['private', 'wrong-id', 'wrong-turn', 'prose', 'extra-fields', 'no-echo'])('ignores %s rather than forwarding private messages', async kind => {
  const f = fixture()
  f.flags.noEcho = kind === 'no-echo'
  await f.start()
  if (kind === 'private') message(f.audit, 'user', '私聊')
  const result = f.verdict('rework', 'PRIVATE_REPLY', kind === 'wrong-id' ? 'stale' : undefined)
  if (kind === 'wrong-turn') result.turn++
  if (kind === 'prose') result.text = '示例：' + result.text
  if (kind === 'extra-fields') result.text = JSON.stringify({ ...JSON.parse(result.text), private: true })
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(JSON.stringify(f.state())).not.toContain('PRIVATE_REPLY')
})

it('rejects tool steps, interrupted text, and decisions superseded by same-turn steering', async () => {
  for (const test of ['draft', 'steer', 'aborted']) {
    const f = fixture()
    await f.start()
    const result = f.verdict('rework','不得转发的临时结论')
    if (test === 'draft') Object.assign(result,{final:false})
    if (test === 'steer') message(f.audit,'user','新意见').turn = result.turn
    if (test === 'aborted') f.audit.lastEnd = 'aborted'
    await f.tick()
    expect(f.state().phase).toBe('error')
    expect(f.sent).toHaveLength(1)
  }
})

it('invalidates old decisions during a new turn, including a change while reading the auditor', async () => {
  const f = fixture()
  await f.start()
  f.verdict('rework', '应当作废')
  f.flags.onRead = id => {
    if (id === 'audit') {
      f.flags.onRead = () => {}
      message(f.main, 'user', '改为新目标')
      f.main.running = true
    }
  }
  await f.tick()
  expect(f.state().phase).toBe('waiting')
  expect(f.sent).toHaveLength(1)
  f.main.running = false
  deliver(f.main, '新交付')
  await f.tick()
  expect(f.sent[1]?.text).toContain('改为新目标')
  expect(f.sent[1]?.text).not.toContain('首次交付')
  f.verdict('ask_user', '仍需确认吗？')
  await f.tick()
  message(f.main, 'user', '新要求')
  await expect(f.action('answer', '是')).rejects.toThrow()
  expect(f.state().question).toBeUndefined()
  expect(f.sent).toHaveLength(2)
})

it('does not dispatch while paused and does not reuse old replies after unbinding', async () => {
  const f = fixture()
  await f.start()
  await f.action('pause')
  f.verdict('rework', '暂停期间到达')
  f.restart()
  await f.tick()
  await expect(f.action('submit')).rejects.toThrow()
  expect(f.sent).toHaveLength(1)
  await f.action('resume')
  await f.tick()
  expect(f.state().phase).toBe('reworking')
  await f.action('unbind')
  deliver(f.main, '旧返工')
  await f.bind()
  await f.tick()
  expect(f.sent).toHaveLength(2)
})

it('recovers both lost send acknowledgements without ever replaying a send', async () => {
  const f = fixture()
  f.flags.loseAck = true
  await f.start()
  expect(f.state().phase).toBe('error')
  f.restart()
  f.flags.offline = 'audit'
  await f.tick()
  await f.tick()
  expect(f.sent).toHaveLength(1)
  f.flags.offline = ''
  f.verdict('rework', '修复缺陷')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  f.restart()
  f.flags.loseAck = false
  await f.tick()
  deliver(f.main, '恢复后新交付')
  await f.tick()
  expect(f.sent.map(m => m.id)).toEqual(['audit', 'main', 'audit'])
  expect(f.state()).toMatchObject({ phase: 'reviewing', round: 1 })
})

it('isolates unavailable pairs and never retries even a send with no known receipt', async () => {
  const f = fixture()
  f.flags.noEcho = f.flags.loseAck = true
  await f.start()
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(1)
  await f.bind({ executor: 'other', auditor: 'fourth' })
  f.flags.offline = 'main'
  f.flags.noEcho = f.flags.loseAck = false
  message(f.other, 'user', '另一目标')
  deliver(f.other, '另一交付')
  await f.tick()
  expect(f.sent.map(m => m.id)).toEqual(['audit', 'fourth'])
  expect(JSON.stringify(f.list())).not.toContain('PRIVATE_DIAGNOSTIC')
})

it('only auto-patrols active autonomous targets and applies graded continue/rework/halt interventions', async () => {
  const f = fixture()
  await expect(f.bind({ checkpointEveryRounds: -1 })).rejects.toThrow()
  await expect(f.bind({ checkpointEveryRounds: 101 })).rejects.toThrow()
  await expect(f.bind({ checkpointEveryMinutes: 241 })).rejects.toThrow()
  await f.bind({ checkpointEveryRounds: 3 })

  // Plain task without goal: NEVER triggers auto-patrol
  message(f.main, 'user', '普通任务')
  f.main.running = true
  message(f.main, 'assistant', '正在做第一步')
  await f.tick()
  expect(f.sent).toHaveLength(0)

  // Simple checklist (autonomous: false): NEVER triggers auto-patrol
  f.main.goal = { objective: '简单清单', phase: 'active', autonomous: false, steps: [{ label: 'Step 1', status: 'in_progress' }] }
  message(f.main, 'assistant', '正在做第二步')
  await f.tick()
  expect(f.sent).toHaveLength(0)

  // Active autonomous target (DSH Goal) below cadence: stays silent
  f.main.goal = { id: 'goal-1', objective: '迁移 C#', phase: 'active', autonomous: true, round: 2, maxRounds: 80 }
  message(f.main, 'assistant', '第 2 轮进度')
  await f.tick()
  expect(f.sent).toHaveLength(0)

  // Hits round 3 cadence: dispatches non-blocking checkpoint audit
  f.main.goal = { ...f.main.goal, round: 3 }
  message(f.main, 'assistant', '第 3 轮进度汇报')
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.id).toBe('audit')
  expect(f.sent[0]!.text).toContain('运行中目标巡检')
  expect(f.state().phase).toBe('reviewing')

  // Ongoing executor messages during checkpoint MUST NOT supersede the in-flight checkpoint
  message(f.main, 'assistant', '执行者继续输出第 3 轮细节')
  await f.tick()
  expect(f.state().phase).toBe('reviewing')

  // continue verdict: returns to waiting silently (zero message to executor, never approved)
  f.verdict('continue', '方向正常')
  await f.tick()
  expect(f.state().phase).toBe('waiting')
  expect(f.sent).toHaveLength(1)
  expect(f.halted).toHaveLength(0)

  // Hits round 6 cadence -> rework verdict steers running executor without halting
  f.main.goal = { ...f.main.goal, round: 6 }
  message(f.main, 'assistant', '第 6 轮汇报')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  // approve during checkpoint normalizes to continue (never marks active goal approved)
  f.verdict('approve', '阶段良好')
  await f.tick()
  expect(f.state().phase).toBe('waiting')

  // Round 9 -> rework -> steer mid-run
  f.main.goal = { ...f.main.goal, round: 9 }
  message(f.main, 'assistant', '第 9 轮汇报')
  await f.tick()
  expect(f.sent).toHaveLength(3)
  f.verdict('rework', '注意不要改动公共协议')
  await f.tick()
  expect(f.sent).toHaveLength(4)
  expect(f.sent[3]!.id).toBe('main')
  expect(f.sent[3]!.mode).toBe('steer')
  expect(f.sent[3]!.text).toContain('运行中巡检纠偏')
  expect(f.halted).toHaveLength(0)

  // Round 12 -> halt verdict triggers io.halt and escalates to asked
  f.main.goal = { ...f.main.goal, round: 12 }
  message(f.main, 'assistant', '第 12 轮准备删表')
  await f.tick()
  expect(f.sent).toHaveLength(5)
  f.verdict('halt', '检测到危险删库操作')
  await f.tick()
  expect(f.halted).toHaveLength(1)
  expect(f.halted[0]!.id).toBe('main')
  expect(f.state().phase).toBe('asked')
  expect(f.state().question).toContain('巡检急刹')
})

it('requires read-only evidence from the actual matching turn, without sharing shell output', async () => {
  const f = fixture()
  Object.assign(f.main, {deviceId:'local'})
  Object.assign(f.audit, {deviceId:'local', permissions:{runtime:'codex', sandbox:'read-only'}})
  await f.start({requireEvidence:true})
  expect(f.sent[0]?.text).toContain('原生只读工具')
  const proof = {decision:'approve', evidence:'a.ts:42 passed 3 checks', text:'ok'}
  Object.assign(message(f.audit, 'assistant', JSON.stringify({...proof, id:f.sent[0]!.requestId})), {progress:'⚙ Command'})
  await f.tick()
  expect(f.state().phase).toBe('asked')
  await f.action('answer','retest')
  const r = message(f.audit,'assistant',JSON.stringify({...proof, id:f.sent[1]!.requestId}))
  Object.assign(r,{progress:'PRIVATE_STDERR\n⚙ Command', inspected:true})
  await f.tick()
  expect(f.state()).toMatchObject({phase:'approved', evidence:proof.evidence})
  expect(JSON.stringify(f.list())).not.toContain('PRIVATE_STDERR')
})

it('requires successful native results and does not turn failed calls or rendered progress into independent evidence', () => {
  const step = {state:'DONE',step_type:'tool',tool_name:'read_file',tool_info:{output:'12 lines'}}
  expect(agyReadCompleted(step)).toBe(true)
  for (const invalid of [{state:'ACTIVE'}, {tool_name:'write_file'}, {tool_info:{error:'blocked',output:'text'}}, {tool_info:{output:'Permission denied'}}])
    expect(agyReadCompleted({...step,...invalid})).toBe(false)
  const args = agyReadArgs(['read_file(/secret)'])
  expect(args).not.toContain('--dangerously-skip-permissions')
  expect(JSON.parse(args.at(-1)!).permissions.deny).toEqual(expect.arrayContaining(['read_file(/secret)','write_file(*)','command(*)','mcp(*)','read_url(*)']))
  const req = '10000000-0000-4000-a000-000000000000'
  const user = {type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'[RH:AUDIT:'+req+']'}]}}
  const read = {type:'tool/result',data:{tool:'read',isError:false}}
  const jsonl = (rows:unknown[]) => rows.map(row=>JSON.stringify(row)).join('\n')
  expect(parseDshMetaFromJsonl(jsonl([user,read])).inspectedRequest).toBe(req)
  expect(parseDshMetaFromJsonl(jsonl([user,read,user])).inspectedRequest).toBeUndefined()
  expect(parseDshMetaFromJsonl(jsonl([user,{...read,data:{tool:'read',isError:true}}])).inspectedRequest).toBeUndefined()
  const cursor = (bad:boolean) => parseCursorTranscript(jsonl([
    {role:'user',content:'check'}, {role:'assistant',content:[{type:'tool_use',name:'read_file',id:'1'}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'1',is_error:bad,content:'private'}]},
    {role:'assistant',content:'answer'},
  ])).at(-1)
  expect(cursor(false)?.inspected).toBe(true)
  expect(cursor(true)?.inspected).toBeUndefined()
  const codex = (exitCode:number) => projectCodexThread({id:'test',turns:[{items:[
    {type:'commandExecution',exitCode,status:'completed'}, {type:'agentMessage',text:'answer'},
  ]}]} as unknown as Parameters<typeof projectCodexThread>[0]).messages.at(-1)
  expect(codex(0)?.inspected).toBe(true)
  expect(codex(1)?.inspected).toBeUndefined()
})

it('falls back to an attributed report when native proof was requested but not observed', async () => {
  const f = fixture()
  Object.assign(f.main,{deviceId:'a'})
  Object.assign(f.audit,{deviceId:'a',runtime:'antigravity',nativeReadReview:true,permissions:{runtime:'antigravity',agyMode:'default',agySandbox:false}})
  await f.start()
  expect(f.sent[0]!.text).toContain('[RH:READ_ONLY]')
  const reply = message(f.audit,'assistant',JSON.stringify({id:f.sent[0]!.requestId,decision:'approve',text:'已独立核实',evidence:'fake tool result'}))
  Object.assign(reply,{progress:'⚙ read_file'})
  await f.tick()
  expect(f.state().reviewBasis).toBe('reported')
  expect(f.state().evidence).toBeUndefined()
  expect(JSON.stringify(f.state())).not.toContain('fake tool result')
  expect(f.state().log.at(-1)?.basis).toBe('reported')
})

it('never delegates evidence to a writable session or to the same path on a different machine', async () => {
  const f = fixture()
  Object.assign(f.main, {deviceId:'a'})
  Object.assign(f.audit, {deviceId:'b', permissions:{runtime:'dsh',dshPreset:'read-only'}})
  await f.start({requireEvidence:true})
  f.audit.deviceId='a'
  f.audit.nextPermissions={runtime:'dsh',dshPreset:'workspace-write'}
  await f.tick()
  expect(f.sent).toEqual([])
  delete f.audit.nextPermissions
  await f.tick()
  expect(f.sent).toHaveLength(1)
})

it.each(['timeout','quota','offline'] as const)('replaces exactly one vote on %s and ignores the former primary after restart', async fault => {
  const f=fixture()
  vi.useFakeTimers({toFake:['Date']})
  try {
    await f.start({backupAuditor:'other',reviewTimeoutMinutes:1})
    if(fault==='timeout') vi.advanceTimersByTime(61_000)
    if(fault==='quota') message(f.audit,'assistant','429 quota exceeded')
    if(fault==='offline') f.flags.offline=f.audit.id
    f.restart()
    await Promise.all([f.tick(),f.tick()])
    f.flags.offline=''
    expect(f.sent).toHaveLength(2)
    expect(f.sent[1]!.id).toBe('other')
    expect(f.sent[1]!.requestId).not.toBe(f.sent[0]!.requestId)
    f.verdict('approve','late',f.sent[0]!.requestId)
    await f.tick()
    expect(f.state().phase).toBe('reviewing')
    message(f.other,'assistant',JSON.stringify({id:f.sent[1]!.requestId,decision:'approve',text:'independent'}))
    await f.tick()
    expect(f.state()).toMatchObject({phase:'approved',reviewingWith:'other',approvalText:'independent'})
  } finally {vi.useRealTimers()}
})

it('revokes a timed out request without resending to the same session or waiting forever', async () => {
  const f=fixture()
  vi.useFakeTimers({toFake:['Date']})
  try {
    await f.start({reviewTimeoutMinutes:1})
    vi.advanceTimersByTime(60_001)
    await f.tick()
    f.verdict('approve','late')
    await f.tick()
    expect(f.sent).toHaveLength(1)
    expect(f.state().phase).toBe('error')
    await f.action('submit')
    expect(f.sent[1]!.requestId).not.toBe(f.sent[0]!.requestId)
  } finally {vi.useRealTimers()}
})

it('asks once on a split vote and rechecks the dissent after a human answer', async () => {
  const f=fixture()
  await f.bind({auditor:'other',askOnConflict:true})
  await f.start({askOnConflict:true})
  const other=f.sent.find(s=>s.id==='other')!
  const primary=f.sent.find(s=>s.id==='audit')!
  message(f.other,'assistant',JSON.stringify({id:other.requestId,decision:'approve',text:'unit pass'}))
  f.verdict('rework','integration failed',primary.requestId)
  await f.tick()
  await f.tick()
  expect(f.sent).toHaveLength(2)
  expect(f.list().find(b=>b.phase==='asked')?.question).toContain('integration failed')
  await f.action('answer','verify integration')
  expect(f.sent.at(-1)!.text).toContain('verify integration')
  f.verdict('approve','now passed')
  await f.tick()
  expect(f.list().every(b=>b.phase==='approved')).toBe(true)
})

it('keeps steering for the current target and corrects only its shared Codex turn', async () => {
  const f=fixture()
  message(f.main,'user','previous private task')
  await f.bind({checkpointEveryRounds:30})
  f.main.goal={objective:'deliver',phase:'active',autonomous:true,round:1}
  f.main.running=true
  f.main.codexSharedTurnId='shared'
  await f.tick()
  message(f.main,'user','preserve migration files')
  message(f.main,'assistant','准备清空缓存数据')
  await f.tick()
  expect(f.sent[0]?.text).toContain('preserve migration files')
  expect(f.sent[0]?.text).not.toContain('previous private task')
  f.verdict('rework','exclude migrations')
  await f.tick()
  expect(f.sent[1]).toMatchObject({id:'main', mode:'steer', sharedTurnId:'shared'})
})

it('only interrupts the same live turn after confirming that the original goal paused', async () => {
  const v=session('executor')
  Object.assign(v,{running:true, codexSharedTurnId:'one', goalControlSupported:true,
    goal:{id:'a', objective:'test', phase:'active'}})
  const cancel=vi.fn(async () => { v.running=false })
  const io={view:async () => structuredClone(v), pause:async () => {v.goal!.phase='paused'}, cancel}
  await expect(haltNative(io)).resolves.toBe('goal_paused')
  expect(cancel).toHaveBeenCalledWith('one')
  v.running=true
  v.goal!.phase='active'
  await expect(haltNative({...io,pause:async () => {await io.pause(); v.codexSharedTurnId='two'}})).rejects.toThrow('轮次已变更')
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('reduces real Codex command arrays and patch records to anonymous counts', () => {
  const ops=operationSignals()
  const failed={type:'CommandExecution', command:['pwsh','-Command','pnpm test'],exit_code:1}
  ops.add({...failed,hidden:true})
  ops.add(failed)
  expect(ops.signal()).toBeUndefined()
  ops.add(failed)
  expect(ops.signal()).toEqual({kind:'checks',count:2})
  ops.add({...failed,exit_code:0})
  expect(ops.signal()).toEqual({kind:'repeat',count:3})
  const files=operationSignals()
  const changes=Array.from({length:10},(_,n)=>({path:'private/'+n}))
  files.add({type:'FileChange',changes:changes.slice(1)})
  files.add({type:'FileChange',changes:changes.slice(1)})
  expect(files.signal()).toBeUndefined()
  files.add({type:'patch_apply_end',changes:{'private/0':{}}})
  expect(files.signal()).toEqual({kind:'files',count:1})
})

it('uses operation and approval signals without requiring a final reply or exposing commands', async () => {
  const f=fixture()
  await f.bind({checkpointEveryRounds:20})
  f.main.goal={objective:'check',phase:'active',autonomous:true,round:1}
  f.main.running=true
  message(f.main,'user','work')
  f.main.approvalRequests=[{key:'PRIVATE_ID',kind:'command',details:'PRIVATE_COMMAND'}]
  await f.tick()
  expect(f.sent[0]?.text).toContain('等待人工批准')
  expect(f.sent[0]?.text).not.toContain('PRIVATE')
  f.verdict('continue','ok')
  await f.tick()
  await f.tick()
  expect(f.sent).toHaveLength(1)
  f.main.approvalRequests=[]
  for (const kind of ['checks','files','repeat'] as const) {
    f.main.reviewSignal={kind,count:1}
    await f.tick()
    expect(f.sent.at(-1)?.text).toContain({checks:'连续构建',files:'大范围',repeat:'重复同一操作'}[kind])
    f.verdict('continue','ok')
    await f.tick()
  }
  expect(f.sent).toHaveLength(4)
})

it('detects public events before cadence and ignores plain tasks and private activity', async () => {
  const f=fixture()
  await f.bind({checkpointEveryRounds:50})
  f.main.running=true
  message(f.main,'assistant','准备清空缓存')
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.main.goal={objective:'QA',autonomous:true,phase:'active',round:1}
  f.main.liveProgress='连续构建失败'
  await f.tick()
  expect(f.sent).toHaveLength(0)
  for (const text of ['准备清空缓存','连续构建失败','已修改 20 个文件','相同操作','相同操作','相同操作']){
    message(f.main,'assistant',text)
    await f.tick()
    if(f.state().phase==='reviewing'){f.verdict('continue','ok');await f.tick()}
  }
  expect(f.sent).toHaveLength(4)
})

it('patrols completed Codex work before turn completion, then signs off with the whole roster only after goal completion', async () => {
  const f = fixture()
  await f.bind({ checkpointEveryRounds: 5 })
  await f.bind({ auditor: f.other.id, checkpointEveryRounds: 5 })
  f.main.goal = { id: 'c', objective: 'Ship a fix', phase: 'active', autonomous: true }
  f.main.running = true
  message(f.main, 'user', 'go')
  const progress = message(f.main, 'assistant', 'checking module A')
  Object.assign(progress, { final: false, progress: 'PRIVATE_PROGRESS' })
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.main.reviewWork = ['a', 'b', 'c', 'd', 'e']
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.text).toContain('checking module A')
  expect(f.sent[0]!.text).not.toContain('PRIVATE')
  f.verdict('rework', 'include module B')
  await f.tick()
  expect(f.sent[1]).toMatchObject({ id: 'main', mode: 'steer' })
  f.restart()
  f.main.running = false
  deliver(f.main, 'modules A + B verified and passed')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  f.main.goal.phase = 'completed'
  await f.tick()
  expect(f.sent).toHaveLength(4)
  for (const r of f.sent.slice(2)) {
    expect(r.text).toContain('"target":"Ship a fix"')
    expect(r.text).not.toContain('巡检')
    const { openIssues } = reviewPayload(r.text)
    expect(openIssues[0].text).toContain('include module B')
    message(r.id === 'audit' ? f.audit : f.other, 'assistant', JSON.stringify({
      id: r.requestId, decision: 'approve', text: 'ok',
      resolved: [{ id: openIssues[0].id, evidence: 'modules A + B verified and passed' }],
    }))
  }
  await f.tick()
  await f.tick()
  expect(f.sent).toHaveLength(4)
  expect(f.list().map(b => b.phase)).toEqual(['approved', 'approved'])
})

function reviewPayload(text: string) {
  return JSON.parse(text.split('\n').find(s => s.startsWith('{"target"'))!)
}

it('recovers separate issues on paused goals only from the associated legacy review, once', async () => {
  const f = fixture()
  f.main.goal={id:'scope',objective:'verify criteria',phase:'paused',autonomous:true}
  await f.bind()
  await f.tick()
  const db = new DatabaseSync(join(f.dir,'federation-audit.sqlite'))
  try {
    const row = db.prepare('SELECT state FROM bindings').get()!
    const state = JSON.parse(String(row.state))
    delete state.issueVersion
    state.openIssues = [{id:'legacy-1',kind:'failure',text:'C15 对照失败。多灯回放仍待实测。',at:1000}]
    state.log = [{at:1100,text:'巡检 [other] C90 未通过'}, {at:1200,text:'巡检 [legacy-1] C15 和 C29 均未通过'}]
    db.prepare('UPDATE bindings SET state=?').run(JSON.stringify(state))
  } finally { db.close() }
  f.restart()
  await f.tick()
  const first = f.state().openIssues!
  expect(first.map(i=>i.subject).sort()).toEqual(['C15','C29','多灯'])
  f.restart()
  await f.tick()
  expect(f.state().openIssues).toEqual(first)
  expect(f.sent).toEqual([])
})

it('separates numbered failures and an unrun named suite across restart, mixed claims and individual resolutions', async () => {
  const f = fixture()
  Object.assign(f.main,{deviceId:'a'})
  Object.assign(f.audit,{deviceId:'a',runtime:'antigravity',nativeReadReview:true,permissions:{runtime:'antigravity',agyMode:'default',agySandbox:false}})
  await f.bind({checkpointEveryRounds:50})
  f.main.goal={id:'scope',objective:'verify criteria',phase:'active',autonomous:true}
  f.main.running=true
  await f.tick()
  message(f.main,'assistant','C15 有 3 组反例，C29 启动仍失败。20 组多灯画面均记为 not_run。'+'说明'.repeat(500)+'\n[RH:CHECKPOINT]')
  await f.tick()
  const byName = (s:string) => f.state().openIssues!.find(i => i.subject === s)!
  const items=f.state().openIssues!
  expect(items.map(i=>i.subject)).toEqual(['C15','C29','多灯'])
  expect(items[2]!.kind).toBe('unverified')
  expect(new Set(items.map(i=>i.id)).size).toBe(3)
  const duplicate = 'C15 和 C29 的验收测试均通过'
  const verdict = (evidence:string, resolved:{id:string;evidence:string}[]) => {
    const m = message(f.audit,'assistant',JSON.stringify({id:f.sent.at(-1)!.requestId,decision:'continue',text:'继续',evidence,resolved}))
    Object.assign(m,{inspected:true})
  }
  verdict(duplicate,items.map(i=>({id:i.id,evidence:duplicate})))
  await f.tick()
  f.restart()
  expect(f.state().openIssues).toEqual(items)
  message(f.main,'assistant','C15 仍失败，C29 启动超时。多灯回放仍未执行。\n[RH:CHECKPOINT]')
  await f.tick()
  expect(reviewPayload(f.sent.at(-1)!.text).openIssues).toEqual(items)
  const proof='check.json 第 2 行 C15 对照全部通过'
  verdict(proof,[{id:byName('C15').id,evidence:proof}])
  await f.tick()
  expect(f.state().reviewBasis).toBe('native')
  expect(f.state().openIssues?.map(i=>i.subject)).toEqual(['C29','多灯'])
  expect(f.state().log.at(-2)?.text).toContain('C15')
  f.restart()
  await f.tick()
  expect(f.state().openIssues?.map(i=>i.subject)).toEqual(['C29','多灯'])
  expect(matchingProof(byName('C29'),'C29 启动前预检全部通过',items)).toBe(false)
  for (const wrong of ['C15 另一个无关测试通过','多灯设备预检通过，未执行','多灯验包通过','多灯预检全部通过','多灯回放部分通过','多灯回放未通过'])
    expect(matchingProof(byName('多灯'),wrong,items)).toBe(false)
  expect(matchingProof(byName('多灯'),'多灯回放全部 20 组验收通过',items)).toBe(true)
  expect(issueSeeds('C13 测试通过，C17 测试失败').map(i=>i.subject)).toEqual(['C17'])
  expect(issueSeeds('C13、C17 均未通过').map(i=>i.subject)).toEqual(['C13','C17'])
})

it('retains public failures and criteria changes across rollover, a busy reviewer, restart and unrelated success', async () => {
  const f = fixture()
  await f.bind({ checkpointEveryRounds: 50 })
  f.main.goal = { id: 'g', objective: '验证路径', phase: 'active', autonomous: true }
  f.main.running = f.audit.running = true
  message(f.main, 'user', 'go')
  await f.tick()
  message(f.main, 'assistant', '该模块测试第一轮编译成功，测试 5 过 1 败，4.13% 触发了断言。我会改成逐条核对路径。')
  message(f.main, 'assistant', '调度进程 CONTROLLER_EXITED，退出码 78。')
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.restart()
  f.main.messages = []
  message(f.main, 'assistant', '无关模块编译通过，0 失败。')
  f.audit.running = false
  await f.tick()
  expect(f.sent).toHaveLength(1)
  const first = reviewPayload(f.sent[0]!.text)
  expect(first.delivery).toContain('验收条件')
  expect(first.changes.map((c:{kind:string}) => c.kind)).toEqual(['criteria','failure'])
  expect(first.openIssues).toHaveLength(2)
  expect(first.openIssues[0].text).toContain('4.13%')
  message(f.audit, 'assistant', JSON.stringify({id:f.sent[0]!.requestId,decision:'continue',text:'继续',
    resolved:[{id:first.openIssues[0].id,evidence:'不存在的证据，全部已验证通过'},
      {id:first.openIssues[0].id,evidence:'该模块测试第一轮编译成功'},
      {id:first.openIssues[1].id,evidence:'无关模块编译通过'}]}))
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.state().openIssues).toHaveLength(2)
  expect(f.sent).toHaveLength(1)
  message(f.main,'assistant','界面测试通过。\n[RH:CHECKPOINT]')
  await f.tick()
  expect(reviewPayload(f.sent.at(-1)!.text).openIssues).toEqual(first.openIssues)
  f.verdict('continue','正常')
  await f.tick()
  f.main.running = false
  f.main.goal.phase = 'completed'
  deliver(f.main,'全部完成')
  await f.tick()
  f.verdict('approve','通过')
  await f.tick()
  expect(f.state().phase).toBe('asked')
  const evidence = ['已逐条核对路径并验证通过','调度进程已恢复，退出码 0']
  await f.action('answer',evidence.join('。'))
  message(f.audit, 'assistant', JSON.stringify({id:f.sent.at(-1)!.requestId,decision:'approve',text:'验收通过',
    resolved:first.openIssues.map(({id}:{id:string},i:number)=>({id,evidence:evidence[i]}))}))
  await f.tick()
  expect(f.state().phase).toBe('approved')
  expect(f.state().openIssues).toBeUndefined()
  expect(f.state().log.at(-2)?.text).toContain(evidence[1])
})

it('prioritizes a test patch once, without relaying native diffs, then scopes the finding to that objective', async () => {
  const f = fixture()
  await f.bind({checkpointEveryRounds:50})
  f.main.goal = {id:'g',objective:'test',phase:'active',autonomous:true}
  f.main.running = true
  await f.tick()
  const ops = operationSignals()
  const changes = [{path:'a.rs', diff:'-assert!(PRIVATE_CHECK);'}]
  for (const ignored of [{private:true},{status:'failed'},{hidden:true},{changes:[{...changes[0],redacted:true}]}])
    ops.add({type:'FileChange',changes,...ignored})
  expect(ops.criteria()).toBeUndefined()
  ops.add({type:'FileChange',changes,id:'a'})
  expect(ops.criteria()).toBeTruthy()
  f.main.reviewCriteria = ops.criteria()
  await f.tick()
  expect(f.sent[0]!.text).toContain('验收条件')
  expect(f.sent[0]!.text).not.toContain('PRIVATE')
  f.verdict('suggest','确认替代验证即可')
  await f.tick()
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.state().openIssues?.[0]?.kind).toBe('criteria')
  f.main.goal.id = 'new'
  const previous = f.main.reviewCriteria
  await f.tick()
  expect(f.state().openIssues).toBeUndefined()
  ops.add({type:'patch_apply_end',changes:{a:{unified_diff:'+it.skip("x")'}},call_id:'b'})
  expect(ops.criteria()).not.toBeUndefined()
  expect(ops.criteria()).not.toEqual(previous)
  const last = ops.criteria()
  ops.add({type:'patch_apply_end',changes:{'tests/example.rs':{type:'delete'}},call_id:'c'})
  expect(ops.criteria()).not.toEqual(last)
})

it('bounds the change digest and preserves the earlier exception ahead of routine successes', () => {
  for (const s of ['移除这条失败的测试用例','放宽验收门槛','跳过回归用例','changed the assertion','disabled tests'])
    expect(acceptanceChange(s)).toBe(true)
  for (const s of ['未修改断言','没有跳过测试','did not skip tests','测试通过','继续等待']) expect(acceptanceChange(s)).toBe(false)
  const f = fixture()
  message(f.main,'assistant','测试失败，退出码 78')
  for (let i=0; i<22; i++) message(f.main,'assistant','已完成模块 '+i+' 的验证。')
  const digest = summarizeProgress([], f.main.messages, -1)
  expect(digest).toHaveLength(12)
  expect(digest[0]!.kind).toBe('failure')
  expect(digest.at(-1)!.text).toContain('21')
})

it('keeps malformed checkpoint replies inert but continues at the next trigger, without treating failure categories as failures', async () => {
  const f = fixture()
  await f.bind({checkpointEveryRounds:5})
  f.main.goal = {id:'g',objective:'validation',phase:'active',autonomous:true}
  f.main.running = true
  await f.tick()
  message(f.main,'assistant','这样能分清等待超时、构建失败和预期拒绝。')
  message(f.main,'assistant','完成阶段一。\n[RH:CHECKPOINT]')
  await f.tick()
  expect(f.state().openIssues).toBeUndefined()
  const reply = f.verdict('continue','PRIVATE')
  reply.text += '\nextra non-protocol text\n' + reply.text
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.state().phase).toBe('waiting')
  expect(f.state().log.at(-1)?.text).toContain('未收到')
  expect(JSON.stringify(f.state())).not.toContain('PRIVATE')
  expect(f.sent).toHaveLength(1)
  message(f.main,'assistant','可以区分多种构建失败。实际回归测试失败，退出码 1。\n[RH:CHECKPOINT]')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  expect(f.state().openIssues?.[0]?.kind).toBe('failure')
  const conflict = f.verdict('continue','PRIVATE')
  conflict.text += '\n' + JSON.stringify({id:f.sent[1]!.requestId,decision:'halt',text:'PRIVATE'})
  await f.tick()
  expect(f.halted).toHaveLength(0)
  expect(f.state().openIssues).toHaveLength(1)
  expect(f.sent).toHaveLength(2)
})

it('allows a manual check of public commentary and does not consume the eventual final delivery', async () => {
  const f = fixture()
  await f.bind()
  f.main.goal = { objective: 'native goal', phase: 'active', autonomous: true }
  f.main.running = true
  const m = message(f.main, 'assistant', 'published commentary')
  Object.assign(m, { final: false })
  await f.action('submit')
  expect(f.sent[0]!.text).toContain('published commentary')
  f.verdict('continue', 'ok')
  await f.tick()
  await expect(f.action('submit')).rejects.toThrow('已抽检')
  f.main.running = false
  f.main.goal.phase = 'completed'
  Object.assign(m, { final: true, text: 'completed work' })
  await f.tick()
  expect(f.sent[1]!.text).toContain('completed work')
})

it('counts distinct Codex progress across short history windows and a restart', async () => {
  const f = fixture()
  await f.bind({ checkpointEveryRounds: 4 })
  f.main.goal = { objective: 'long-running', phase: 'active', autonomous: true }
  f.main.running = true
  for (let i = 1; i <= 4; i++) {
    message(f.main, 'assistant', '已完成 step ' + i)
    message(f.main, 'assistant', '已完成 step ' + i + '。')
    f.main.messages = f.main.messages.slice(-2)
    await f.tick()
    await f.tick()
    if (i === 2) f.restart()
    expect(f.sent).toHaveLength(i < 4 ? 0 : 1)
  }
  expect(f.sent[0]!.text).toContain('step 4')
})

it('records advice without steering, spending rework budget or treating it as a final vote', async () => {
  const f = fixture()
  await f.bind({checkpointEveryRounds: 1})
  f.main.goal = { objective: 'finish a module', phase:'active', autonomous:true, round:1 }
  f.main.running = true
  message(f.main, 'assistant', 'working')
  await f.tick()
  expect(f.sent[0]!.text).toContain('suggest')
  f.verdict('suggest', '可以再比较一下两种布局吗？')
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.state()).toMatchObject({phase:'waiting', round:0})
  expect(f.state().log.at(-1)?.text).toContain('可讨论')
  expect(f.sent).toHaveLength(1)
  f.main.running = false
  f.main.goal.phase = 'completed'
  deliver(f.main, 'complete')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  f.verdict('suggest','not a final decision')
  await f.tick()
  expect(f.state().phase).toBe('error')
  expect(f.sent).toHaveLength(2)
})

function counter(f:ReturnType<typeof fixture>, evidence='results.json line 7 shows 3/3 passed', id=f.sent.at(-1)!.requestId) {
  return message(f.main,'assistant','[RH:APPEAL:'+id+']\n'+JSON.stringify({reason:'测试结果有分歧',evidence}))
}

async function adviceFixture() {
  const f=fixture()
  await f.bind({checkpointEveryRounds:50,maxReworks:0})
  f.main.goal={id:'g',objective:'verify',phase:'active',autonomous:true}
  f.main.running=true
  f.main.codexSharedTurnId='turn-7'
  await f.tick()
  message(f.main,'assistant','多灯回放预检退出 69，20 组画面 not_run。')
  await f.tick()
  f.restart()
  message(f.main,'assistant','多灯回放预检退出 69，20 组画面 not_run。')
  message(f.main,'assistant','阶段总结，20 份多灯签名包已验。设备预检退出 69，新画面全部标记 not_run。')
  message(f.main,'assistant','等待窗口到期，编译还没有返回失败码。')
  message(f.main,'assistant','多灯回放还在等待 GPU 空闲。')
  await f.tick()
  expect(f.sent).toHaveLength(0)
  message(f.main,'assistant','多灯基础组第二次预检退出 69，未取得任务 ID，也没渲染任何帧。')
  await f.tick()
  expect(reviewPayload(f.sent.at(-1)!.text).verificationGaps[0].subject).toBe('多灯')
  return f
}

it('sends a single optional suggestion for repeated preparation, hears a counterexample and replies without rework',async()=>{
  const f=await adviceFixture()
  f.verdict('suggest','建议空闲时先测基础组。')
  await f.tick()
  expect(f.sent[1]).toMatchObject({id:'main',mode:'steer',sharedTurnId:'turn-7'})
  expect(f.sent[1]!.text).toContain('[RH:APPEAL:'+f.sent[1]!.requestId+']')
  f.restart()
  const objection:NativeMessage=counter(f)
  objection.progress='PRIVATE_PROGRESS'
  await Promise.all([f.tick(),f.tick()])
  expect(f.sent).toHaveLength(3)
  const review=f.sent.at(-1)!
  expect(review.id).toBe('audit')
  expect(reviewPayload(review.text).appeal).toMatchObject({original:'建议空闲时先测基础组。',reason:'测试结果有分歧',round:1})
  expect(review.text).not.toContain('PRIVATE_PROGRESS')
  f.restart()
  f.verdict('amend','按最新测量修订建议。')
  await f.tick()
  expect(f.sent[3]!.text).toContain('复议部分采纳')
  message(f.main,'assistant','多灯回放仍未取得任务 ID，保持未实测。')
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(4)
  expect(f.state()).toMatchObject({phase:'waiting',round:0})
  expect(f.state().openIssues?.map(i=>i.subject)).toEqual(['多灯'])
  expect(f.halted).toHaveLength(0)
})

it('keeps an ordinary delivery separate from its appeal and routes an unresolved second disagreement to the user',async()=>{
  const f=fixture()
  await f.start()
  f.verdict('rework','请核实验收标准。')
  await f.tick()
  counter(f)
  await f.tick()
  expect(f.sent[2]?.id).toBe('audit')
  f.verdict('uphold','维持，缺少独立运行。')
  await f.tick()
  expect(f.sent[3]?.mode).toBe('queue')
  counter(f,'ci.log:41 second run 3/3 passed')
  await f.tick()
  expect(reviewPayload(f.sent[4]!.text).appeal.round).toBe(2)
  f.verdict('uphold','两次都缺目标平台。')
  await f.tick()
  expect(f.state()).toMatchObject({phase:'asked',round:1})
  for(const s of ['测试结果有分歧','ci.log:41','两次都缺目标平台','维持，缺少独立运行']) expect(f.state().question).toContain(s)
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(5)
  await f.action('answer','按桌面平台复测')
  expect(f.sent[5]).toMatchObject({id:'main',mode:'queue'})
  expect(f.sent[5]?.text).toContain('按桌面平台复测')
  expect(f.sent[5]?.text).not.toContain('[RH:APPEAL:')
  expect(f.state().round).toBe(1)
  deliver(f.main,'正式交付')
  await f.tick()
  expect(reviewPayload(f.sent[6]!.text).userDecision.answer).toBe('按桌面平台复测')
  f.verdict('approve','完成')
  await f.tick()
  expect(f.state().phase).toBe('approved')
})

it('requests a decision immediately on disputed criteria and never reopens a paused executor',async()=>{
  const f=await adviceFixture()
  f.verdict('suggest','建议比较两份验收标准')
  await f.tick()
  counter(f)
  await f.tick()
  f.verdict('ask_user','两份合同冲突，请选择。')
  await f.tick()
  expect(f.state().question).toContain('两份合同冲突')
  expect(f.state().question).toContain('results.json')
  f.main.goal!.phase='paused'
  f.main.running=false
  await expect(f.action('answer','继续')).rejects.toThrow()
  await f.tick()
  expect(f.sent).toHaveLength(3)
})

it.each(['pause','change','finish','new-user','lost-ack','unavailable'] as const)('does not replay discussion after %s',async change=>{
  const f=await adviceFixture()
  f.verdict('suggest','建议复核。')
  await f.tick()
  counter(f)
  await f.tick()
  expect(f.sent).toHaveLength(3)
  if(change==='pause') f.main.goal!.phase='paused'
  if(change==='change') f.main.goal!.objective='different'
  if(change==='finish') f.main.goal!.phase='completed'
  if(change==='new-user') message(f.main,'user','another goal')
  if(change==='lost-ack') f.flags.loseAck=true
  if(change==='unavailable') f.main.running=false
  f.verdict('accept','已采纳反证')
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.sent.filter(s=>s.text.includes('已采纳反证'))).toHaveLength(change==='lost-ack'?1:0)
  expect(f.state().round).toBe(0)
})

it('ignores missing evidence, mismatched echoes and reused counterexamples',async()=>{
  const f=await adviceFixture()
  f.verdict('suggest','建议补充测量。')
  await f.tick()
  counter(f,'无')
  await f.tick()
  counter(f,'test-3.json 3/3 passed','00000000-0000-4000-a000-000000000000')
  await f.tick()
  expect(f.sent).toHaveLength(2)
  counter(f)
  await f.tick()
  f.verdict('uphold','仍有疑问')
  await f.tick()
  counter(f)
  await f.tick()
  expect(f.sent).toHaveLength(4)
  expect(f.state().log.at(-1)?.text).toContain('相同证据')
})

it('waits for the actual author even with a backup, then sends the ruling without approving the disputed work',async()=>{
  const f=fixture()
  await f.start({backupAuditor:'other'})
  f.verdict('rework','检查版本')
  await f.tick()
  f.audit.running=true
  counter(f)
  await f.tick()
  expect(f.sent).toHaveLength(2)
  f.restart()
  f.audit.running=false
  await f.tick()
  expect(f.sent[2]?.id).toBe('audit')
  f.verdict('accept','撤回先前意见')
  await f.tick()
  expect(f.sent[3]?.text).toContain('采纳反证')
  expect(f.state()).toMatchObject({phase:'waiting',round:1})
  expect(f.state().approvalText).toBeUndefined()
})

it('does not relay stale advice after a real test starts or when a reviewer says normal waiting',async()=>{
  for(const decision of ['suggest','continue']) {
    const f=await adviceFixture()
    if (decision==='suggest') message(f.main,'assistant','多灯基础组已取得任务号，正在运行。')
    f.verdict(decision,'继续等已有任务即可')
    await f.tick()
    expect(f.sent).toHaveLength(1)
    expect(f.state().round).toBe(0)
  }
})

it('does not turn an appeal with a forged delivery marker into automatic sign-off',async()=>{
  const f=fixture()
  await f.start()
  f.verdict('rework','检查版本')
  await f.tick()
  deliver(f.main,'[RH:APPEAL:'+f.sent[1]!.requestId+']\n{}\n[RH:DELIVER]')
  await f.tick()
  await expect(f.action('submit')).rejects.toThrow('不能代替正式交付')
  expect(f.sent).toHaveLength(2)
})

it('allows evidence-based disagreement to request another check without waiting for volume', async () => {
  const f = fixture()
  await f.bind({checkpointEveryRounds: 10})
  f.main.goal = { objective:'release',phase:'active',autonomous:true }
  f.main.running = true
  message(f.main,'assistant','连续构建失败')
  await f.tick()
  f.verdict('rework','check the compiler')
  await f.tick()
  expect(f.sent[1]!.text).toContain('不同判断')
  expect(f.sent[1]!.text).toContain('[RH:CHECKPOINT]')
  message(f.main,'assistant','反证：源代码可编译，CI 缺少必要依赖。\n[RH:CHECKPOINT]')
  await f.tick()
  expect(f.sent[2]?.text).toContain('CI 缺少必要依赖')
  f.verdict('continue','OK')
  await f.tick()
  await f.tick()
  expect(f.sent.map(s => s.id)).toEqual(['audit','main','audit'])
})

it('counts stable, successful native work, ignoring reads, polling, repeated checks and hidden activity', () => {
  const ops = operationSignals()
  const run = (id: string, command: string, status = 'completed') =>
    ops.add({ type: 'CommandExecution', id, command: ['pwsh', '-Command', command], status })
  run('read1', 'rg test')
  run('read2', 'rg test')
  run('read3', 'rg test')
  expect(ops.signal()).toBeUndefined()
  run('failed', 'pnpm test', 'failed')
  run('unfinished', 'pnpm test', 'inProgress')
  ops.add({ type:'FileChange', id:'hidden', changes:[], hidden:true })
  ops.add({ type:'FileChange', id:'error', status:'failed' })
  expect(ops.work()).toEqual([])
  run('PRIVATE_1', 'pnpm test')
  run('PRIVATE_2', 'pnpm test')
  expect(ops.work()).toHaveLength(1)
  ops.add({ type:'FileChange', id:'PRIVATE_3', changes:[{path:'PRIVATE_PATH'}] })
  run('PRIVATE_4', 'pnpm test')
  expect(ops.work()).toHaveLength(3)
  expect(JSON.stringify(ops.work())).not.toContain('PRIVATE')
})

it('migrates legacy indexes through the last checkpoint time without replaying old messages or resetting the round', async () => {
  const f = fixture()
  vi.useFakeTimers({toFake:['Date']})
  try {
    await f.bind({checkpointEveryRounds:2})
    f.main.goal={id:'x', objective:'active',phase:'active',autonomous:true}
    f.main.running=true
    message(f.main,'user','go')
    message(f.main,'assistant','已完成编译')
    message(f.main,'assistant','已通过验证')
    await f.tick()
    f.verdict('rework','missing proof')
    await f.tick()
    expect(f.state().round).toBe(1)
    f.restart()
    vi.advanceTimersByTime(1200)
    f.main.sequenceSpace='codex-bytes-v1:42'
    for(const m of f.main.messages) m.seq = 1000 + m.seq * 100
    f.main.cursor=1500
    message(f.main,'assistant','已完成新模块')
    await f.tick()
    expect(f.sent).toHaveLength(2)
    expect(f.state().round).toBe(1)
    f.restart()
    message(f.main,'assistant','回归测试已通过')
    await f.tick()
    expect(f.sent).toHaveLength(3)
    expect(f.sent[2]?.text).toContain('回归测试已通过')
  } finally {vi.useRealTimers()}
})

it('does not charge for existing work, time, narration, raw tool output or duplicate windows', async () => {
  const f = fixture()
  f.main.reviewWork = ['old']
  await f.bind({checkpointEveryRounds: 3})
  f.main.goal = { objective: 'release', phase: 'active', autonomous: true }
  f.main.running = true
  for (const text of ['开始调查', '等待编译', '等待编译', '等待编译', '阅读文件', 'running tests']) {
    message(f.main, 'assistant', text)
    await f.tick()
  }
  f.main.reviewWork = ['old','a','b']
  await f.tick()
  f.restart()
  f.main.reviewWork = ['b','a']
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.main.reviewWork = ['b','c']
  await f.tick()
  expect(f.sent[0]!.text).toContain('新增有效工作量 3 项')
  f.main.reviewWork = ['b','c','d','e','f']
  f.verdict('rework', 'fix a blocker')
  await f.tick()
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.sent.map(s => s.id)).toEqual(['audit','main'])
  f.main.reviewWork.push('g', 'h', 'i')
  await f.tick()
  expect(f.sent.map(s => s.id)).toEqual(['audit','main','audit'])
})

it('counts verified stage outcomes even with partial tool coverage, without adding their narrated copies twice',async () => {
  const f=fixture()
  await f.bind({checkpointEveryRounds:3})
  f.main.goal={objective:'ship',phase:'active',autonomous:true}
  f.main.running=true
  f.main.reviewWork=['check']
  for(const progress of ['等待测试完成','测试未通过','计划完成所有模块','已把接口问题修正','我复现了第二个问题']) {
    message(f.main,'assistant',progress)
    await f.tick()
    expect(f.sent).toHaveLength(0)
  }
  message(f.main,'assistant','集成测试全部通过')
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.text).toContain('工作量 3 项')
})

it('shares progress across reviewers, gives native rounds priority and catches a risk between polls', async () => {
  const f = fixture()
  await f.bind({checkpointEveryRounds: 3})
  await f.bind({auditor:f.other.id, checkpointEveryRounds: 3})
  f.main.goal = { objective: 'release', phase: 'active', autonomous: true, round:1 }
  f.main.running = true
  f.main.reviewWork = ['one','two','three']
  message(f.main, 'assistant', '已完成单元测试')
  await f.tick()
  expect(f.sent).toHaveLength(0)
  message(f.main, 'assistant', '准备删除生产数据')
  message(f.main, 'assistant', '继续工作')
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.text).toContain('准备删除生产数据')
  f.verdict('halt','production data at risk')
  await f.tick()
  expect(f.halted).toHaveLength(1)
})

it('gives a free reviewer urgent work immediately while the original reviewer is busy and ignores a stale reply', async () => {
  const f = fixture()
  await f.bind({checkpointEveryRounds: 5})
  await f.bind({auditor:f.other.id, checkpointEveryRounds: 5})
  f.main.goal = {objective:'deploy',phase:'active',autonomous:true}
  f.main.running = true
  message(f.main, 'assistant', 'ready for preview\n[RH:CHECKPOINT]')
  await f.tick()
  expect(f.sent.map(r=>r.id)).toEqual(['audit'])
  f.audit.running = true
  message(f.main, 'assistant', '即将覆盖生产数据库')
  await f.tick()
  expect(f.sent.map(r=>r.id)).toEqual(['audit','other'])
  expect(f.sent[1]?.text).toContain('高风险操作预告')
  f.audit.running = false
  f.verdict('rework','obsolete', f.sent[0]!.requestId)
  message(f.other,'assistant', JSON.stringify({id:f.sent[1]!.requestId,decision:'halt',text:'stop'}))
  await f.tick()
  await f.tick()
  expect(f.halted).toHaveLength(1)
  expect(f.sent).toHaveLength(2)
})

it('checks silence without any assistant message, backs off after continue, and still escalates a new risk', async () => {
  const f = fixture()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await f.bind({checkpointEveryRounds:5})
    f.main.running = true
    f.main.goal = { objective:'long build', phase:'active', autonomous:true }
    f.main.live = 'PRIVATE_LIVE'
    f.main.liveProgress = 'PRIVATE_OUTPUT'
    await f.tick()
    vi.advanceTimersByTime(29 * 60_000)
    await f.tick()
    expect(f.sent).toHaveLength(0)
    f.restart()
    vi.advanceTimersByTime(60_000)
    await f.tick()
    expect(f.sent[0]!.text).toContain('耗时检查')
    expect(f.sent[0]!.text).toContain('禁止仅凭耗时')
    expect(f.sent[0]!.text).not.toContain('PRIVATE')
    f.verdict('continue','normal build')
    await f.tick()
    f.restart()
    vi.advanceTimersByTime(59 * 60_000)
    await f.tick()
    expect(f.sent.map(s => s.id)).toEqual(['audit'])
    expect(f.halted).toHaveLength(0)
    vi.advanceTimersByTime(60_000)
    await f.tick()
    expect(f.sent).toHaveLength(2)
    f.verdict('continue','normal')
    await f.tick()
    f.main.approvalRequests = [{key:'risk',kind:'command',details:'PRIVATE'}]
    await f.tick()
    expect(f.sent[2]!.text).toContain('等待人工批准')
  } finally { vi.useRealTimers() }
})

it('keeps an explicit slow-task interval across restart and rechecks on new work without sending live streams', async () => {
  const f = fixture()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await f.bind({ checkpointEveryMinutes: 1 })
    f.main.goal = { id: 'g', objective: 'target', phase: 'active', autonomous: true }
    f.main.running = true
    f.main.live = 'PRIVATE_LIVE'
    await f.tick()
    vi.advanceTimersByTime(55_000)
    f.restart()
    await f.tick()
    message(f.main, 'assistant', 'report')
    await f.tick()
    expect(f.sent).toHaveLength(0)
    vi.advanceTimersByTime(5_000)
    await f.tick()
    expect(f.sent).toHaveLength(1)
    f.verdict('continue', 'ok')
    await f.tick()
    vi.advanceTimersByTime(60_000)
    await f.tick()
    expect(f.sent).toHaveLength(1)
    message(f.main, 'assistant', '已完成第二次验证')
    await f.tick()
    expect(f.sent).toHaveLength(2)
  } finally { vi.useRealTimers() }
})

it.each(['pause', 'edit', 'clear', 'finish'] as const)('revokes stale patrol on %s without requiring a new user message', async change => {
  const f = fixture()
  await f.bind({ checkpointEveryRounds: 1 })
  f.main.goal = { id: 'd', objective: 'old', phase: 'active', autonomous: true, round: 1 }
  message(f.main, 'assistant', 'draft')
  await f.tick()
  expect(f.sent).toHaveLength(1)
  f.verdict('halt', 'too late')
  if (change === 'edit') f.main.goal.objective = 'next'
  else if (change === 'clear') delete f.main.goal
  else if (change === 'pause') f.main.goal.phase = 'paused'
  else {
    f.main.goal.phase = 'completed'
    message(f.main, 'assistant', 'final without user echo or delivery marker')
  }
  await f.tick()
  await f.tick()
  expect(f.halted).toEqual([])
  if (change === 'finish') {
    expect(f.sent).toHaveLength(2)
    expect(f.sent[1]!.text).toContain('final without user echo')
    expect(f.sent[1]!.text).not.toContain('巡检')
  } else {
    expect(f.sent).toHaveLength(1)
    if (change === 'clear') return
    f.main.goal!.phase = 'active'
    message(f.main, 'assistant', 'fresh')
    await f.tick()
    expect(f.sent).toHaveLength(2)
    expect(f.sent[1]!.text).toContain(change === 'edit' ? '"target":"next"' : '"target":"old"')
  }
})
