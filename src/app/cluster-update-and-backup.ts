/**
 * Cluster Auto-Update (Data-Center-authoritative release distribution + drain-before-restart)
 * and Data-Center Portable Backup / Rolling Snapshot / Import-Export (`@rharness/cluster-ops`).
 *
 * 1. Cluster Auto-Update:
 *    - Any dev workstation builds a compact gzipped JSON envelope containing `git bundle` + compiled
 *      `lib/` files + SHA-256 manifest, and uploads it to the `数据中心` node.
 *    - The `数据中心` node stores `latest.pkg.gz` + `latest.manifest.json` on disk (so offline nodes
 *      catch up automatically when they next boot/reconcile) and broadcasts an update notice to all
 *      online peers.
 *    - Each node downloads & stages the verified files in the background without interrupting active
 *      turns, waits until all Assistant/Eval/Worker/Feishu runs are idle, atomically swaps `lib/`
 *      (and fast-forwards Git when the working tree is clean), then exits with code `75` so its
 *      singleton supervisor (Windows) or `systemd` (`Restart=always`, Linux) respawns it in ~1s.
 *
 * 2. Data-Center Backup & Import/Export:
 *    - Packs all authoritative personal & cluster state (resident addresses, persona & learnings,
 *      memories & milestones, assistant chat + persistence audit trail, model schedules, plugin states,
 *      plus sticker image binaries) into a single `.rhbak.gz` portable archive with SHA-256 integrity.
 *    - Supports automatic rolling snapshots on `数据中心` (retaining the latest 14 snapshots + an
 *      automatic `pre-import` safety snapshot before any restore) and `merge` / `replace` restore modes.
 */
import { createHash, createPublicKey, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  ensureStickerStorageDir,
  mergeAmbientConfigForSync,
  mergePersonaLearningsForSync,
  normalizeAssistantAmbientConfig,
  normalizeAssistantPersonaConfig,
  readStickerFile,
  resolveStickerFilePath,
  type AssistantAmbientConfig,
  type AssistantPersonaConfig,
  type PersonaLearningEntry,
  type StickerRecord,
} from './assistant-persona-and-ambient.ts'
import type { AssistantContextConfig, AssistantStoredMessage } from './claw-assistant.ts'
import {
  DEFAULT_RHARNESS_CONFIG,
  type DataCenterBackupAutoSchema,
  type DataCenterBackupIncludeConfig,
  type DataCenterBackupRetentionConfig,
} from './layered-config.ts'
import type { MemoryEntry, PluginRegistryState } from './memory-plugin.ts'
import type { ModelProfilesConfig } from './model-profiles.ts'
import type { z } from 'zod'

/** Dedicated worker exit code instructing the singleton supervisor (or systemd) to respawn immediately after an update. */
export const UPDATE_RESTART_EXIT_CODE = 75

export const MAX_ROLLING_BACKUPS = 14
export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function collectFilesRecursive(rootDir: string, currentDir = rootDir): { relativePath: string; fullPath: string }[] {
  if (!existsSync(currentDir)) return []
  const out: { relativePath: string; fullPath: string }[] = []
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(rootDir, full))
    } else if (entry.isFile()) {
      out.push({ relativePath: relative(rootDir, full).replaceAll('\\', '/'), fullPath: full })
    }
  }
  return out.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

// ============================================================================
// 1. Cluster Auto-Update Package & Staging
// ============================================================================

export interface ClusterReleaseManifest {
  version: 1
  publisher?: string
  generation?: number
  rollbackOf?: string
  signature?: string
  /** Deterministic composite identifier `<shortCommit>-<libHash8>` — changes on every commit OR rebuild. */
  buildId: string
  commit: string
  shortCommit: string
  subject: string
  builtAt: string
  fileCount: number
  bundleSha256: string
  libHash: string
}

export interface ClusterReleaseEnvelope {
  manifest: ClusterReleaseManifest
  gitBundleB64: string
  libFiles: { relativePath: string; dataB64: string }[]
}

export interface LocalBuildFacts {
  buildId: string
  commit: string
  shortCommit: string
  subject: string
  libHash: string
}

/** Computes the deterministic hash over all compiled files in `<repoDir>/lib`. */
export function computeLibDirectoryHash(libDir: string): { libHash: string; fileCount: number } {
  const files = collectFilesRecursive(libDir)
  const h = createHash('sha256')
  for (const f of files) {
    h.update(f.relativePath)
    h.update('\0')
    h.update(sha256Hex(readFileSync(f.fullPath)))
    h.update('\n')
  }
  return { libHash: h.digest('hex'), fileCount: files.length }
}

/** Hashes the running gateway, kernel and non-plugin assets. Matching signed releases can replace just the plugin graph. */
export function gatewayCompatibility(libDir: string, candidate?: ClusterReleaseEnvelope): string | undefined {
  const files = candidate ? candidate.libFiles.map(file => ({
    path: file.relativePath, read: () => Buffer.from(file.dataB64, 'base64'),
  })) : collectFilesRecursive(libDir).map(file => ({path:file.relativePath, read: () => readFileSync(file.fullPath)}))
  if (!files.some(f => f.path === 'native/assistant/host-source.json')) return
  const hash = createHash('sha256')
  for (const file of files.sort((a,b) => a.path.localeCompare(b.path))) {
    if (/^native\/assistant\/(?:drivers\/evaluate\.mjs|[\w-]+\/(?:profile\.json|RHarness\.Assistant(?:\.exe)?))$/.test(file.path)) continue
    hash.update(file.path).update('\0').update(sha256Hex(file.read())).update('\n')
  }
  return hash.digest('hex')
}

