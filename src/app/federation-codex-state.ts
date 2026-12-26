import { closeSync, openSync, readSync, statSync } from 'node:fs'
import type { NativeGoalInfo, NativeView } from './federation-types.ts'
import { permissionFields } from './federation-permissions.ts'

export interface CodexGoal {
  threadId: string
  objective: string
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete'
  createdAt: number
  updatedAt: number
  tokenBudget?: number | null
  tokensUsed?: number
  timeUsedSeconds?: number
}

export function projectCodexGoal(goal?: CodexGoal | null): NativeGoalInfo | undefined {
  if (!goal?.objective) return
  return {
    id: goal.threadId + ':' + goal.createdAt, objective: goal.objective,
    phase: goal.status === 'complete' ? 'completed' : goal.status, autonomous: true, source: 'Codex',
    updatedAt: goal.updatedAt < 1e12 ? goal.updatedAt * 1000 : goal.updatedAt,
    tokenBudget: goal.tokenBudget ?? undefined, tokensUsed: goal.tokensUsed, timeUsedSeconds: goal.timeUsedSeconds,
  }
}

type Status = { running: boolean; end?: string }
export function boundary(type: string): Status | undefined {
  if (type === 'task_started' || type === 'turn_started') return { running: true }
  if (type === 'task_complete' || type === 'turn_complete') return { running: false, end: 'completed' }
  if (type === 'turn_aborted' || type === 'turn_interrupted') return { running: false, end: 'aborted' }
  if (type === 'turn_failed') return { running: false, end: 'failed' }
}

/** Another app-server reports Desktop-owned threads as notLoaded. Read lifecycle records
 * backwards, without loading a whole conversation for every sidebar row. */
export class RolloutStatus {
  private cache = new Map<string, { size: number; mtime: number; status?: Status }>()
  get(path?: string | null): Status | undefined {
    if (!path) return
    try {
      const stat = statSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || !stat.size) return
      const prev = this.cache.get(path)
      if (prev && prev.mtime === stat.mtimeMs && prev.size === stat.size) return prev.status
      const fd = openSync(path, 'r')
      let status: Status | undefined
      try {
        let end = stat.size
        const floor = Math.max(0, end - 8 * 1024 * 1024)
        const buf = Buffer.allocUnsafe(Math.min(64 * 1024, end))
        let partial = ''
        while (end > floor && !status) {
          const length = Math.min(end - floor, buf.length)
          end -= length
          const bytes = readSync(fd, buf, 0, length, end)
          const lines = (buf.toString('latin1', 0, bytes) + partial).split('\n')
          partial = end ? (lines.shift() ?? '').slice(0, 4096) : ''
          for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i]!
            if (!/task_started|task_complete|turn_(started|aborted|complete|interrupted|failed)/.test(line)) continue
            try {
              const row = JSON.parse(line)
              if (row.type === 'event_msg') status = boundary(row.payload?.type)
              if (status) break
            } catch { /* partial final record */ }
          }
          if (!status && prev && prev.size < stat.size && end < prev.size && prev.status) status = prev.status
        }
        if (!status && floor > 0 && prev && prev.size < stat.size) status = prev.status
      } finally { closeSync(fd) }
      if (this.cache.size > 256) this.cache.clear()
      this.cache.set(path, { size: stat.size, mtime: stat.mtimeMs, status })
      return status
    } catch { return }
  }
}

type TurnSettings = Pick<NativeView, 'model' | 'effort' | 'permissions'>

// Only project native settings. Never send a turn's instructions, filesystem rules or other context to the browser.
export function codexSettings(row: Record<string, unknown>): TurnSettings {
  const policy = (row.sandbox_policy ?? row.sandbox) as {type?: string} | undefined
  const type = policy?.type
  const sandbox = permissionFields.sandbox.safeParse(type === 'workspaceWrite' ? 'workspace-write'
    : type === 'dangerFullAccess' ? 'danger-full-access' : type === 'readOnly' ? 'read-only' : type).data
  const approvalPolicy = permissionFields.approvalPolicy.safeParse(row.approval_policy ?? row.approvalPolicy).data
  const approvalsReviewer = permissionFields.approvalsReviewer.safeParse(row.approvals_reviewer ?? row.approvalsReviewer).data
  const effort = row.effort ?? row.reasoningEffort
  return {
    ...(typeof row.model === 'string' && row.model ? {model: row.model} : {}),
    ...(typeof effort === 'string' && effort ? {effort} : {}),
    ...(sandbox || approvalPolicy || approvalsReviewer
      ? {permissions: {runtime: 'codex', sandbox, approvalPolicy, approvalsReviewer}} : {}),
  }
}

/** Reads the newest native turn settings from a bounded tail and reuses them across appends. */
export class RolloutSettings {
  private cache = new Map<string, { size: number; mtime: number; settings: TurnSettings }>()
  get(path?: string | null): TurnSettings {
    if (!path) return {}
    try {
      const st = statSync(path)
      const prev = this.cache.get(path)
      if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) return prev.settings
      const fd = openSync(path, 'r')
      let settings: TurnSettings | undefined
      try {
        let end = st.size
        const appended = prev && prev.size < end ? prev : undefined
        const floor = Math.max(0, end - 32 * 1024 * 1024, (appended?.size ?? 0) - 1024 * 1024)
        const buf = Buffer.allocUnsafe(64 * 1024)
        let partial = ''
        while (end > floor && !settings) {
          const length = Math.min(end - floor, buf.length)
          end -= length
          const bytes = readSync(fd, buf, 0, length, end)
          const lines = (buf.toString('latin1', 0, bytes) + partial).split('\n')
          partial = end ? (lines.shift() ?? '').slice(0, 1024 * 1024) : ''
          for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i]!
            if (!line.slice(0, 180).includes('"turn_context"')) continue
            try {
              const row = JSON.parse(Buffer.from(line, 'latin1').toString('utf8'))
              if (row.type !== 'turn_context' || !row.payload) continue
              settings = codexSettings(row.payload)
              break
            } catch { /* Incomplete last line while Codex writes. */ }
          }
        }
        settings ??= appended?.settings ?? {}
      } finally { closeSync(fd) }
      if (this.cache.size >= 128) this.cache.clear()
      this.cache.set(path, { size: st.size, mtime: st.mtimeMs, settings })
      return settings
    } catch { return {} }
  }
}
