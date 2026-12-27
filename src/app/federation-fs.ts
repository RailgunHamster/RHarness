/** Cross-platform local directory browser, file listing & upload store used by Federation for both local and remote devices. */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize, parse, resolve } from 'node:path'

export type DeviceFileKind = 'image' | 'video' | 'audio' | 'doc' | 'file'

export interface DirectoryEntry {
  name: string
  path: string
  isGitRepo?: boolean
  hidden?: boolean
}

export interface DeviceFileEntry {
  name: string
  path: string
  kind: DeviceFileKind
  size: number
  mtimeMs: number
  ext: string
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
  files?: DeviceFileEntry[]
  error?: string
}

export interface SavedUploadedFile {
  path: string
  name: string
  size: number
  kind: DeviceFileKind
  ext: string
}

export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp', '.avif', '.ico'])
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mkv', '.3gp'])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac'])
const DOC_EXTS = new Set([
  '.md', '.markdown', '.pdf', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.log',
  '.html', '.xml', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
])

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

export function isSensitiveFileName(name: string): boolean {
  const lower = basename(name.replaceAll('\\', '/')).toLowerCase()
  return (
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower === '.credentials.yaml' ||
    lower === 'id_rsa' ||
    lower === 'id_ed25519' ||
    lower === 'ntuser.dat' ||
    lower === 'passwd' ||
    lower === 'shadow' ||
    /\.(?:pem|key|p12|pfx|token|sqlite|sqlite-wal|sqlite-shm|db)$/i.test(lower)
  )
}

export function classifyDeviceFileKind(filename: string): DeviceFileKind {
  const ext = extname(filename).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VIDEO_EXTS.has(ext)) return 'video'
  if (AUDIO_EXTS.has(ext)) return 'audio'
  if (DOC_EXTS.has(ext)) return 'doc'
  return 'file'
}

function sanitizeUploadName(originalName: string): string {
  const rawBase = basename(originalName.replaceAll('\\', '/')).trim()
  // Strip control characters and filesystem-reserved chars
  let cleaned = rawBase.replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') cleaned = 'upload.bin'
  if (cleaned.length > 120) {
    const ext = extname(cleaned)
    const stem = cleaned.slice(0, Math.max(1, 120 - ext.length))
    cleaned = `${stem}${ext}`
  }
  return cleaned
}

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

/** Lists subdirectories (and optionally classified files) at `rawPath` for cross-machine Web GUI selection. */
export function listDeviceDirectories(
  rawPath?: string,
  opts: { showHidden?: boolean; extraQuickPaths?: string[]; includeFiles?: boolean } = {},
): DirectoryListing {
  const plat = platform()
  const roots = detectRoots()
  const quickPaths = buildQuickPaths(opts.extraQuickPaths)
  const showHidden = Boolean(opts.showHidden)
  const includeFiles = Boolean(opts.includeFiles)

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
  const files: DeviceFileEntry[] = []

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
        ...(includeFiles ? { files: [] } : {}),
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
      let isFile = item.isFile()
      let fileStat: ReturnType<typeof statSync> | undefined
      if (!isDir && item.isSymbolicLink()) {
        try {
          fileStat = statSync(fullPath)
          isDir = fileStat.isDirectory()
          isFile = fileStat.isFile()
        } catch {
          isDir = false
          isFile = false
        }
      }
      if (isDir) {
        let isGitRepo = false
        try { isGitRepo = existsSync(join(fullPath, '.git')) } catch {}
        entries.push({
          name,
          path: fullPath,
          ...(isGitRepo ? { isGitRepo: true } : {}),
          ...(hidden ? { hidden: true } : {}),
        })
      } else if (includeFiles && isFile) {
        if (isSensitiveFileName(name)) continue
        try {
          const st = fileStat ?? statSync(fullPath)
          files.push({
            name,
            path: fullPath,
            kind: classifyDeviceFileKind(name),
            size: Number(st.size),
            mtimeMs: Number(st.mtimeMs),
            ext: extname(name).toLowerCase(),
            ...(hidden ? { hidden: true } : {}),
          })
        } catch {}
      }
    }
    entries.sort((a, b) => {
      if (Boolean(a.isGitRepo) !== Boolean(b.isGitRepo)) return a.isGitRepo ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
    })
    if (includeFiles) {
      files.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
    }
    return {
      platform: plat,
      path: resolved,
      parent: parentOf(resolved),
      roots,
      quickPaths,
      entries: entries.slice(0, 400),
      ...(includeFiles ? { files: files.slice(0, 300) } : {}),
    }
  } catch (err) {
    return {
      platform: plat,
      path: resolved,
      parent: parentOf(resolved),
      roots,
      quickPaths,
      entries: [],
      ...(includeFiles ? { files: [] } : {}),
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

// Native image parts are reserved for explicit uploads on the target node. An arbitrary
// path in pasted Markdown or a resource link must not turn into a native file read.
export function isUploadedImage(path: string) {
  return /[\\/]federation-uploads[\\/]\d{4}-\d{2}-\d{2}[\\/][a-f0-9]{8}-[^\\/\r\n]+\.(png|jpe?g|webp|gif)$/i.test(path)
}

export function validateUploadedImages(stateDir: string | undefined, images: string[]) {
  try {
    if (!stateDir || images.length > 12) throw Error()
    const root = realpathSync(join(stateDir, 'federation-uploads'))
    for (const image of images) {
      if (!isAbsolute(image) || !isUploadedImage(image) ||
        dirname(dirname(resolve(image))) !== resolve(stateDir, 'federation-uploads')) throw Error()
      const actual = realpathSync(image)
      if (dirname(dirname(actual)) !== root || !isUploadedImage(actual) || !statSync(actual).isFile()) throw Error()
    }
  } catch { throw Error('截图已失效或不在当前会话节点的上传目录，请重新粘贴') }
}

/** Saves an uploaded desktop/mobile resource file safely into `targetDir` or `<stateDir>/federation-uploads/YYYY-MM-DD`. */
export function saveUploadedDeviceFile(
  stateDir: string,
  originalName: string,
  bytes: Buffer,
  targetDir?: string,
): SavedUploadedFile {
  if (!bytes || bytes.length === 0) throw new Error('上传文件为空')
  if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('上传文件超过 32 MB 限制')
  const safeName = sanitizeUploadName(originalName)
  if (isSensitiveFileName(safeName)) throw new Error('不允许上传敏感配置文件或密钥文件')

  const shortId = randomUUID().slice(0, 8)
  const ext = extname(safeName).toLowerCase()
  const stem = safeName.slice(0, safeName.length - ext.length) || 'upload'

  let destDir: string
  let destFileName: string
  const requestedDir = targetDir?.trim()
  if (requestedDir && isAbsolute(requestedDir) && existsSync(requestedDir) && statSync(requestedDir).isDirectory()) {
    destDir = normalize(requestedDir)
    destFileName = safeName
    if (existsSync(join(destDir, destFileName))) {
      destFileName = `${stem}-${shortId}${ext}`
    }
  } else {
    const day = new Date().toISOString().slice(0, 10)
    destDir = join(stateDir, 'federation-uploads', day)
    mkdirSync(destDir, { recursive: true })
    destFileName = `${shortId}-${safeName}`
  }

  const destPath = join(destDir, destFileName)
  const tmpPath = `${destPath}.${process.pid}.${shortId}.tmp`
  try {
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, destPath)
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch {}
    throw err
  }
  return {
    path: destPath,
    name: destFileName,
    size: bytes.length,
    kind: classifyDeviceFileKind(destFileName),
    ext,
  }
}
