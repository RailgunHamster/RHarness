import type { ReviewIssue } from './federation-types.ts'
import { acceptanceChange, confirmedFailure, describesFailureMode } from './federation-review.ts'

export type IssueSeed = Pick<ReviewIssue, 'kind' | 'text' | 'subject'>
// Keep the original identifier. Two criteria on the same line are not a single finding.
const codePattern = /(?<![a-zA-Z0-9_])(?:[A-Z]{1,6}-?\d{2,6})(?![a-zA-Z0-9_])/g
const failed = /失败|未通过|不通过|不达标|未达标|不合格|仍超时|仍超标|反例|仍阻止放行|未关闭|未解决|未修复|仍有差异|保留原判定|\bfail(?:ed|ure)?\b/i
const pending = /未执行|未跑|尚未实测|未实测|未测|未取得硬件锁|仍等|仍待|待复测|未复测|无法实测|\bnot[_ -](?:run|tested)\b/i
const passed = /已达标|符合要求|满足要求|已修复|已恢复|已解决|已验证|通过|已复核|一致|成功|退出(?:码)?(?:为|是)?\s*0|\b(?:pass(?:ed)?|verified|fixed|restored|resolved|exit 0)\b/i
const unresolved = /未通过|不通过|没有通过|无法验证|未成功|不一致|尚未|仍有|未完成|无关|计划|准备|将会|未修复|仅通过|部分通过|未达标|不达标|不符合|未满足|仍超时|失败|反例|\b(?:not|never|pending|failed|failing|will|partial)\b/i

function codes(s: string) {
  return [...new Set(s.match(codePattern) ?? [])]
}

function clean(s: string) {
  return s.replace(/(?:\b0|零)\s*(?:个)?(?:失败|failed|failures?)|(?:无|没有)失败/gi,'').trim()
}

// Prefer a named test group over an anonymous "not run". Do not invent a
// blocker from e.g. "31 other items incomplete" or a normal wait notification.
function groupName(line: string) {
  const s = line.replace(/[*`]/g,'')
  const named = s.match(/(?:^|[，,：:\s]|(?:\d+\s*组))([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_-]{1,14}?)(?:回放|画面|场景|用例|套件|测试组|实测)(?=预检|仍|尚|均|未|待|的|已|在|[，,：:\s]|$)/u)?.[1]
  const english = s.match(/(?:^|\s)([A-Za-z][\w-]{1,40})\s+(?:suite|replay|scenarios?)\b/i)?.[1]
  const name = (named ?? english)?.replace(/^(?:以及|另有|其中|当前|本轮|本次|新的?|已有|已完成|待测|其他|其余|全部)+/,'')
  return name && !/^(?:执行|验证|组新?|所有|部分|实际|剩余|设备|完整|正常|真实|同版|新|相关|逐项)$/.test(name) ? name : undefined
}

export function issueSeeds(text: string, mode: 'public' | 'legacy' | 'finding' = 'public'): IssueSeed[] {
  const seeds = new Map<string, IssueSeed>()
  const put = (kind: ReviewIssue['kind'], body: string, subject?: string) => {
    const key = subject ?? kind + ':' + body
    if (!seeds.has(key)) seeds.set(key, {kind, text:body.trim().slice(0,600), ...(subject ? {subject} : {})})
  }
  const lines = text.slice(0,32000).split(/[\n。！？；;]+|\.\s+/).map(s=>s.trim()).filter(Boolean)
  let precedingGroup: string | undefined
  for (const line of lines) {
    if (describesFailureMode(line)) continue
    const status = clean(line)
    const identifiers = codes(line)
    const named = groupName(line)
    const group = named ?? (/\d+\s*组.{0,12}(?:画面|测试|场景)/.test(line) ? precedingGroup : undefined)
    precedingGroup = named
    const unfinished = pending.test(status)
    const bad = failed.test(status)
    const criteria = acceptanceChange(line)
    if (identifiers.length && (bad || unfinished || criteria || mode !== 'public')) {
      // Split at the next identifier, not the comma inside e.g. 5,636 ms.
      const positions = [...line.matchAll(codePattern)]
      for (const [index, match] of positions.entries()) {
        const id = match[0]
        const part = line.slice(match.index, positions[index+1]?.index)
          .split(/(?:[，,;]\s*(?:以及|另有|同时|此外)|\s+and\s+)/)[0]!
          .replace(/[，,、与和及\s]+$/, '')
        if (passed.test(part) && !failed.test(part) && !pending.test(part) && !acceptanceChange(part)) continue
        const detail = part.trim()
        const local = failed.test(detail) || pending.test(detail) || criteria
        const body = identifiers.length === 1 && !group ? line : local ? detail : detail + (bad ? '（未通过）' : '（待复核）')
        put(mode === 'finding' ? 'finding' : criteria ? 'criteria' : pending.test(part) || (!bad && unfinished) ? 'unverified' : 'failure', body, id)
      }
    }
    if (group && (unfinished || bad) && (!identifiers.length || line.includes('组'))) {
      const detail = line.split(/[，,]/).find(s => s.includes(group) && (pending.test(s) || failed.test(s)))
      put(unfinished ? 'unverified' : 'failure', detail || line, group)
    }
    if (identifiers.length || group && (unfinished || bad)) continue
    if (mode === 'legacy') continue
    if (mode === 'finding') {
      if (!codes(text).length || bad || unfinished || criteria) put('finding', line)
    }
    else if (criteria) put('criteria', line)
    else if (confirmedFailure(line) && !/保留原失败判定|保留原失败记录/.test(line)) put('failure', line)
  }
  // Condition and justification sometimes span sentences. Keep the context
  // of a single change without merging independent named findings.
  if (mode === 'public' && ![...seeds.values()].some(i => i.subject) && acceptanceChange(text)) {
    if (seeds.size <= 1) return [{kind:'criteria', text:text.trim().slice(0,600)}]
  }
  return [...seeds.values()]
}

export function matchingProof(issue: ReviewIssue, quote: string, issues: ReviewIssue[]) {
  if (quote.length < 8 || quote.length > 600 || issue.text.includes(quote) ||
      !passed.test(quote) || unresolved.test(clean(quote)) || pending.test(quote)) return false
  if (issue.subject) {
    if (!quote.includes(issue.subject) || issues.some(i => i.id !== issue.id && i.subject && quote.includes(i.subject))) return false
    if (codes(quote).some(id => id !== issue.subject)) return false
    // Passing a prerequisite is not evidence that the actual test ran.
    const prerequisite = quote.match(/(预检|验包|编译|排队|提交|签名)(?:检查|验证)?\s*(?:已|全部|均|都)?(?:通过|成功)|\b(preflight|precheck|queued|packaging)\b/i)
    if (prerequisite && (issue.kind === 'unverified' || !issue.text.includes(prerequisite[1] ?? prerequisite[2]!))) return false
    if (!/(?:通过|达标|符合|满足|一致|验收成功|\b(?:passed|verified|resolved)\b)/i.test(quote)) return false
  }
  return issue.kind !== 'criteria' || /测试|用例|断言|验收|阈值|门槛|容差|守恒|逐条|逐路径|逐项|等效|回归|tests?|assert|criteria|threshold|tolerance|equivalent/i.test(quote)
}