/** Inspects `<repoDir>` (Git HEAD + `lib/` content hash) to produce this process's `buildId`. */
export function inspectLocalBuild(repoDir: string): LocalBuildFacts {
  const libDir = join(repoDir, 'lib')
  const { libHash } = computeLibDirectoryHash(libDir)
  let commit = 'unknown'
  let shortCommit = 'unknown'
  let subject = ''
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim()
    shortCommit = commit.slice(0, 7)
    subject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repoDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim()
  } catch {}
  const buildId = `${shortCommit}-${libHash.slice(0, 8)}`
  return { buildId, commit, shortCommit, subject, libHash }
}

/** Packages `<repoDir>`'s Git `HEAD` bundle + `lib/` directory into a verified gzipped release buffer. */
export function createClusterReleasePackage(repoDir: string, now = new Date(), signer?: { privateKeyPem: string; publicKeyB64: string; generation: number; rollbackOf?: string }): {
  manifest: ClusterReleaseManifest
  packageGz: Buffer
  packageSha256: string
} {
  const libDir = join(repoDir, 'lib')
  if (!existsSync(libDir)) {
    throw new Error(`Compiled lib/ directory not found in ${repoDir}; run pnpm build first`)
  }
  const files = collectFilesRecursive(libDir)
  if (files.length === 0) {
    throw new Error(`lib/ directory is empty in ${repoDir}`)
  }
  const { libHash } = computeLibDirectoryHash(libDir)
  const facts = inspectLocalBuild(repoDir)
  if (facts.commit === 'unknown') {
    throw new Error(`Cannot read Git HEAD in ${repoDir}`)
  }

  const tmp = mkdtempSync(join(tmpdir(), 'rharness-rel-'))
  try {
    const bundlePath = join(tmp, 'rharness.bundle')
    execFileSync('git', ['bundle', 'create', bundlePath, 'HEAD'], { cwd: repoDir, stdio: ['ignore', 'pipe', 'pipe'] })
    const bundleBytes = readFileSync(bundlePath)
    const bundleSha256 = sha256Hex(bundleBytes)
    const libFiles = files.map(f => ({
      relativePath: f.relativePath,
      dataB64: readFileSync(f.fullPath).toString('base64'),
    }))
    const manifest: ClusterReleaseManifest = {
      version: 1,
      buildId: `${facts.shortCommit}-${libHash.slice(0, 8)}`,
      commit: facts.commit,
      shortCommit: facts.shortCommit,
      subject: facts.subject,
      builtAt: now.toISOString(),
      fileCount: libFiles.length,
      bundleSha256,
      libHash,
    }
    if (signer) {
      manifest.publisher = signer.publicKeyB64
      manifest.generation = signer.generation
      if (signer.rollbackOf) manifest.rollbackOf = signer.rollbackOf
      manifest.signature = sign('sha256', releaseSigningBytes(manifest), signer.privateKeyPem).toString('base64url')
    }
    const envelope: ClusterReleaseEnvelope = {
      manifest,
      gitBundleB64: bundleBytes.toString('base64'),
      libFiles,
    }
    const packageGz = gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8'))
    return { manifest, packageGz, packageSha256: sha256Hex(packageGz) }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

/** A candidate equal to the publish checkout is a forward release when the service still runs its predecessor. */
export function precedesInstalledRelease(repoDir: string, candidate: string, running: string): boolean {
  const options = {cwd:repoDir,stdio:['ignore','pipe','ignore'] as ['ignore','pipe','ignore']}
  const bases = new Set([running])
  try { bases.add(execFileSync('git',['rev-parse','HEAD'],options).toString().trim()) } catch {}
  for (const base of bases) {
    if (!/^[0-9a-f]{40,64}$/i.test(base) || base === candidate) continue
    try { execFileSync('git',['merge-base','--is-ancestor',candidate,base],options); return true } catch {}
  }
  return false
}

function releaseSigningBytes(manifest: ClusterReleaseManifest): Buffer {
  const { signature: _signature, ...fields } = manifest
  return Buffer.from('RHarness release v1\n' + JSON.stringify(fields))
}

export interface ReleaseCheckpoint { generation: number; buildId: string; signature: string }
export function verifyReleasePublisher(manifest: ClusterReleaseManifest, trusted: readonly string[], previous?: ReleaseCheckpoint): ReleaseCheckpoint {
  const { publisher, generation, signature } = manifest
  if (!publisher || !signature || !trusted.includes(publisher) || !Number.isSafeInteger(generation) || generation! <= 0) throw new Error('Untrusted release publisher or unsigned release')
  const key = createPublicKey({ key: Buffer.from(publisher, 'base64url'), format: 'der', type: 'spki' })
  if (!verify('sha256', releaseSigningBytes(manifest), key, Buffer.from(signature, 'base64url'))) throw new Error('Invalid release signature')
  if (previous && (generation! < previous.generation || (generation === previous.generation && signature !== previous.signature))) throw new Error('Stale or conflicting release generation')
  if (manifest.rollbackOf && previous && signature !== previous.signature && manifest.rollbackOf !== previous.buildId) throw new Error('Rollback target is no longer current')
  return { generation: generation!, buildId: manifest.buildId, signature }
}

/** Unpacks and cryptographically verifies a gzipped cluster release buffer (`bundleSha256` + `libHash`). */
export function unpackAndVerifyClusterRelease(packageGz: Buffer): ClusterReleaseEnvelope {
  const rawJson = gunzipSync(packageGz, { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8')
  const parsed = JSON.parse(rawJson) as ClusterReleaseEnvelope
  if (!parsed?.manifest || parsed.manifest.version !== 1 || !Array.isArray(parsed.libFiles) || typeof parsed.gitBundleB64 !== 'string') {
    throw new Error('Invalid cluster release package format')
  }
  if (!/^[a-f0-9]{40,64}$/.test(parsed.manifest.commit) || parsed.manifest.shortCommit !== parsed.manifest.commit.slice(0, 7)
    || parsed.manifest.buildId !== parsed.manifest.shortCommit + '-' + parsed.manifest.libHash.slice(0, 8)
    || parsed.manifest.fileCount !== parsed.libFiles.length || new Set(parsed.libFiles.map(file => file.relativePath.toLowerCase())).size !== parsed.libFiles.length) throw new Error('Invalid release manifest metadata')
  const bundleBytes = Buffer.from(parsed.gitBundleB64, 'base64')
  if (sha256Hex(bundleBytes) !== parsed.manifest.bundleSha256) {
    throw new Error('Cluster release git bundle SHA-256 mismatch')
  }
  const h = createHash('sha256')
  const sorted = [...parsed.libFiles].sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  for (const f of sorted) {
    if (typeof f.relativePath !== 'string' || /[\\:\x00-\x1f]/.test(f.relativePath) || f.relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`Unsafe relative path in release package: ${f.relativePath}`)
    }
    h.update(f.relativePath)
    h.update('\0')
    h.update(sha256Hex(Buffer.from(f.dataB64, 'base64')))
    h.update('\n')
  }
  if (h.digest('hex') !== parsed.manifest.libHash) {
    throw new Error('Cluster release lib/ hash mismatch')
  }
  return parsed
}

export function getDataCenterReleasePaths(stateDir: string): { dir: string; manifestPath: string; packagePath: string } {
  const dir = join(resolve(stateDir), 'cluster-releases')
  return {
    dir,
    manifestPath: join(dir, 'latest.manifest.json'),
    packagePath: join(dir, 'latest.pkg.gz'),
  }
}

export function saveReleaseOnDataCenter(stateDir: string, packageGz: Buffer, keepPrevious = 1): ClusterReleaseManifest {
  const verified = unpackAndVerifyClusterRelease(packageGz)
  const paths = getDataCenterReleasePaths(stateDir)
  mkdirSync(paths.dir, { recursive: true })
  const digest = sha256Hex(packageGz)
  const packagePath = join(paths.dir, digest + '.pkg.gz')
  const tmpPkg = `${packagePath}.tmp-${process.pid}`
  const tmpManifest = `${paths.manifestPath}.tmp-${process.pid}`
  writeFileSync(tmpPkg, packageGz)
  renameSync(tmpPkg, packagePath)
  writeFileSync(tmpManifest, JSON.stringify({ manifest: verified.manifest, digest }), 'utf8')
  renameSync(tmpManifest, paths.manifestPath)
  // The manifest pointer is committed before retiring obsolete packages. Keep `keepPrevious` fallback(s) for in-flight readers.
  const keepCount = Math.max(0, Math.floor(keepPrevious))
  const old = readdirSync(paths.dir).filter(name => /^[a-f0-9]{64}\.pkg\.gz$/.test(name) && name !== digest + '.pkg.gz')
    .sort((a,b) => statSync(join(paths.dir,b)).mtimeMs - statSync(join(paths.dir,a)).mtimeMs)
  for (const name of old.slice(keepCount)) {
    try { rmSync(join(paths.dir,name)) } catch { /* An existing reader may still hold the file on Windows. */ }
  }
  return verified.manifest
}

export function readLatestReleaseOnDataCenter(stateDir: string): { manifest: ClusterReleaseManifest; packagePath: string } | undefined {
  const paths = getDataCenterReleasePaths(stateDir)
  if (!existsSync(paths.manifestPath)) return undefined
  try {
    const saved = JSON.parse(readFileSync(paths.manifestPath, 'utf8')) as ClusterReleaseManifest | { manifest: ClusterReleaseManifest; digest: string }
    if ('manifest' in saved) {
      if (!/^[a-f0-9]{64}$/.test(saved.digest)) return undefined
      const packagePath = join(paths.dir, saved.digest + '.pkg.gz')
      return existsSync(packagePath) ? { manifest: saved.manifest, packagePath } : undefined
    }
    return existsSync(paths.packagePath) ? { manifest: saved, packagePath: paths.packagePath } : undefined
  } catch {
    return undefined
  }
}

/** Returns true when `<repoDir>` has uncommitted tracked file changes (never clobber active dev work!). */
export function hasDirtyTrackedGitTree(repoDir: string): boolean {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8').trim()
    return out.length > 0
  } catch {
    return false
  }
}

/**
 * Applies a verified `ClusterReleaseEnvelope` onto `<repoDir>`:
 * 1. If `<repoDir>` is a clean Git repository, fetches the bundle and updates `main` to `FETCH_HEAD`
 *    (if `<repoDir>` has dirty tracked edits on a dev machine, skips `git checkout` to protect work!).
 * 2. Atomically writes all compiled `lib/` files via `.tmp` + `renameSync` and removes stale `lib/` files.
 */
export function applyVerifiedReleaseToRepo(repoDir: string, envelope: ClusterReleaseEnvelope, stateDir: string): {
  gitUpdated: boolean
  skippedDirtyGit: boolean
  filesWritten: number
} {
  let gitUpdated = false
  let skippedDirtyGit = false
  const dirty = hasDirtyTrackedGitTree(repoDir)
  if (dirty) {
    skippedDirtyGit = true
  } else if (existsSync(join(repoDir, '.git'))) {
    const stageDir = join(resolve(stateDir), 'staged-update')
    mkdirSync(stageDir, { recursive: true })
    const bundlePath = join(stageDir, `release-${envelope.manifest.shortCommit}.bundle`)
    writeFileSync(bundlePath, Buffer.from(envelope.gitBundleB64, 'base64'))
    try {
      execFileSync('git', ['fetch', bundlePath, 'HEAD'], { cwd: repoDir, stdio: ['ignore', 'pipe', 'pipe'] })
      const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      if (git(['rev-parse', 'FETCH_HEAD']) !== envelope.manifest.commit) throw new Error('Bundle HEAD differs from the release manifest')
      const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
      if (branch === 'main' || branch === 'HEAD') {
        if (envelope.manifest.rollbackOf) git(['checkout', '--detach', 'FETCH_HEAD'])
        else {
          let fastForward = true
          try { git(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD']) } catch { fastForward = false }
          // Preserve local branch tips when updating an independently provisioned, clean deployment.
          if (fastForward) git(['merge', '--ff-only', 'FETCH_HEAD'])
          else git(['checkout', '--detach', 'FETCH_HEAD'])
        }
        gitUpdated = true
      }
    } catch {
      // Non-fatal: `lib/` swap below is what the running Node runtime actually executes.
    } finally {
      try { rmSync(bundlePath, { force: true }) } catch {}
    }
  }

  const libDir = join(repoDir, 'lib')
  mkdirSync(libDir, { recursive: true })
  const expectedRel = new Set<string>()
  for (const f of envelope.libFiles) {
    expectedRel.add(f.relativePath)
    const target = join(libDir, ...f.relativePath.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.upd-${process.pid}`
    writeFileSync(tmp, Buffer.from(f.dataB64, 'base64'))
    renameSync(tmp, target)
  }
  for (const existing of collectFilesRecursive(libDir)) {
    if (!expectedRel.has(existing.relativePath)) {
      try { rmSync(existing.fullPath, { force: true }) } catch {}
    }
  }
  return { gitUpdated, skippedDirtyGit, filesWritten: envelope.libFiles.length }
}

// ============================================================================
// 2. Data-Center Full Backup, Rolling Snapshots & Portable Import/Export
// ============================================================================

export interface DataCenterBackupSummary {
  residentAddressCount: number
  memoryCount: number
  assistantMessageCount: number
  personaLearningCount: number
  stickerCount: number
  stickerFileCount: number
  includesSecrets: boolean
}

import type { WorkspaceArchive } from './workspace-records.ts'

export interface DataCenterBackupPayload {
  version: 1
  createdAt: string
  reason: 'manual-export' | 'auto-daily' | 'pre-import' | 'manual-snapshot'
  sourceDeviceName: string
  includesSecrets: boolean
  summary: DataCenterBackupSummary
  data: {
    personaConfig: AssistantPersonaConfig
    personaLearnings: PersonaLearningEntry[]
    ambientConfig: AssistantAmbientConfig
    amapApiKey?: string
    memories: MemoryEntry[]
    assistantMessages: AssistantStoredMessage[]
    assistantContextConfig?: AssistantContextConfig
    modelProfiles?: ModelProfilesConfig
    pluginState?: PluginRegistryState
    clawfeedItems?: unknown[]
    workspace?: WorkspaceArchive
    losslessDag?: unknown
    selfImprovingLearnings?: unknown[]
    stickers: StickerRecord[]
    /** Actual image binaries (`fileName -> base64`) from `~/.rharness/stickers` so stickers survive machine migration. */
    stickerFiles: { fileName: string; dataB64: string }[]
  }
}

export interface DataCenterSnapshotMeta {
  fileName: string
  createdAt: string
  reason: DataCenterBackupPayload['reason']
  sizeBytes: number
  sha256: string
  payloadSha256?: string
  summary: DataCenterBackupSummary
}

export function getDataCenterBackupDir(stateDir: string, customDir?: string | null): string {
  const trimmed = customDir?.trim()
  if (trimmed) return resolve(trimmed)
  return join(resolve(stateDir), 'datacenter-backups')
}

export function getFreeDiskSpaceMb(targetDir: string): number | null {
  try {
    let probe = resolve(targetDir)
    while (!existsSync(probe)) {
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    const st = statfsSync(probe)
    const availBytes = Number(st.bavail) * Number(st.bsize)
    if (!Number.isFinite(availBytes) || availBytes < 0) return null
    return Math.round((availBytes / (1024 * 1024)) * 10) / 10
  } catch {
    return null
  }
}

/** Builds a gzipped `.rhbak.gz` portable backup archive from the live Data Center stores + sticker files. */
export function createDataCenterBackupArchive(input: {
  reason: DataCenterBackupPayload['reason']
  sourceDeviceName: string
  includesSecrets: boolean
  personaConfig: AssistantPersonaConfig
  personaLearnings: PersonaLearningEntry[]
  ambientConfig: AssistantAmbientConfig
  amapApiKey?: string
  memories: MemoryEntry[]
  assistantMessages: AssistantStoredMessage[]
  assistantContextConfig?: AssistantContextConfig
  modelProfiles?: ModelProfilesConfig
  pluginState?: PluginRegistryState
  clawfeedItems?: unknown[]
  losslessDag?: unknown
  selfImprovingLearnings?: unknown[]
  workspace?: WorkspaceArchive
  stickers: StickerRecord[]
  include?: Partial<DataCenterBackupIncludeConfig>
  compressionLevel?: number
  now?: Date
}): { payload: DataCenterBackupPayload; archiveGz: Buffer; sha256: string; payloadSha256: string } {
  const now = input.now ?? new Date()
  const inc: DataCenterBackupIncludeConfig = {
    ...DEFAULT_RHARNESS_CONFIG.backup.datacenter.include,
    ...(input.include ?? {}),
  }
  const keptStickers = inc.stickers ? input.stickers : []
  const stickerFiles: { fileName: string; dataB64: string }[] = []
  if (inc.stickers && inc.stickerFiles) {
    const seenFiles = new Set<string>()
    for (const s of keptStickers) {
      if (!s.fileName || seenFiles.has(s.fileName)) continue
      const bytes = readStickerFile(s)
      if (bytes) {
        seenFiles.add(s.fileName)
        stickerFiles.push({ fileName: s.fileName, dataB64: bytes.toString('base64') })
      }
    }
  }
  const keptPersonaLearnings = inc.personaLearnings ? input.personaLearnings : []
  const keptAmbient = inc.ambient
    ? input.ambientConfig
    : normalizeAssistantAmbientConfig({ ...input.ambientConfig, residentAddresses: [] })
  const keptMemories = inc.memories ? input.memories : []
  const keptMessages = inc.assistantMessages ? input.assistantMessages : []
  const summary: DataCenterBackupSummary = {
    residentAddressCount: keptAmbient.residentAddresses.length,
    memoryCount: keptMemories.length,
    assistantMessageCount: keptMessages.length,
    personaLearningCount: keptPersonaLearnings.length,
    stickerCount: keptStickers.length,
    stickerFileCount: stickerFiles.length,
    includesSecrets: input.includesSecrets,
  }
  const data: DataCenterBackupPayload['data'] = {
    personaConfig: inc.persona ? input.personaConfig : normalizeAssistantPersonaConfig({}),
    personaLearnings: keptPersonaLearnings,
    ambientConfig: keptAmbient,
    ...(input.includesSecrets && input.amapApiKey ? { amapApiKey: input.amapApiKey } : {}),
    memories: keptMemories,
    ...(inc.workspace && input.workspace ? { workspace: input.workspace } : {}),
    assistantMessages: keptMessages,
    ...(inc.assistantContextConfig && input.assistantContextConfig ? { assistantContextConfig: input.assistantContextConfig } : {}),
    ...(inc.modelProfiles && input.modelProfiles ? { modelProfiles: input.modelProfiles } : {}),
    ...(inc.pluginState && input.pluginState ? { pluginState: input.pluginState } : {}),
    ...(inc.clawfeedItems && input.clawfeedItems ? { clawfeedItems: input.clawfeedItems } : {}),
    ...(inc.losslessDag && input.losslessDag !== undefined ? { losslessDag: input.losslessDag } : {}),
    ...(inc.selfImprovingLearnings && input.selfImprovingLearnings ? { selfImprovingLearnings: input.selfImprovingLearnings } : {}),
    stickers: keptStickers,
    stickerFiles,
  }
  const payloadSha256 = sha256Hex(JSON.stringify(data))
  const payload: DataCenterBackupPayload = {
    version: 1,
    createdAt: now.toISOString(),
    reason: input.reason,
    sourceDeviceName: input.sourceDeviceName,
    includesSecrets: input.includesSecrets,
    summary,
    data,
  }
  const level = Math.max(0, Math.min(9, Math.round(input.compressionLevel ?? 6)))
  const archiveGz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level })
  return { payload, archiveGz, sha256: sha256Hex(archiveGz), payloadSha256 }
}

/** Parses and validates a `.rhbak.gz` (or plain JSON) backup archive buffer. */
export function parseDataCenterBackupArchive(raw: Buffer): DataCenterBackupPayload {
  const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
  const jsonText = (isGzip ? gunzipSync(raw) : raw).toString('utf8')
  const parsed = JSON.parse(jsonText) as DataCenterBackupPayload
  if (!parsed || parsed.version !== 1 || !parsed.data || typeof parsed.data !== 'object') {
    throw new Error('无效的备份包格式（需要 RHarness v1 备份包）')
  }
  return parsed
}

export interface BackupPruneCandidate {
  snapshot: DataCenterSnapshotMeta
  rule: string
}

export interface BackupPrunePlan {
  keep: DataCenterSnapshotMeta[]
  remove: BackupPruneCandidate[]
  protectedFiles: string[]
  totalBytesBefore: number
  totalBytesAfter: number
  freeDiskMb: number | null
}

function isoWeekKey(d: Date): string {
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const day = tmp.getUTCDay() || 7
  tmp.setUTCDate(tmp.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil((((tmp.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7)
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

function reasonRuleFor(reason: DataCenterBackupPayload['reason'], retention: DataCenterBackupRetentionConfig) {
  if (reason === 'manual-snapshot') return retention.byReason.manualSnapshot
  if (reason === 'pre-import') return retention.byReason.preImport
  return retention.byReason.autoDaily
}

/** Computes a deterministic, non-destructive retention pruning plan without touching disk. */
export function planDataCenterBackupPruning(
  snapshots: readonly DataCenterSnapshotMeta[],
  retention: DataCenterBackupRetentionConfig,
  options?: { now?: Date; freeDiskMb?: number | null },
): BackupPrunePlan {
  const nowMs = (options?.now ?? new Date()).getTime()
  const sorted = [...snapshots].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const totalBytesBefore = sorted.reduce((acc, s) => acc + s.sizeBytes, 0)
  const floorCount = Math.max(0, retention.keepAtLeast)
  const floorSet = new Set(sorted.slice(0, floorCount).map(s => s.fileName))
  const protectedSet = new Set<string>()
  const removed = new Map<string, string>()

  // 1. Per-reason rules (`byReason.*`): maxCount, maxAgeDays, and protected flag
  const perReasonCounts = new Map<string, number>()
  for (const snap of sorted) {
    const rule = reasonRuleFor(snap.reason, retention)
    if (rule.protected) protectedSet.add(snap.fileName)
    const count = (perReasonCounts.get(snap.reason) ?? 0) + 1
    perReasonCounts.set(snap.reason, count)
    if (floorSet.has(snap.fileName)) continue

    if (rule.maxCount !== null && count > rule.maxCount) {
      removed.set(snap.fileName, `byReason.${snap.reason}.maxCount(${rule.maxCount})`)
      continue
    }
    if (rule.maxAgeDays !== null) {
      const createdMs = Date.parse(snap.createdAt)
      if (Number.isFinite(createdMs) && nowMs - createdMs > rule.maxAgeDays * 86_400_000) {
        removed.set(snap.fileName, `byReason.${snap.reason}.maxAgeDays(${rule.maxAgeDays})`)
      }
    }
  }

  // 2. Optional GFS (Grandfather-Father-Son) tiered retention for unprotected snapshots
  if (retention.gfs.enabled) {
    const gfsKept = new Set<string>()
    const hourBuckets = new Set<string>()
    const dayBuckets = new Set<string>()
    const weekBuckets = new Set<string>()
    const monthBuckets = new Set<string>()

    for (const snap of sorted) {
      if (removed.has(snap.fileName) || protectedSet.has(snap.fileName)) continue
      const d = new Date(snap.createdAt)
      if (Number.isNaN(d.getTime())) continue
      const hKey = d.toISOString().slice(0, 13)
      const dKey = d.toISOString().slice(0, 10)
      const wKey = isoWeekKey(d)
      const mKey = d.toISOString().slice(0, 7)

      let selected = false
      if (retention.gfs.keepHourly > 0 && !hourBuckets.has(hKey) && hourBuckets.size < retention.gfs.keepHourly) {
        hourBuckets.add(hKey)
        selected = true
      }
      if (retention.gfs.keepDaily > 0 && !dayBuckets.has(dKey) && dayBuckets.size < retention.gfs.keepDaily) {
        dayBuckets.add(dKey)
        selected = true
      }
      if (retention.gfs.keepWeekly > 0 && !weekBuckets.has(wKey) && weekBuckets.size < retention.gfs.keepWeekly) {
        weekBuckets.add(wKey)
        selected = true
      }
      if (retention.gfs.keepMonthly > 0 && !monthBuckets.has(mKey) && monthBuckets.size < retention.gfs.keepMonthly) {
        monthBuckets.add(mKey)
        selected = true
      }
      if (selected || floorSet.has(snap.fileName)) gfsKept.add(snap.fileName)
    }

    for (const snap of sorted) {
      if (removed.has(snap.fileName) || protectedSet.has(snap.fileName) || floorSet.has(snap.fileName)) continue
      if (!gfsKept.has(snap.fileName)) {
        removed.set(snap.fileName, 'gfs-unbucketed')
      }
    }
  }

  // 3. Global maxAgeDays for unprotected snapshots
  if (retention.maxAgeDays !== null) {
    const maxAgeMs = retention.maxAgeDays * 86_400_000
    for (const snap of sorted) {
      if (removed.has(snap.fileName) || protectedSet.has(snap.fileName) || floorSet.has(snap.fileName)) continue
      const createdMs = Date.parse(snap.createdAt)
      if (Number.isFinite(createdMs) && nowMs - createdMs > maxAgeMs) {
        removed.set(snap.fileName, `retention.maxAgeDays(${retention.maxAgeDays})`)
      }
    }
  }

  // 4. Global maxTotalCount (counts unprotected snapshots so protected manual snapshots never starve auto-daily)
  if (retention.maxTotalCount !== null) {
    let unprotectedKept = 0
    for (const snap of sorted) {
      if (removed.has(snap.fileName) || protectedSet.has(snap.fileName)) continue
      unprotectedKept++
      if (unprotectedKept > retention.maxTotalCount && !floorSet.has(snap.fileName)) {
        removed.set(snap.fileName, `retention.maxTotalCount(${retention.maxTotalCount})`)
      }
    }
  }

  // 5. Global maxTotalMb (evict oldest removable snapshots until total footprint <= budget)
  if (retention.maxTotalMb !== null) {
    const budgetBytes = retention.maxTotalMb * 1024 * 1024
    let currentBytes = sorted.filter(s => !removed.has(s.fileName)).reduce((acc, s) => acc + s.sizeBytes, 0)
    for (let i = sorted.length - 1; i >= 0 && currentBytes > budgetBytes; i--) {
      const snap = sorted[i]!
      if (removed.has(snap.fileName) || protectedSet.has(snap.fileName) || floorSet.has(snap.fileName)) continue
      removed.set(snap.fileName, `retention.maxTotalMb(${retention.maxTotalMb})`)
      currentBytes -= snap.sizeBytes
    }
  }

  // 6. Global minFreeDiskMb (if disk free space is below threshold, evict oldest removable snapshots to reclaim space)
  const freeDiskMb = options?.freeDiskMb ?? null
  if (retention.minFreeDiskMb !== null && freeDiskMb !== null && freeDiskMb < retention.minFreeDiskMb) {
    let neededBytes = (retention.minFreeDiskMb - freeDiskMb) * 1024 * 1024
    for (let i = sorted.length - 1; i >= 0 && neededBytes > 0; i--) {
      const snap = sorted[i]!
      if (removed.has(snap.fileName) || protectedSet.has(snap.fileName) || floorSet.has(snap.fileName)) continue
      removed.set(snap.fileName, `retention.minFreeDiskMb(${retention.minFreeDiskMb})`)
      neededBytes -= snap.sizeBytes
    }
  }

  const keep = sorted.filter(s => !removed.has(s.fileName))
  const removeList: BackupPruneCandidate[] = sorted
    .filter(s => removed.has(s.fileName))
    .map(snapshot => ({ snapshot, rule: removed.get(snapshot.fileName)! }))
  const totalBytesAfter = keep.reduce((acc, s) => acc + s.sizeBytes, 0)

  return {
    keep,
    remove: removeList,
    protectedFiles: [...protectedSet],
    totalBytesBefore,
    totalBytesAfter,
    freeDiskMb,
  }
}

/** Evaluates whether an automatic backup is due under `auto` schedule config (interval + optional dailyAt HH:MM). */
export function shouldRunAutoDailyBackup(
  snapshots: readonly DataCenterSnapshotMeta[],
  auto: z.infer<typeof DataCenterBackupAutoSchema>,
  now = new Date(),
): { due: boolean; reason: string } {
  if (!auto.enabled) return { due: false, reason: 'auto-disabled' }
  const latestAuto = snapshots.find(s => s.reason === 'auto-daily' || s.reason === 'manual-snapshot')
  if (!latestAuto) return { due: true, reason: 'no-previous-snapshot' }
  const latestMs = Date.parse(latestAuto.createdAt)
  if (!Number.isFinite(latestMs)) return { due: true, reason: 'invalid-last-timestamp' }

  if (auto.dailyAt) {
    const [hh, mm] = auto.dailyAt.split(':').map(Number)
    const todayTarget = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0)
    const targetMs = now.getTime() >= todayTarget.getTime()
      ? todayTarget.getTime()
      : todayTarget.getTime() - 86_400_000
    if (latestMs < targetMs) {
      return { due: true, reason: `dailyAt(${auto.dailyAt})` }
    }
    return { due: false, reason: `already-backed-up-after-${auto.dailyAt}` }
  }

  if (now.getTime() - latestMs >= auto.intervalMs) {
    return { due: true, reason: `intervalMs(${auto.intervalMs})` }
  }
  return { due: false, reason: 'within-interval' }
}

function legacyNumberToRetention(maxKeep: number): DataCenterBackupRetentionConfig {
  return {
    maxTotalCount: Math.max(1, Math.floor(maxKeep)),
    maxAgeDays: null,
    maxTotalMb: null,
    minFreeDiskMb: null,
    keepAtLeast: 0,
    byReason: {
      autoDaily: { maxCount: null, maxAgeDays: null, protected: false },
      manualSnapshot: { maxCount: null, maxAgeDays: null, protected: false },
      preImport: { maxCount: null, maxAgeDays: null, protected: false },
    },
    gfs: {
      enabled: false,
      keepHourly: 24,
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
    },
  }
}

/** Runs retention pruning against the backup directory (supports `dryRun: true` to preview deletions safely). */
export function pruneDataCenterRollingSnapshots(
  stateDir: string,
  retention: DataCenterBackupRetentionConfig | number = DEFAULT_RHARNESS_CONFIG.backup.datacenter.retention,
  options?: { backupDir?: string | null; dryRun?: boolean; now?: Date },
): BackupPrunePlan {
  const dir = getDataCenterBackupDir(stateDir, options?.backupDir)
  const policy = typeof retention === 'number' ? legacyNumberToRetention(retention) : retention
  const snapshots = listDataCenterRollingSnapshots(stateDir, options?.backupDir)
  const freeDiskMb = policy.minFreeDiskMb !== null ? getFreeDiskSpaceMb(dir) : null
  const plan = planDataCenterBackupPruning(snapshots, policy, {
    ...(options?.now ? { now: options.now } : {}),
    freeDiskMb,
  })
  if (!options?.dryRun) {
    for (const item of plan.remove) {
      const prefix = item.snapshot.fileName.replace(/\.rhbak\.gz$/, '')
      try { rmSync(join(dir, item.snapshot.fileName), { force: true }) } catch {}
      try { rmSync(join(dir, `${prefix}.meta.json`), { force: true }) } catch {}
    }
  }
  return plan
}

/** Writes a rolling snapshot into the configured backup dir and applies retention pruning. */
export function writeDataCenterRollingSnapshot(
  stateDir: string,
  archiveGz: Buffer,
  payload: DataCenterBackupPayload,
  maxKeepOrRetention: number | DataCenterBackupRetentionConfig = MAX_ROLLING_BACKUPS,
  options?: { backupDir?: string | null; filePrefix?: string; payloadSha256?: string; now?: Date },
): DataCenterSnapshotMeta {
  const dir = getDataCenterBackupDir(stateDir, options?.backupDir)
  mkdirSync(dir, { recursive: true })
  const safeTs = payload.createdAt.replace(/[:.]/g, '-')
  const prefix = (options?.filePrefix || 'rharness').replace(/[^a-zA-Z0-9._-]/g, '-')
  const baseName = `${prefix}-${payload.reason}-${safeTs}`
  const gzName = `${baseName}.rhbak.gz`
  const metaName = `${baseName}.meta.json`
  const sha256 = sha256Hex(archiveGz)
  const meta: DataCenterSnapshotMeta = {
    fileName: gzName,
    createdAt: payload.createdAt,
    reason: payload.reason,
    sizeBytes: archiveGz.length,
    sha256,
    ...(options?.payloadSha256 ? { payloadSha256: options.payloadSha256 } : {}),
    summary: payload.summary,
  }
  writeFileSync(join(dir, gzName), archiveGz)
  writeFileSync(join(dir, metaName), JSON.stringify(meta, null, 2), 'utf8')

  pruneDataCenterRollingSnapshots(stateDir, maxKeepOrRetention, {
    backupDir: options?.backupDir,
    dryRun: false,
    ...(options?.now ? { now: options.now } : {}),
  })
  return meta
}

export function listDataCenterRollingSnapshots(stateDir: string, customDir?: string | null): DataCenterSnapshotMeta[] {
  const dir = getDataCenterBackupDir(stateDir, customDir)
  if (!existsSync(dir)) return []
  const out: DataCenterSnapshotMeta[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.meta.json')) continue
    try {
      const meta = JSON.parse(readFileSync(join(dir, name), 'utf8')) as DataCenterSnapshotMeta
      const gzPath = join(dir, meta.fileName)
      if (!existsSync(gzPath)) continue
      out.push({ ...meta, sizeBytes: statSync(gzPath).size })
    } catch {}
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function readDataCenterRollingSnapshotBytes(stateDir: string, fileName: string, customDir?: string | null): Buffer | undefined {
  const clean = fileName.trim()
  if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\\') || !clean.endsWith('.rhbak.gz')) {
    return undefined
  }
  const full = join(getDataCenterBackupDir(stateDir, customDir), clean)
  return existsSync(full) ? readFileSync(full) : undefined
}

/**
 * Computes the restored stores for either `merge` (non-destructive union by id / newer `updatedAt`)
 * or `replace` (authoritative full restore) and writes restored sticker image binaries back to disk.
 */
export function computeRestoredDataCenterState(
  current: {
    personaConfig: AssistantPersonaConfig
    personaLearnings: PersonaLearningEntry[]
    ambientConfig: AssistantAmbientConfig
    amapApiKey?: string
    memories: MemoryEntry[]
    assistantMessages: AssistantStoredMessage[]
    assistantContextConfig: AssistantContextConfig
    stickers: StickerRecord[]
  },
  incoming: DataCenterBackupPayload,
  mode: 'merge' | 'replace',
): {
  personaConfig: AssistantPersonaConfig
  personaLearnings: PersonaLearningEntry[]
  ambientConfig: AssistantAmbientConfig
  amapApiKey?: string
  memories: MemoryEntry[]
  assistantMessages: AssistantStoredMessage[]
  assistantContextConfig: AssistantContextConfig
  modelProfiles?: ModelProfilesConfig
  pluginState?: PluginRegistryState
  clawfeedItems?: unknown[]
  losslessDag?: unknown
  selfImprovingLearnings?: unknown[]
  stickers: StickerRecord[]
  restoredStickerFiles: number
} {
  const d = incoming.data
  const nextPersona = normalizeAssistantPersonaConfig(d.personaConfig ?? current.personaConfig)
  const incAmbient = normalizeAssistantAmbientConfig(d.ambientConfig ?? current.ambientConfig)
  const incLearnings = Array.isArray(d.personaLearnings) ? d.personaLearnings : []
  const incMemories = Array.isArray(d.memories) ? d.memories : []
  const incMessages = Array.isArray(d.assistantMessages) ? d.assistantMessages : []
  const incStickers = Array.isArray(d.stickers) ? d.stickers : []

  // Write sticker image files back to `~/.rharness/stickers/` (safe: content-addressed filenames)
  let restoredStickerFiles = 0
  if (Array.isArray(d.stickerFiles) && d.stickerFiles.length > 0) {
    ensureStickerStorageDir()
    for (const sf of d.stickerFiles) {
      if (!sf.fileName || sf.fileName.includes('..') || sf.fileName.includes('/') || sf.fileName.includes('\\')) continue
      const target = resolveStickerFilePath({ fileName: sf.fileName })
      if (mode === 'replace' || !existsSync(target)) {
        writeFileSync(target, Buffer.from(sf.dataB64, 'base64'))
        restoredStickerFiles++
      }
    }
  }

  if (mode === 'replace') {
    return {
      personaConfig: nextPersona,
      personaLearnings: incLearnings,
      ambientConfig: incAmbient,
      ...(d.amapApiKey !== undefined ? { amapApiKey: d.amapApiKey } : current.amapApiKey ? { amapApiKey: current.amapApiKey } : {}),
      memories: incMemories,
      assistantMessages: incMessages,
      assistantContextConfig: d.assistantContextConfig ?? current.assistantContextConfig,
      ...(d.modelProfiles ? { modelProfiles: d.modelProfiles } : {}),
      ...(d.pluginState ? { pluginState: d.pluginState } : {}),
      ...(d.clawfeedItems ? { clawfeedItems: d.clawfeedItems } : {}),
      ...(d.losslessDag !== undefined ? { losslessDag: d.losslessDag } : {}),
      ...(d.selfImprovingLearnings ? { selfImprovingLearnings: d.selfImprovingLearnings } : {}),
      stickers: incStickers,
      restoredStickerFiles,
    }
  }

  // `merge` mode: union every collection by id / newer `updatedAt`
  const mergedAmbient = mergeAmbientConfigForSync(current.ambientConfig, incAmbient)
  const mergedLearnings = mergePersonaLearningsForSync(current.personaLearnings, incLearnings)

  const memById = new Map<string, MemoryEntry>()
  for (const m of current.memories) memById.set(m.id, m)
  for (const m of incMemories) {
    const dupTitle = [...memById.values()].find(e => e.id !== m.id && (e.scope ?? 'shared') === (m.scope ?? 'shared') &&
      (e.scopeKey ?? '') === (m.scopeKey ?? '') && e.title.trim().toLowerCase() === m.title.trim().toLowerCase())
    if (dupTitle) {
      const winner = m.updatedAt >= dupTitle.updatedAt ? m : dupTitle
      memById.delete(dupTitle.id)
      memById.set(winner.id, winner)
    } else {
      const prev = memById.get(m.id)
      memById.set(m.id, prev && (prev.updatedAt > m.updatedAt || (prev.updatedAt === m.updatedAt && prev.scope && !m.scope)) ? prev : m)
    }
  }
  const mergedMemories = [...memById.values()].sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt.localeCompare(a.updatedAt)))

  const msgById = new Map<string, AssistantStoredMessage>()
  for (const m of current.assistantMessages) msgById.set(m.id, m)
  for (const m of incMessages) {
    if (!msgById.has(m.id)) msgById.set(m.id, m)
  }
  const mergedMessages = [...msgById.values()].sort((a, b) => a.at.localeCompare(b.at))

  const stickerBySha = new Map<string, StickerRecord>()
  for (const s of current.stickers) stickerBySha.set(s.sha256 || s.id, s)
  for (const s of incStickers) {
    const k = s.sha256 || s.id
    const prev = stickerBySha.get(k)
    if (!prev || s.updatedAt > prev.updatedAt) stickerBySha.set(k, s)
  }

  return {
    personaConfig: nextPersona,
    personaLearnings: mergedLearnings,
    ambientConfig: mergedAmbient,
    ...(current.amapApiKey ? { amapApiKey: current.amapApiKey } : d.amapApiKey ? { amapApiKey: d.amapApiKey } : {}),
    memories: mergedMemories,
    assistantMessages: mergedMessages,
    assistantContextConfig: current.assistantContextConfig,
    ...(d.modelProfiles ? { modelProfiles: d.modelProfiles } : {}),
    ...(d.pluginState ? { pluginState: d.pluginState } : {}),
    stickers: [...stickerBySha.values()],
    restoredStickerFiles,
  }
}
