/**
 * Self-bootstrapping toolkit for the Coordination Broker:
 * 1. Isolated Git worktree creation per parallel Track (prevents cross-track file clobbering).
 * 2. Isolated staging preview server (e.g. port 4319 with temp state-dir, never touches live 4318).
 * 3. Real headless Chrome/Edge CDP Visual & DOM Geometry QA (captures real PNG screenshots & checks
 *    modal widths, double input borders, timeline dot overlaps, horizontal overflow, and console errors).
 * 4. Concise role protocol card generation for zero-copy-paste agent onboarding.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type {
  AgentRole,
  CollaborationSpace,
  SpaceTrack,
  VisualQaCheck,
  VisualQaReport,
} from './federation-types.ts'

// ---- 1. Git Worktree Isolation ----

function safeSlug(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return ascii || `track-${randomUUID().slice(0, 6)}`
}

export interface TrackWorktreeResult {
  repoRoot: string
  worktreePath: string
  branch: string
}

export function createTrackWorktree(repoDir: string, trackName: string, branchName?: string): TrackWorktreeResult {
  const absDir = resolve(repoDir.trim())
  if (!existsSync(absDir)) throw new Error(`目录不存在：${absDir}`)
  let repoRoot: string
  try {
    repoRoot = execFileSync('git', ['-C', absDir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim()
  } catch {
    throw new Error(`目录不是有效的 Git 仓库，无法创建隔离 Worktree：${absDir}`)
  }
  const baseSlug = safeSlug(trackName)
  const suffix = randomUUID().slice(0, 6)
  // Ensure .rharness-worktrees/ is locally excluded in .git/info/exclude so ANY repo stays git-clean without touching tracked .gitignore
  try {
    const gitCommonDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }).trim()
    const excludeFile = resolve(repoRoot, gitCommonDir, 'info', 'exclude')
    mkdirSync(resolve(repoRoot, gitCommonDir, 'info'), { recursive: true })
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
    if (!existing.split(/\r?\n/).some(line => line.trim() === '.rharness-worktrees/')) {
      appendFileSync(excludeFile, `${existing && !existing.endsWith('\n') ? '\n' : ''}.rharness-worktrees/\n`, 'utf8')
    }
  } catch {}
  const worktreeBase = join(repoRoot, '.rharness-worktrees')
  mkdirSync(worktreeBase, { recursive: true })
  const dirName = existsSync(join(worktreeBase, baseSlug)) ? `${baseSlug}-${suffix}` : baseSlug
  const worktreePath = join(worktreeBase, dirName)
  const branch = (branchName?.trim() || `rh/${dirName}`).replace(/\s+/g, '-')

  // Check if branch already exists; if so attach a unique suffix
  let finalBranch = branch
  try {
    execFileSync('git', ['-C', repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${finalBranch}`], {
      stdio: 'ignore',
      windowsHide: true,
    })
    finalBranch = `${branch}-${suffix}`
  } catch {
    // Branch does not exist yet (expected)
  }

  try {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'add', '-b', finalBranch, worktreePath, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string })?.stderr?.toString()?.trim()
    throw new Error(`创建 Git Worktree 失败：${stderr || (err instanceof Error ? err.message : String(err))}`)
  }
  return { repoRoot, worktreePath, branch: finalBranch }
}

export function ensureBootstrapTrackWorktree(
  spaceCwd: string | undefined,
  trackName: string,
  requestedCwd?: string,
  branchName?: string,
): { cwd: string; created?: TrackWorktreeResult } {
  const candidate = (requestedCwd?.trim() || spaceCwd?.trim() || '').trim()
  if (!candidate) {
    throw new Error('自举模式强制要求任务线使用隔离 Git Worktree，请先在空间或任务线中指定主 Git 仓库目录。')
  }
  const info = inspectTrackWorktree(candidate, spaceCwd)
  if (!info.isGitRepo) {
    throw new Error(`自举模式强制要求隔离 Git Worktree，但目标目录不是有效 Git 仓库：${candidate}`)
  }
  if (info.isSeparateWorktree) {
    return { cwd: resolve(info.trackCwd) }
  }
  const created = createTrackWorktree(info.mainRepoDir, trackName, branchName)
  return { cwd: created.worktreePath, created }
}

const execFileAsync = promisify(execFile)

export interface TrackWorktreeInspection {
  isGitRepo: boolean
  isSeparateWorktree: boolean
  trackCwd: string
  mainRepoDir: string
  trackBranch: string
  mainBranch: string
  aheadCount: number
  commits: string[]
  trackDirtyCount: number
  mainDirtyCount: number
  canMerge: boolean
  blockReason?: string
}

export interface MergePublishStep {
  id: string
  label: string
  ok: boolean
  detail?: string
}

export interface MergePublishResult {
  ok: boolean
  merged: boolean
  pushed: boolean
  published: boolean
  cleanedUp: boolean
  trackBranch: string
  mainBranch: string
  headCommit?: string
  buildId?: string
  steps: MergePublishStep[]
  error?: string
  markdown: string
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

export function inspectTrackWorktree(trackCwd: string, fallbackMainDir?: string): TrackWorktreeInspection {
  const absTrack = resolve(trackCwd.trim())
  const base: TrackWorktreeInspection = {
    isGitRepo: false,
    isSeparateWorktree: false,
    trackCwd: absTrack,
    mainRepoDir: fallbackMainDir ? resolve(fallbackMainDir.trim()) : absTrack,
    trackBranch: '',
    mainBranch: 'main',
    aheadCount: 0,
    commits: [],
    trackDirtyCount: 0,
    mainDirtyCount: 0,
    canMerge: false,
  }
  if (!existsSync(absTrack)) {
    return { ...base, blockReason: `任务线工作目录不存在：${absTrack}` }
  }
  let topLevel: string
  try {
    topLevel = gitSync(absTrack, ['rev-parse', '--show-toplevel'])
  } catch {
    return { ...base, blockReason: '任务线目录不是 Git 仓库，无法自动合入' }
  }

  let mainRepoDir = fallbackMainDir ? resolve(fallbackMainDir.trim()) : topLevel
  try {
    const wtRaw = gitSync(topLevel, ['worktree', 'list', '--porcelain'])
    const firstWt = /^worktree\s+(.+)$/m.exec(wtRaw)?.[1]?.trim()
    if (firstWt) mainRepoDir = resolve(firstWt)
  } catch {}

  const isSeparateWorktree = resolve(topLevel).toLowerCase() !== resolve(mainRepoDir).toLowerCase()
  let trackBranch = ''
  let mainBranch = 'main'
  try { trackBranch = gitSync(topLevel, ['branch', '--show-current']) } catch {}
  try { mainBranch = gitSync(mainRepoDir, ['branch', '--show-current']) || 'main' } catch {}

  const trackDirtyLines = (() => {
    try { return gitSync(topLevel, ['status', '--porcelain']).split(/\r?\n/).filter(Boolean) } catch { return [] }
  })()
  const mainDirtyLines = (() => {
    try {
      return gitSync(mainRepoDir, ['status', '--porcelain'])
        .split(/\r?\n/)
        .filter(line => line && !/^\?\?\s+\.rharness-worktrees\/?/.test(line))
    } catch { return [] }
  })()

  let commits: string[] = []
  if (trackBranch && mainBranch && trackBranch !== mainBranch) {
    try {
      const log = gitSync(mainRepoDir, ['log', '--oneline', `${mainBranch}..${trackBranch}`, '-n', '20'])
      commits = log ? log.split(/\r?\n/).filter(Boolean) : []
    } catch {}
  }

  let blockReason: string | undefined
  if (!trackBranch) blockReason = '任务线目录处于游离 HEAD 状态，请先切换到独立分支'
  else if (!isSeparateWorktree && trackBranch === mainBranch) blockReason = `当前任务线直接在主分支 ${mainBranch} 上工作，无需合入（请直接验证与发布）`
  else if (trackBranch === mainBranch) blockReason = `任务线分支与目标分支均为 ${mainBranch}`
  else if (trackDirtyLines.length > 0) blockReason = `任务线目录存在 ${trackDirtyLines.length} 处未提交改动，请先让执行者提交后再合入`
  else if (mainDirtyLines.length > 0) blockReason = `主仓库 (${mainRepoDir}) 存在 ${mainDirtyLines.length} 处未提交改动，为保护现场已阻止自动合入`
  else if (commits.length === 0) blockReason = `分支 ${trackBranch} 相对 ${mainBranch} 没有新增提交`

  return {
    isGitRepo: true,
    isSeparateWorktree,
    trackCwd: topLevel,
    mainRepoDir,
    trackBranch,
    mainBranch,
    aheadCount: commits.length,
    commits,
    trackDirtyCount: trackDirtyLines.length,
    mainDirtyCount: mainDirtyLines.length,
    canMerge: !blockReason,
    ...(blockReason ? { blockReason } : {}),
  }
}

export async function mergeTrackWorktree(opts: {
  trackName: string
  trackCwd: string
  fallbackMainDir?: string
  runCheck?: boolean
  pushOrigin?: boolean
  publishCluster?: boolean
  cleanupWorktree?: boolean
  publishEndpoint?: string
}): Promise<MergePublishResult> {
  const info = inspectTrackWorktree(opts.trackCwd, opts.fallbackMainDir)
  const steps: MergePublishStep[] = []
  let merged = false
  let pushed = false
  let published = false
  let cleanedUp = false
  let headCommit: string | undefined
  let buildId: string | undefined

  const buildResult = (ok: boolean, error?: string): MergePublishResult => {
    const lines = [
      `${ok ? '🚀' : '⚠️'} **任务线「${opts.trackName}」合入与发布${ok ? '完成' : '中断'}**（\`${info.trackBranch || '?'}\` → \`${info.mainBranch}\`）`,
      '',
      ...steps.map(s => `- ${s.ok ? '✓' : '✗'} ${s.label}${s.detail ? `（${s.detail}）` : ''}`),
      ...(error ? ['', `> 错误详情：${error}`] : []),
    ]
    return {
      ok,
      merged,
      pushed,
      published,
      cleanedUp,
      trackBranch: info.trackBranch,
      mainBranch: info.mainBranch,
      ...(headCommit ? { headCommit } : {}),
      ...(buildId ? { buildId } : {}),
      steps,
      ...(error ? { error } : {}),
      markdown: lines.join('\n'),
    }
  }

  if (!info.canMerge) {
    steps.push({ id: 'preflight', label: '合入前安全预检', ok: false, detail: info.blockReason })
    return buildResult(false, info.blockReason)
  }
  steps.push({ id: 'preflight', label: '合入前安全预检', ok: true, detail: `${info.aheadCount} 个新提交，主仓库干净` })

  // Dry-run conflict check with git merge-tree (never touches working tree if conflicted!)
  try {
    await execFileAsync('git', ['-C', info.mainRepoDir, 'merge-tree', '--write-tree', info.mainBranch, info.trackBranch], {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    })
    steps.push({ id: 'conflict_check', label: '无冲突预演检查 (merge-tree)', ok: true })
  } catch (err) {
    const detail = ((err as { stdout?: string; stderr?: string })?.stdout || (err as { stderr?: string })?.stderr || String(err)).trim().slice(0, 300)
    steps.push({ id: 'conflict_check', label: '无冲突预演检查 (merge-tree)', ok: false, detail: '检测到合并冲突，未修改主分支' })
    return buildResult(false, `分支 ${info.trackBranch} 与 ${info.mainBranch} 存在冲突，已保护主仓库未改动：${detail}`)
  }

  // Merge into mainBranch (try fast-forward first, then clean --no-ff merge commit)
  try {
    try {
      await execFileAsync('git', ['-C', info.mainRepoDir, 'merge', '--ff-only', info.trackBranch], { windowsHide: true })
    } catch {
      await execFileAsync('git', [
        '-C', info.mainRepoDir, 'merge', '--no-ff', info.trackBranch,
        '-m', `merge(track): ${opts.trackName} (${info.trackBranch})`,
      ], { windowsHide: true })
    }
    headCommit = gitSync(info.mainRepoDir, ['rev-parse', '--short', 'HEAD'])
    merged = true
    steps.push({ id: 'merge', label: `合入到 ${info.mainBranch}`, ok: true, detail: `HEAD ${headCommit}` })
  } catch (err) {
    try { await execFileAsync('git', ['-C', info.mainRepoDir, 'merge', '--abort'], { windowsHide: true }) } catch {}
    const msg = err instanceof Error ? err.message : String(err)
    steps.push({ id: 'merge', label: `合入到 ${info.mainBranch}`, ok: false, detail: msg })
    return buildResult(false, msg)
  }

  // Run pnpm check (typecheck + full test suite + build) in mainRepoDir
  if (opts.runCheck !== false) {
    try {
      const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
      await execFileAsync(pnpmCmd, ['check'], {
        cwd: info.mainRepoDir,
        windowsHide: true,
        shell: process.platform === 'win32',
        maxBuffer: 20 * 1024 * 1024,
        timeout: 300_000,
      })
      steps.push({ id: 'check', label: '主仓库全量验证与构建 (pnpm check)', ok: true })
    } catch (err) {
      const stderr = String((err as { stderr?: string; stdout?: string })?.stderr || (err as { stdout?: string })?.stdout || (err instanceof Error ? err.message : err)).trim().slice(-400)
      steps.push({ id: 'check', label: '主仓库全量验证与构建 (pnpm check)', ok: false, detail: '校验未通过，已停止推送与发布' })
      return buildResult(false, `pnpm check 失败（未推送远端、未发布集群）：${stderr}`)
    }
  }

  // Push to origin
  if (opts.pushOrigin) {
    try {
      await execFileAsync('git', ['-C', info.mainRepoDir, 'push', 'origin', info.mainBranch], {
        windowsHide: true,
        timeout: 60_000,
      })
      pushed = true
      steps.push({ id: 'push', label: `推送至 origin/${info.mainBranch}`, ok: true, detail: headCommit })
    } catch (err) {
      const msg = String((err as { stderr?: string })?.stderr || (err instanceof Error ? err.message : err)).trim().slice(0, 300)
      steps.push({ id: 'push', label: `推送至 origin/${info.mainBranch}`, ok: false, detail: msg })
      return buildResult(false, `git push 失败：${msg}`)
    }
  }

  // Trigger cluster update publish via local standalone server endpoint
  if (opts.publishCluster && opts.publishEndpoint) {
    try {
      const base = opts.publishEndpoint.replace(/\/+$/, '')
      const res = await fetch(`${base}/orchestrator/standalone/cluster-update/publish`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-orchestrator-request': '1',
          origin: base,
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(60_000),
      })
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        storedOn?: string
        notifiedPeers?: number
        manifest?: { buildId?: string }
      }
      if (!res.ok || !json.ok) {
        const reason = json.error || `HTTP ${res.status}`
        steps.push({
          id: 'publish',
          label: '发布签名更新至集群与 4318',
          ok: false,
          detail: `${reason}（若当前节点非签名发布节点，请在数据中心节点执行 node lib/standalone.js --publish-update）`,
        })
        return buildResult(false, `集群发布未完成：${reason}`)
      }
      published = true
      buildId = json.manifest?.buildId
      steps.push({
        id: 'publish',
        label: '发布签名更新至集群与 4318',
        ok: true,
        detail: `${buildId ?? 'ok'} · 已存入 ${json.storedOn ?? 'datacenter'}，通知 ${json.notifiedPeers ?? 0} 个节点（本机 4318 将在空闲时自动热更新）`,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      steps.push({ id: 'publish', label: '发布签名更新至集群与 4318', ok: false, detail: msg })
      return buildResult(false, `集群发布请求失败：${msg}`)
    }
  }

  // Optional worktree cleanup after successful merge
  if (opts.cleanupWorktree && info.isSeparateWorktree) {
    try {
      await execFileAsync('git', ['-C', info.mainRepoDir, 'worktree', 'remove', info.trackCwd], { windowsHide: true })
      await execFileAsync('git', ['-C', info.mainRepoDir, 'branch', '-d', info.trackBranch], { windowsHide: true })
      cleanedUp = true
      steps.push({ id: 'cleanup', label: '清理隔离 Worktree 与已合入分支', ok: true, detail: info.trackBranch })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      steps.push({ id: 'cleanup', label: '清理隔离 Worktree 与已合入分支', ok: false, detail: msg })
    }
  }

  return buildResult(true)
}

// ---- 2. Role Protocol Auto-Injection ----

export function buildBootstrapProtocolMessage(opts: {
  space: CollaborationSpace
  track?: SpaceTrack
  role: AgentRole
  recipientName: string
  focus?: string
  mcpUrl?: string
}): string {
  const { space, track, role, recipientName, focus, mcpUrl } = opts
  const config = track?.iterationConfig
  const previewPort = config?.previewPort || 4319
  const requireVisual = config?.enabled && config.requireVisualQa !== false
  const globalCriteria = space.criteria.length
    ? space.criteria.map((c, i) => `${i + 1}. [${c.status}] ${c.text}`).join('\n')
    : '（暂未设定）'
  const trackCriteria = track?.criteria.length
    ? track.criteria.map((c, i) => `${i + 1}. [${c.status}] ${c.text}`).join('\n')
    : ''

  const lines: string[] = [
    `[RH:${config?.enabled ? 'BOOTSTRAP' : 'TRACK'}:${space.id}${track ? `:${track.id}` : ''}:${role}]`,
    `你好 ${recipientName}，你已加入协调中介协作空间「${space.name}」（space_id: ${space.id}）${track ? `，负责任务线「${track.name}」（track_id: ${track.id}）` : ''}，担任角色：**${role}**${focus ? `（专属侧重点：${focus}）` : ''}。`,
    `空间总目标：${space.goal}`,
    ...(track?.goal && track.goal !== space.goal ? [`本任务线子目标：${track.goal}`] : []),
    ...(track?.cwd || space.cwd ? [`工作目录${config?.enabled ? '（请严格在此隔离目录内修改）' : ''}：${track?.cwd || space.cwd}`] : []),
    `空间全局约束（红线）：\n${globalCriteria}`,
    ...(trackCriteria ? [`本任务线专属验收标准：\n${trackCriteria}`] : []),
    ...(config?.enabled && config.protectedNote?.trim() ? [`安全护栏：${config.protectedNote.trim()}`] : []),
  ]

  if (role === 'executor') {
    lines.push([
      '执行者协作协议：',
      '0. 收到协议卡后请简短确认，在用户明确下达开工指令前不要自行修改代码或持续执行任务。',
      config?.enabled ? '1. 仅在指定工作目录（或独立 worktree）内修改代码与跑测试，绝不直接覆盖或重启正在协调本次任务的线上端口（如 4318）。' : '1. 在本任务线指定目录中修改并验证代码。',
      `2. 提交交付前必须完成构建与测试（如 pnpm check）${requireVisual ? `，并调用 MCP 工具 rh_verify_preview（隔离预览端口 ${previewPort}）确保真实浏览器视觉与布局回归全部通过` : ''}。`,
      '3. 确认满足所有标准后，调用 MCP rh_submit_delivery（带 space_id / track_id）或在最终回复末尾单独一行写 [RH:DELIVER] 触发独立验收；对于分批多轮长任务，每完成一个里程碑/批次也可调用 rh_submit_delivery 或写 [RH:DELIVER] 邀请审计员阶段抽检。',
      '4. 对审计意见可用证据提出不同判断。遇到重大分歧、危险操作或需要拍板时，立即通过 rh_ask_user 请求人类决策。',
    ].join('\n'))
  } else if (role === 'auditor') {
    lines.push([
      '审计员协作协议：',
      `1. 独立核对目标、代码/测试证据${requireVisual ? `及 rh_verify_preview（端口 ${previewPort}）生成的真实浏览器截图与几何检查结果` : ''}，不代为修改代码。`,
      ...(focus ? [`2. 重点把关你的专属职责维度：${focus}。`] : []),
      '3. 区分证据、疑点和偏好，回应执行者的反证。验收结论用 rh_submit_verdict 或指定 JSON 格式提交（approve / rework / ask_user）。运行中按本次巡检请求的结论格式回复，可讨论的意见用 suggest。',
    ].join('\n'))
  } else {
    lines.push([
      '空间公共角色协作协议：',
      '1. 你横跨当前空间的所有并行任务线，可随时调用 rh_get_progress 查看全空间进度与卡点。',
      '2. 如需规划下一轮自举迭代任务，可调用 rh_manage_backlog 追加优先级待办；如需跨任务线通知，可调用 rh_send_message（目标可填 track:<track_id> 或 all）。',
    ].join('\n'))
  }

  if (mcpUrl) {
    lines.push(`RHarness MCP 端点：${mcpUrl}（可用工具：rh_get_task / rh_get_progress / rh_submit_delivery / rh_submit_verdict / rh_verify_preview / rh_manage_backlog / rh_send_message / rh_ask_user）。`)
  }
  return lines.join('\n\n')
}

// ---- 3. Headless Browser Detection & Minimal CDP Client (Node 24 native WebSocket) ----

export function findHeadlessBrowser(): string | undefined {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ]
  return candidates.find(p => p && existsSync(p))
}

async function pickFreePort(preferred: number, maxScan = 20): Promise<number> {
  const tryPort = (port: number) => new Promise<number | null>(resolvePort => {
    const srv = createServer()
    srv.unref()
    srv.once('error', () => resolvePort(null))
    srv.listen(port, '127.0.0.1', () => {
      const addr = srv.address()
      const bound = typeof addr === 'object' && addr ? addr.port : port
      srv.close(() => resolvePort(bound))
    })
  })
  if (preferred > 0) {
    for (let p = preferred; p < preferred + maxScan; p++) {
      const got = await tryPort(p)
      if (got !== null) return got
    }
  }
  const ephemeral = await tryPort(0)
  if (ephemeral === null) throw new Error('无法分配本地空闲端口')
  return ephemeral
}

/** Minimal Chrome DevTools Protocol client over Node 24 native WebSocket for headless Visual QA. */
class SimpleCdpSession {
  private readonly ws: WebSocket
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  readonly pageErrors: string[] = []
  readonly consoleErrors: string[] = []

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number
          result?: unknown
          error?: { message?: string }
          method?: string
          params?: Record<string, unknown>
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id)
          if (entry) {
            this.pending.delete(msg.id)
            if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'))
            else entry.resolve(msg.result)
          }
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined
          this.pageErrors.push(details?.exception?.description || details?.text || 'Uncaught page exception')
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const args = (msg.params?.args as Array<{ value?: unknown; description?: string }> | undefined) ?? []
          const txt = args.map(a => String(a.value ?? a.description ?? '')).join(' ').trim()
          if (txt && !/favicon\.ico/i.test(txt)) this.consoleErrors.push(txt)
        }
      } catch {}
    })
  }

  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<SimpleCdpSession> {
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket 连接超时')), timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(timer); res() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); rej(new Error('CDP WebSocket 连接失败')) }, { once: true })
    })
    return new SimpleCdpSession(ws)
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rej(new Error(`CDP ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); res(v as T) },
        reject: e => { clearTimeout(timer); rej(e) },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evalJson<T>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', {
      expression: `(() => { ${expression} })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'Runtime.evaluate exception')
    }
    return res.result?.value as T
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

