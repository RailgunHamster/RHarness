import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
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

type ActivityEntry = {
  size: number; mtime: number; ino: number; birth: number; resumeAt: number; status?: Status
}

/** Desktop-owned threads appear as notLoaded in another app-server. A single
 * turn can span tens of MB, including when this process has just restarted.
 * Scan backwards asynchronously until a real boundary, not a fixed window. */
export class RolloutStatus {
  private cache = new Map<string, ActivityEntry>()
  retain(paths: Set<string>) {
    for (const path of this.cache.keys()) if (!paths.has(path)) this.cache.delete(path)
  }
  async get(path?: string | null): Promise<Status | undefined> {
    if (!path) return
    try {
      const info = await stat(path)
      if (!info.isFile() || !info.size) {
        this.cache.delete(path)
        return
      }
      const prev = this.cache.get(path)
      const same = prev && prev.ino === info.ino && prev.birth === info.birthtimeMs
      if (same && prev.mtime === info.mtimeMs && prev.size === info.size) return prev.status
      const appended = same && prev.size < info.size ? prev : undefined
      const floor = appended?.resumeAt ?? 0
      const fd = await open(path, 'r')
      let status: Status | undefined
      let resumeAt: number | undefined
      try {
        let end = info.size
        const buf = Buffer.allocUnsafe(Math.min(64 * 1024, end - floor))
        const fragments: string[] = []
        let partialBytes = 0
        const maxEvent = 2 * 1024 * 1024
        while (end > floor && !status) {
          const length = Math.min(end - floor, buf.length)
          end -= length
          const { bytesRead } = await fd.read(buf, 0, length, end)
          if (bytesRead !== length) return // file truncated mid-read
          const chunk = buf.toString('latin1', 0, length)
          // Re-read an unfinished final record after the writer appends to it.
          const newline = chunk.lastIndexOf('\n')
          if (newline >= 0) resumeAt ??= end + newline + 1
          const lines = chunk.split('\n')
          for (let i = lines.length - 1; i >= 0; i--) {
            let line = lines[i]!
            if (i === 0 && end > floor) {
              partialBytes += line.length
              if (partialBytes <= maxEvent) fragments.push(line)
              break
            }
            if (partialBytes) {
              // Never reconstruct giant tool outputs or base64 attachments.
              if (partialBytes + line.length <= maxEvent && /event_msg/.test(line + (fragments.at(-1) ?? ''))) {
                line += fragments.reverse().join('')
              } else line = ''
              fragments.length = partialBytes = 0
            }
            if (!/task_started|task_complete|turn_(started|aborted|complete|interrupted|failed)/.test(line)) continue
            try {
              const row = JSON.parse(line)
              if (row.type === 'event_msg') status = boundary(row.payload?.type)
              if (status) break
            } catch { /* partial final record */ }
          }
        }
        status ??= appended?.status
      } finally { await fd.close() }
      if (this.cache.get(path) === prev) this.cache.set(path, {
        size: info.size, mtime: info.mtimeMs, ino: info.ino, birth: info.birthtimeMs,
        resumeAt: resumeAt ?? floor, status,
      })
      return status
    } catch { this.cache.delete(path); return }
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
