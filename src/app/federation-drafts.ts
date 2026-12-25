/** Lightweight atomic JSON persistence for broker-created CLI session drafts (Antigravity, Claude Code, Cursor). */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