async function waitForHttp(url: string, timeoutMs = 20_000, headers?: Record<string, string>): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(2000) })
      if (res.ok) return true
    } catch {}
    await delay(250)
  }
  return false
}

// ---- 4. Real Headless Browser Visual & Geometry QA ----

export async function runVisualQaOnUrl(opts: {
  baseUrl: string
  cwd: string
  screenshotDir: string
  browserPath?: string
}): Promise<VisualQaReport> {
  const startedAt = Date.now()
  const runId = `qa-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomUUID().slice(0, 6)}`
  const outDir = join(opts.screenshotDir, runId)
  mkdirSync(outDir, { recursive: true })

  const browser = opts.browserPath ?? findHeadlessBrowser()
  const checks: VisualQaCheck[] = []
  const screenshots: Array<{ name: string; label: string; path: string }> = []
  const errors: string[] = []

  if (!browser) {
    const report: VisualQaReport = {
      ok: false,
      runId,
      at: Date.now(),
      cwd: opts.cwd,
      stagingUrl: opts.baseUrl,
      durationMs: Date.now() - startedAt,
      checks: [{ id: 'browser_available', label: '本地无头浏览器可用', passed: false, detail: '未找到 Chrome / Edge / Chromium' }],
      screenshots,
      errors: ['未找到本地 Chrome / Edge / Chromium 可执行文件'],
      markdown: '❌ 视觉回归失败：未找到本地 Chrome / Edge / Chromium 可执行文件。',
    }
    return report
  }

  const debugPort = await pickFreePort(0)
  const profileDir = mkdtempSync(join(tmpdir(), 'rh-visual-qa-'))
  let proc: ChildProcess | undefined
  let cdp: SimpleCdpSession | undefined

  try {
    proc = spawn(browser, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--window-size=1280,860',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ], { windowsHide: true, stdio: 'ignore' })

    const cdpReady = await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 12_000)
    if (!cdpReady) throw new Error('无头浏览器 CDP 调试端口启动超时')

    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(4000) })
      .then(r => r.json() as Promise<Array<{ type: string; webSocketDebuggerUrl?: string }>>)
    let wsUrl = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl
    if (!wsUrl) {
      const created = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(4000) })
        .then(r => r.json() as Promise<{ webSocketDebuggerUrl?: string }>)
      wsUrl = created.webSocketDebuggerUrl
    }
    if (!wsUrl) throw new Error('未能获取浏览器页面 CDP WebSocket 地址')

    cdp = await SimpleCdpSession.connect(wsUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    })

    const capture = async (name: string, label: string) => {
      const shot = await cdp!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
      const filePath = join(outDir, `${name}.png`)
      writeFileSync(filePath, Buffer.from(shot.data, 'base64'))
      screenshots.push({ name, label, path: filePath })
    }

    const navigateAndWait = async (hash: string) => {
      await cdp!.send('Page.navigate', { url: `${opts.baseUrl.replace(/\/+$/, '')}/${hash}` })
      await delay(1400)
      // Wait up to 4s for initial federation root to render
      for (let i = 0; i < 12; i++) {
        const ready = await cdp!.evalJson<boolean>(`
          const root = document.querySelector('.rh-federation');
          const txt = document.body.innerText || '';
          return Boolean(root) && !txt.includes('正在发现原生会话');
        `)
        if (ready) break
        await delay(300)
      }
      await delay(300)
    }

    // 1. Check #federation (Native Chats)
    await navigateAndWait('#federation')
    const fedMetrics = await cdp.evalJson<{
      hasBroker: boolean
      stuck: boolean
      overflowX: number
      auditOpen: string | null
    }>(`
      const root = document.querySelector('.rh-federation');
      const grid = document.querySelector('.rf-grid');
      return {
        hasBroker: (document.body.innerText || '').includes('协调中介'),
        stuck: (document.body.innerText || '').includes('正在发现原生会话'),
        overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        auditOpen: grid ? grid.getAttribute('data-audit-open') : null,
      };
    `)
    await capture('01-federation-chats', '协调中介 · 原生对话')
    checks.push(
      { id: 'federation_loaded', label: '原生对话页签正常加载且未卡在发现中', passed: fedMetrics.hasBroker && !fedMetrics.stuck, detail: `hasBroker=${fedMetrics.hasBroker}, stuck=${fedMetrics.stuck}` },
      { id: 'federation_overflow', label: '原生对话页无横向溢出', passed: fedMetrics.overflowX <= 2, detail: `overflowX=${fedMetrics.overflowX}px` },
    )

    // 2. Check #spaces (Collaboration Spaces + CreateSpaceModal + DirectoryPickerModal)
    await navigateAndWait('#spaces')
    const spaceMetrics = await cdp.evalJson<{
      overflowX: number
      hasNewSpaceBtn: boolean
      timelineDotOverlap: boolean
    }>(`
      const btns = [...document.querySelectorAll('button')];
      const hasNewSpaceBtn = btns.some(b => (b.textContent || '').includes('新建协作空间'));
      const logItems = [...document.querySelectorAll('.rf-log li')];
      const timelineDotOverlap = logItems.some(li => {
        const padLeft = parseFloat(getComputedStyle(li).paddingLeft || '0');
        return padLeft < 12;
      });
      return {
        overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        hasNewSpaceBtn,
        timelineDotOverlap,
      };
    `)
    await capture('02-spaces-overview', '协作空间总览')
    checks.push(
      { id: 'spaces_overflow', label: '协作空间页无横向溢出', passed: spaceMetrics.overflowX <= 2, detail: `overflowX=${spaceMetrics.overflowX}px` },
      { id: 'timeline_dot_layout', label: '动态时间线圆点无压字错位', passed: !spaceMetrics.timelineDotOverlap },
    )

    if (spaceMetrics.hasNewSpaceBtn) {
      await cdp.evalJson<void>(`
        const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('新建协作空间'));
        btn?.click();
      `)
      await delay(500)
      const modalMetrics = await cdp.evalJson<{
        modalWidth: number
        defaultTrackDrafts: number
        doubleBorderInputs: number
      }>(`
        const modal = document.querySelector('.dt-modal.rf-dialog');
        const rect = modal ? modal.getBoundingClientRect() : { width: 0 };
        const drafts = document.querySelectorAll('[role="dialog"] .rf-track-draft').length;
        const innerInputs = [...document.querySelectorAll('.rf-dialog .dt-input input')];
        const doubleBorderInputs = innerInputs.filter(el => parseFloat(getComputedStyle(el).borderTopWidth || '0') > 0).length;
        return { modalWidth: Math.round(rect.width), defaultTrackDrafts: drafts, doubleBorderInputs };
      `)
      await capture('03-create-space-modal', '新建协作空间弹窗')
      checks.push(
        { id: 'modal_width', label: '新建协作空间弹窗宽度正常 (>=480px)', passed: modalMetrics.modalWidth >= 480, detail: `width=${modalMetrics.modalWidth}px` },
        { id: 'default_zero_tracks', label: '新建空间默认 0 条预填任务线', passed: modalMetrics.defaultTrackDrafts === 0, detail: `drafts=${modalMetrics.defaultTrackDrafts}` },
        { id: 'no_double_input_borders', label: '表单输入框无双层嵌套边框', passed: modalMetrics.doubleBorderInputs === 0, detail: `doubleBorders=${modalMetrics.doubleBorderInputs}` },
      )

      // Open directory browser modal to verify width & non-wrapping breadcrumbs
      await cdp.evalJson<void>(`
        const advanced = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || '').includes('高级创建'));
        advanced?.click();
      `)
      await delay(300)
      const openedDir = await cdp.evalJson<boolean>(`
        const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || '').includes('浏览'));
        if (!btn) return false;
        btn.click();
        return true;
      `)
      if (openedDir) {
        await delay(900)
        const dirMetrics = await cdp.evalJson<{
          dirModalWidth: number
          maxCrumbHeight: number
        }>(`
          const modal = document.querySelector('.dt-modal.rf-dir-modal');
          const rect = modal ? modal.getBoundingClientRect() : { width: 0 };
          const crumbs = [...document.querySelectorAll('.rf-dir-crumb-item')];
          const maxCrumbHeight = crumbs.reduce((m, el) => Math.max(m, Math.round(el.getBoundingClientRect().height)), 0);
          return { dirModalWidth: Math.round(rect.width), maxCrumbHeight };
        `)
        await capture('04-directory-picker', '跨机器目录浏览器弹窗')
        checks.push(
          { id: 'dir_modal_width', label: '目录选择弹窗宽度正常 (>=600px)', passed: dirMetrics.dirModalWidth >= 600, detail: `width=${dirMetrics.dirModalWidth}px` },
          { id: 'dir_crumbs_single_line', label: '目录面包屑不折成竖排 (单节高度<=38px)', passed: dirMetrics.maxCrumbHeight <= 38, detail: `maxHeight=${dirMetrics.maxCrumbHeight}px` },
        )
      }
    }

    // 3. Runtime / Page Errors check
    const runtimeErrors = [...cdp.pageErrors, ...cdp.consoleErrors]
    checks.push({
      id: 'zero_runtime_errors',
      label: '页面零未捕获异常与控制台错误',
      passed: runtimeErrors.length === 0,
      ...(runtimeErrors.length ? { detail: runtimeErrors.slice(0, 3).join(' | ') } : {}),
    })
    errors.push(...runtimeErrors)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    errors.push(msg)
    checks.push({ id: 'visual_qa_runner', label: '无头浏览器巡检执行', passed: false, detail: msg })
  } finally {
    cdp?.close()
    if (proc?.pid) {
      try { proc.kill('SIGTERM') } catch {}
      setTimeout(() => { try { proc?.kill('SIGKILL') } catch {} }, 1000).unref()
    }
    try { rmSync(profileDir, { recursive: true, force: true }) } catch {}
  }

  const ok = checks.length > 0 && checks.every(c => c.passed)
  const lines = [
    `${ok ? '✅' : '❌'} **隔离预览视觉回归${ok ? '通过' : '未通过'}**（${opts.baseUrl}，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`,
    '',
    ...checks.map(c => `- ${c.passed ? '✓' : '✗'} ${c.label}${c.detail ? `（${c.detail}）` : ''}`),
    ...(screenshots.length
      ? ['', '**截图证据**：', ...screenshots.map(s => `- ${s.label}：![${s.label}](<${s.path}>)`)]
      : []),
  ]
  return {
    ok,
    runId,
    at: Date.now(),
    cwd: opts.cwd,
    stagingUrl: opts.baseUrl,
    durationMs: Date.now() - startedAt,
    browser,
    checks,
    screenshots,
    errors,
    markdown: lines.join('\n'),
  }
}

