/** Cross-platform local directory browser & folder creator used by Federation for both local and remote devices. */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, parse, resolve } from 'node:path'

export interface DirectoryEntry {
  name: string
  path: string
  isGitRepo?: boolean
  hidden?: boolean
}

export interface DirectoryQuickPath {
  label: string
  path: string
}

export interface DirectoryListing {
  platform: string
  path: string
  parent: string | null
  roots: string[]
  quickPaths: DirectoryQuickPath[]
  entries: DirectoryEntry[]
  error?: string
}

const SKIP_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  'recovery',
  'config.msi',
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  'documents and settings',
])

function detectRoots(): string[] {
  if (platform() === 'win32') {
    const drives: string[] = []
    for (let code = 65; code <= 90; code++) {
      const root = `${String.fromCharCode(code)}:\\`
      try {
        if (existsSync(root)) drives.push(root)
      } catch {}
    }
    return drives.length ? drives : ['C:\\']
  }
  return ['/']
}

function buildQuickPaths(extraPaths: string[] = []): DirectoryQuickPath[] {
  const seen = new Set<string>()
  const out: DirectoryQuickPath[] = []
  const add = (label: string, target: string) => {
    const trimmed = target.trim()
    if (!trimmed) return
    const norm = normalize(trimmed)
    const key = platform() === 'win32' ? norm.toLowerCase() : norm
    if (seen.has(key)) return
    try {
      if (!existsSync(norm) || !statSync(norm).isDirectory()) return
      seen.add(key)
      out.push({ label, path: norm })
    } catch {}
  }

  const home = homedir()
  add('主目录', home)
  add('桌面', join(home, 'Desktop'))
  add('文档', join(home, 'Documents'))
  if (platform() === 'win32') {
    add('D:\\git', 'D:\\git')
    add('C:\\AI', 'C:\\AI')
    add('C:\\git', 'C:\\git')
  } else {
    add('~/git', join(home, 'git'))
    add('~/projects', join(home, 'projects'))
  }
  for (const extra of extraPaths) {
    const cleaned = extra.trim()
    if (!cleaned) continue
    const label = basename(cleaned.replace(/[\\/]+$/, '')) || cleaned
    add(label, cleaned)
    if (out.length >= 14) break
  }
  return out
}

function parentOf(dirPath: string): string | null {
  const norm = normalize(dirPath)
  const parsed = parse(norm)
  if (norm === parsed.root) return null
  const parent = dirname(norm)
  return parent && parent !== norm ? parent : null
}

/** Lists subdirectories at `rawPath` (or the device's home/root when omitted) for cross-machine Web GUI selection. */
export function listDeviceDirectories(
  rawPath?: string,
  opts: { showHidden?: boolean; extraQuickPaths?: string[] } = {},
): DirectoryListing {
  const plat = platform()
  const roots = detectRoots()
  const quickPaths = buildQuickPaths(opts.extraQuickPaths)
  const showHidden = Boolean(opts.showHidden)

  let target = (rawPath ?? '').trim()
  if (!target) {
    target = homedir() || roots[0] || '/'
  } else if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
    target = join(homedir(), target.slice(2))
  } else if (plat === 'win32' && /^[a-zA-Z]:$/.test(target)) {
    target = `${target}\\`
  }

  const resolved = isAbsolute(target) ? normalize(target) : resolve(homedir(), target)
  const entries: DirectoryEntry[] = []

  try {
    const stat = statSync(resolved)
    if (!stat.isDirectory()) {
      return {
        platform: plat,
        path: resolved,
        parent: parentOf(resolved),
        roots,
        quickPaths,
        entries: [],
        error: '目标路径不是文件夹',
      }
    }
    const items = readdirSync(resolved, { withFileTypes: true })
    for (const item of items) {
      const name = item.name
      const lower = name.toLowerCase()
      if (SKIP_NAMES.has(lower)) continue
      const hidden = name.startsWith('.') || name.startsWith('$')
      if (hidden && !showHidden) continue
      const fullPath = join(resolved, name)
      let isDir = item.isDirectory()
      if (!isDir && item.isSymbolicLink()) {
        try { isDir = statSync(fullPath).isDirectory() } catch { isDir = false }
      }
      if (!isDir) continue
      let isGitRepo = false
      try { isGitRepo = existsSync(join(fullPath, '.git')) } catch {}
      entries.push({
        name,
        path: fullPath,
        ...(isGitRepo ? { isGitRepo: true } : {}),
        ...(hidden ? { hidden: true } : {}),
      })
    }
    entries.sort((a, b) => {
      if (Boolean(a.isGitRepo) !== Boolean(b.isGitRepo)) return a.isGitRepo ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
    })
    return {
      platform: plat,
      path: resolved,
      parent: parentOf(resolved),
      roots,
      quickPaths,
      entries: entries.slice(0, 400),
    }
  } catch (err) {
    return {
      platform: plat,
      path: resolved,
      parent: parentOf(resolved),
      roots,
      quickPaths,
      entries: [],
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Creates a single new subdirectory under an existing parent directory. */
export function createDeviceDirectory(parentPath: string, folderName: string): { path: string } {
  const base = parentPath.trim()
  const name = folderName.trim()
  if (!base || !isAbsolute(base)) throw new Error('父目录路径无效')
  if (!name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name)) {
    throw new Error('文件夹名称包含非法字符')
  }
  const target = join(normalize(base), name)
  mkdirSync(target, { recursive: false })
  return { path: target }
}
