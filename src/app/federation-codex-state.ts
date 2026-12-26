import { closeSync, openSync, readSync, statSync } from 'node:fs'
import type { NativeGoalInfo } from './federation-types.ts'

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
