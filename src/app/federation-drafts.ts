/** Lightweight atomic JSON persistence for broker-created CLI session drafts (Antigravity, Claude Code, Cursor). */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { NativeMessage } from './federation-types.ts'

/** CLI tools can emit partial text (even a delivery marker) before failing, or exit
 * successfully with an error result. Record both signals before allowing a review. */
export function finishCliTurn(draft: { messages: NativeMessage[]; updatedAt?: number }, result: {
  label: string; turn: number; code: number | null; aborted: boolean
  body: string; progress?: string; failure?: string; stderr?: string
}) {
  const body = result.body.trim()
  const failed = result.code !== 0 || result.failure !== undefined || !body
  const cliEnd = result.aborted ? 'cancelled' : failed ? 'failed' : undefined
  const detail = result.failure?.trim() || result.stderr?.trim() || body ||
    (result.code === 0 ? '未收到有效回复' : `exit ${result.code}`)
  const text = result.aborted ? body || '本轮已停止'
    : failed ? `⚠️ ${result.label} 执行失败：${detail.slice(0, 2000)}` : body
  draft.updatedAt = Date.now()
  draft.messages.push({
    seq: (draft.messages.at(-1)?.seq ?? 0) + 1, role: 'assistant', turn: result.turn,
    at: draft.updatedAt, text, final: !cliEnd, ...(cliEnd ? { cliEnd } : {}),
    ...(result.progress ? { progress: result.progress } : {}),
  })
}

/** Transcript files can contain the partial assistant text but omit the CLI exit status. */
export function cliEndReason(messages: NativeMessage[], draft?: { messages: NativeMessage[] }) {
  const last = messages.at(-1)
  if (!last) return undefined
  if (last.cliEnd) return last.cliEnd
  const terminal = draft?.messages.at(-1)
  if (terminal?.cliEnd && draft) {
    const before = draft.messages.findLast(m => m.role === 'user')
    const user = messages.findLast(m => m.role === 'user')
    if (before && user && (before.requestId && before.requestId === user.requestId ||
        before.text === user.text && user.at <= terminal.at)) {
      if (last.role === 'assistant') last.final = false
      return terminal.cliEnd
    }
  }
  return last.role === 'assistant' && last.final === false ? 'failed' : 'completed'
}

interface DraftWithTime {
  createdAt?: number
  updatedAt?: number
}

function draftsFilePath(stateDir: string, runtime: string): string {
  const safe = runtime.replace(/[^a-z0-9_-]/gi, '')
  return join(stateDir, `federation-drafts-${safe}.json`)
}

export function loadPersistedDrafts<T extends DraftWithTime>(
  stateDir: string | undefined,
  runtime: string,
): T[] {
  if (!stateDir) return []
  const file = draftsFilePath(stateDir, runtime)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is T => Boolean(item && typeof item === 'object' && 'id' in item))
  } catch {
    return []
  }
}

export function savePersistedDrafts<T extends DraftWithTime>(
  stateDir: string | undefined,
  runtime: string,
  drafts: Iterable<T>,
  maxCount = 200,
): void {
  if (!stateDir) return
  try {
    mkdirSync(stateDir, { recursive: true })
    const list = [...drafts]
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
      .slice(0, maxCount)
    const file = draftsFilePath(stateDir, runtime)
    const tmp = `${file}.tmp`
    const json = JSON.stringify(list, null, 2)
    writeFileSync(tmp, json, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      writeFileSync(file, json, 'utf8')
    }
  } catch {}
}