// ---- 5. Isolated Staging Preview Server Launcher + Visual QA ----

export async function verifyCandidatePreview(opts: {
  cwd: string
  screenshotRoot: string
  port?: number
  existingUrl?: string
}): Promise<VisualQaReport> {
  if (opts.existingUrl?.trim()) {
    return runVisualQaOnUrl({
      baseUrl: opts.existingUrl.trim(),
      cwd: opts.cwd,
      screenshotDir: opts.screenshotRoot,
    })
  }
  const absCwd = resolve(opts.cwd.trim())
  const entry = join(absCwd, 'lib', 'standalone.js')
  if (!existsSync(entry)) {
    const runId = `qa-missing-${randomUUID().slice(0, 6)}`
    return {
      ok: false,
      runId,
      at: Date.now(),
      cwd: absCwd,
      stagingUrl: '',
      durationMs: 0,
      checks: [{ id: 'candidate_built', label: '候选构建产物存在 (lib/standalone.js)', passed: false, detail: `未找到 ${entry}，请先运行 pnpm build 或 pnpm check` }],
      screenshots: [],
      errors: [`未找到构建产物 ${entry}`],
      markdown: `❌ 隔离预览启动失败：未找到 \`${entry}\`，请先在该工作目录运行 \`pnpm check\`。`,
    }
  }

  const stagingPort = await pickFreePort(opts.port ?? 4319)
  const stagingStateDir = mkdtempSync(join(tmpdir(), 'rh-staging-state-'))
  const stagingUrl = `http://127.0.0.1:${stagingPort}`
  let child: ChildProcess | undefined
  const stderrChunks: string[] = []

  try {
    child = spawn(process.execPath, [
      entry,
      '--host', '127.0.0.1',
      '--port', String(stagingPort),
      '--state-dir', stagingStateDir,
    ], {
      cwd: absCwd,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, RHARNESS_DISABLE_CLUSTER_UPDATE: '1' },
    })
    child.stderr?.on('data', chunk => {
      if (stderrChunks.length < 20) stderrChunks.push(String(chunk))
    })

    const ready = await waitForHttp(`${stagingUrl}/`, 30_000)
    if (!ready) {
      const tail = stderrChunks.join('').trim().slice(-600)
      throw new Error(`候选预览服务 (${stagingUrl}) 启动超时${tail ? `：${tail}` : ''}`)
    }

    return await runVisualQaOnUrl({
      baseUrl: stagingUrl,
      cwd: absCwd,
      screenshotDir: opts.screenshotRoot,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      runId: `qa-err-${randomUUID().slice(0, 6)}`,
      at: Date.now(),
      cwd: absCwd,
      stagingUrl,
      durationMs: 0,
      checks: [{ id: 'staging_boot', label: '隔离预览服务启动', passed: false, detail: msg }],
      screenshots: [],
      errors: [msg],
      markdown: `❌ 隔离预览失败：${msg}`,
    }
  } finally {
    if (child?.pid) {
      try { child.kill('SIGTERM') } catch {}
      await delay(300)
      try { child.kill('SIGKILL') } catch {}
    }
    try { rmSync(stagingStateDir, { recursive: true, force: true }) } catch {}
  }
}
