import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'

export interface CatalogEffort {
  id: string
  name: string
  description?: string
}

export interface CatalogModel {
  id: string
  name: string
  description?: string
  reasoning?: {
    efforts: CatalogEffort[]
    defaultEffort?: string
  }
}

export interface CatalogGroup {
  id: string
  name: string
  models: CatalogModel[]
}

export function findAntigravity(): string | undefined {
  const override = process.env.RHARNESS_ANTIGRAVITY_COMMAND
  const executable = process.platform === 'win32' ? 'agy.exe' : 'agy'
  const folders = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    folders.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'), join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))
  } else folders.push(join(homedir(), '.local', 'bin'))
  const candidates = override ? [override] : folders.map(dir => join(dir, executable))
  return candidates.find(path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile())
}

export async function discoverAntigravity(): Promise<CatalogGroup | undefined> {
  const command = findAntigravity()
  if (!command) return undefined
  const { stdout: output } = await promisify(execFile)(command, ['models'], { windowsHide: true, timeout: 20_000, encoding: 'utf8' })
  const models = stripVTControlCharacters(output).split(/\r?\n/).flatMap(line => {
    const match = /^([\w][\w./:-]*)(?:\t+| {2,})(.+)$/.exec(line.trim())
    return match ? [{ id: match[1]!, name: match[2]!.trim() }] : []
  })
  if (!models.length) throw new Error('agy models returned no model IDs. Check Antigravity CLI sign-in.')
  return { id: 'antigravity', name: 'Antigravity CLI (agy)', models }
}

/** Locate the local Cursor Agent CLI bundle (`node.exe` + `index.js`) managed by Cursor Desktop. */
export function findCursorAgentBundle(): { nodeExe: string; indexJs: string; version: string } | undefined {
  const roots = [
    process.env.RHARNESS_CURSOR_AGENT_DIR,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'cursor-agent', 'versions') : undefined,
    process.env.APPDATA
      ? join(process.env.APPDATA, 'Cursor', 'User', 'globalStorage', 'anysphere.cursor-agent-worker', 'agent-cli', '.local', 'share', 'cursor-agent', 'versions')
      : undefined,
    join(homedir(), '.local', 'share', 'cursor-agent', 'versions'),
  ].filter((p): p is string => !!p && existsSync(p))

  for (const versionsDir of roots) {
    try {
      const entries = readdirSync(versionsDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => ({ name: e.name, dir: join(versionsDir, e.name), mtime: statSync(join(versionsDir, e.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      for (const entry of entries) {
        const indexJs = join(entry.dir, 'index.js')
        const nodeExe = join(entry.dir, process.platform === 'win32' ? 'node.exe' : 'node')
        if (existsSync(indexJs)) {
          return {
            nodeExe: existsSync(nodeExe) ? nodeExe : process.execPath,
            indexJs,
            version: entry.name,
          }
        }
      }
    } catch { /* ignore unreadable dir */ }
  }
  return undefined
}

export function cursorEnvironmentToken() {
  return (process.env.GROK_BUILD_API_KEY || process.env.CURSOR_API_KEY || process.env.CURSOR_AUTH_TOKEN)?.trim() || undefined
}

/** Query the local Cursor Agent CLI (`cursor-agent models`) for the account's live model list. */
export async function queryCursorCatalog(token = cursorEnvironmentToken()): Promise<CatalogGroup | undefined> {
  const bundle = findCursorAgentBundle()
  if (!bundle) return undefined

  // A cold Cursor worker can exit or return an empty catalog once after sign-in.
  // Retry once within the original deadline and with the very same account.
  const deadline = Date.now() + 20_000
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = deadline - Date.now()
    if (timeout < 1_000) break
    const out = await promisify(execFile)(bundle.nodeExe, [bundle.indexJs, 'models'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout,
      env: token ? { ...process.env, CURSOR_AUTH_TOKEN: token } : process.env,
    }).then(result => result.stdout, () => '')
    if (!out) continue
    const models: CatalogModel[] = []
    for (const rawLine of stripVTControlCharacters(out).split(/\r?\n/)) {
      const line = rawLine.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
      const match = /^([a-z0-9._-]+)\s+-\s+(.+)$/i.exec(line)
      if (!match) continue
      const [, id, label] = match
      if (!id || !label) continue
      models.push({
        id,
        name: label.replace(/\s*\((?:current|default)(?:, (?:current|default))?\)$/i, '').trim(),
      })
    }
    if (!models.length) continue
    return {
      id: 'cursor',
      name: `Grok Build Agent (本地 CLI ${bundle.version})`,
      models,
    }
  }
  return undefined
}
