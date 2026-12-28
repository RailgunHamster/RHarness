import type { NativeMessage, ReviewIssue } from './federation-types.ts'
import { findingKey } from './federation-review.ts'

// A live invitation belongs to one executor, reviewer and goal in the binding.
// Only a public reply to an echoed message can spend it.
export interface Invitation {
  id: string
  after: number
  reviewer: string
  opinion: string
  checkpoint: boolean
  seen: string[]
}
export interface Appeal {
  invitation: Invitation
  reason: string
  evidence: string
  seq: number
}

export const appealLine = /^\[RH:APPEAL:([a-f0-9-]{36})\]\r?\n([^\n]+)$/i
export const appealHint = (id: string) =>
  '如不同意，可保留有依据的方案，单独公开回复以下两行申请复议。只填争议点和可核对的文件位置、实测数据或回执摘要，不贴私聊、密钥或原始日志。复议不算交付。\n' +
  '[RH:APPEAL:' + id + ']\n{"reason":"具体分歧","evidence":"证据位置和实际结果"}'

export function readAppeal(invitation: Invitation, messages: NativeMessage[]): Appeal | undefined {
  const origin = messages.findLast(m => m.role === 'user')
  if (!origin || origin.seq <= invitation.after || (origin.requestId && origin.requestId !== invitation.id) ||
      !['REWORK','DISCUSS'].some(kind => origin.text.startsWith('[RH:' + kind + ':' + invitation.id + ']\n'))) return
  const reply = messages.findLast(m => m.seq > origin.seq && m.role === 'assistant' && !m.cliEnd &&
    m.turn === origin.turn && appealLine.test(m.text.trim()))
  if (!reply || reply.text.length > 4000) return
  const match = appealLine.exec(reply.text.trim())!
  if (match[1] !== invitation.id) return
  try {
    const data = JSON.parse(match[2]!)
    if (!data || Object.keys(data).length !== 2 || typeof data.reason !== 'string' || typeof data.evidence !== 'string') return
    const reason = data.reason.trim(), evidence = data.evidence.trim()
    if (reason.length < 2 || reason.length > 800 || evidence.length < 8 || evidence.length > 2000 ||
        reason === evidence || evidence === '证据位置和实际结果' || /\[RH:/i.test(reason + evidence)) return
    return { invitation, reason, evidence, seq: reply.seq }
  } catch { return }
}

export interface VerificationGap {
  id: string
  subject: string
  first: string
  second?: string
  checked?: boolean
  inProgress?: boolean
}

function outcome(text: string) {
  const exit = /(?:退出(?:码)?|exit(?: code)?)\s*[=:：]?\s*(\d+)/i.exec(text)
  if (exit) return 'exit:' + exit[1]
  if (/QUEUE_FAILED/.test(text)) return 'queue'
  if (/预检|preflight/i.test(text)) return 'preflight'
  if (/离线|模拟|offline/i.test(text)) return 'offline'
  if (/输入|脚本|验包/.test(text)) return 'inputs'
  return 'not_run'
}

// Count distinct, explicit outcomes for the same item. A timer, a busy device
// or an ongoing build alone is never evidence that the work has stalled.
export function observeVerification(gaps: VerificationGap[], issues: ReviewIssue[], text: string) {
  const keep = gaps.filter(g => issues.some(i => i.id === g.id))
  for (const issue of issues) {
    const name = issue.subject
    if (!name || !text.includes(name)) continue
    const start = text.indexOf(name)
    const section = text.slice(Math.max(0,start-48,text.lastIndexOf('\n',start)+1),start+300).split(/\n\s*\n/)[0]!
    const blocked = /not[_ -]run|未取得(?:任务|硬件|设备)|未能启动|未请求.*票据|未实测|没有请求.*票据|没渲染|未绘制|未运行|未开始|均未启动|没开始|QUEUE_FAILED/i.test(section)
    const offline = /(?:离线|静态|验包|预检|输入|脚本|模拟|offline|preflight).{0,32}(?:已完成|已固定|已生成|通过|退出|已验|已核对|完成了|completed|passed)/i.test(section)
    const gap = keep.find(g=>g.id===issue.id)
    if (!blocked && /(?:已启动|已取得任务号|已提交|已开始|正在运行|开始了预检|started|submitted)/i.test(section)) {
      if (gap) gap.inProgress = true
      continue
    }
    if (!blocked && /(?:实测|实机|真机|绘制|回放|设备验证|on.device).{0,35}(?:通过|完成|失败|已产出|passed|failed)/i.test(section)) {
      if (gap) keep.splice(keep.indexOf(gap),1)
      continue
    }
    if (!blocked && !(offline && /未测|未出|仍待|还没|未执行|未跑|仍失败|仍超时|待实测/.test(section))) continue
    const summary = section.trim().slice(0,270)
    if (!gap) keep.push({id:issue.id,subject:name,first:summary})
    else if (!gap.checked && findingKey(gap.first) !== findingKey(summary)) {
      // A stage summary can paraphrase the very same attempt. Require an
      // intervening start, a new outcome, or an explicit subsequent attempt.
      if (gap.inProgress || outcome(gap.first) !== outcome(summary) ||
          /第[二三四五六七八九十2-9]\s*次|再次|又一次|新一轮|重试后|重新预检|\b(?:again|retry|second attempt)\b/i.test(summary)) {
        gap.second = summary
        delete gap.inProgress
      }
    }
  }
  return keep
}
