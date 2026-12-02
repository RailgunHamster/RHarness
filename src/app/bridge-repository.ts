import { execFile, spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const gitOptions = [
  '--no-replace-objects',
  '-c',
  'core.longpaths=true',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'user.name=RHarness',
  '-c',
  'user.email=rharness@localhost',
]

export async function gitOutput(cwd: string, args: string[], signal?: AbortSignal) {
  const { stdout } = await exec('git', [...gitOptions, ...args], {
    cwd,
    signal,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}
async function git(cwd: string, args: string[], signal?: AbortSignal) {
  return (await gitOutput(cwd, args, signal)).trimEnd()
}

export async function bridgeRepository(path: string) {
  if (!isAbsolute(path)) throw new Error('请选择本机 Git 项目的绝对路径')
  const root = await realpath(await git(path, ['rev-parse', '--show-toplevel']))
  const head = await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
  return { root, head }
}

export interface ProjectDirectoryPage {
  path: string | null
  parent: string | null
  folders: { name: string; path: string }[]
  repository: string | null
  hasGitMarker: boolean
}

function localDirectory(path: string) {
  // A Windows drive-relative path, UNC share or device namespace is not a local drive selection.
  return isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
}

export async function browseProjectDirectories(repoDir: string, requested: string | null, locations = false): Promise<ProjectDirectoryPage> {
  const start = dirname(repoDir)
  if (locations) {
    const drives = process.platform === 'win32'
      ? Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => letter + ':\\') : ['/']
    const paths = [...new Set([start, homedir(), ...drives])]
    const folders = await Promise.all(paths.map(async path =>
      localDirectory(path) && await stat(path).then(s => s.isDirectory(), () => false) ? { name: path, path } : null))
    return { path: null, parent: null, folders: folders.filter(f => f !== null), repository: null, hasGitMarker: false }
  }
  const target = requested ?? start
  if (!localDirectory(target)) throw new Error('请选择节点上的绝对目录路径 / Select a local absolute directory')
  const path = await realpath(target)
  if (!localDirectory(path)) throw new Error('该目录指向节点外的位置 / Directory resolves outside the node')
  const entries = await readdir(path, { withFileTypes: true })
  const folders = await Promise.all(entries.filter(e => e.name !== '.git' && (e.isDirectory() || e.isSymbolicLink())).map(async e => {
    const child = join(path, e.name)
    if (e.isSymbolicLink() && !await stat(child).then(s => s.isDirectory(), () => false)) return null
    return { name: e.name, path: child }
  }))
  const hasGitMarker = entries.some(e => e.name === '.git')
  const repo = hasGitMarker ? await bridgeRepository(path).catch(() => undefined) : undefined
  const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  return { path, parent: dirname(path) === path ? null : dirname(path),
    folders: folders.filter(f => f !== null).sort((a, b) => order.compare(a.name, b.name)),
    repository: repo && relative(path, repo.root) === '' ? repo.root : null, hasGitMarker }
}

/** Resolve an explicitly named nested checkout, never Git's implicit enclosing repository. */
export async function nestedTeamRepository(workspace: string, name: string) {
  const directory = await projectFile(workspace, name.replaceAll('\\', '/'))
  const { root, head } = await bridgeRepository(directory)
  if (relative(directory, root) !== '') throw new Error('请选择项目下独立 Git 仓库的根目录')
  return { path: relative(workspace, root).split(sep).join('/'), root, head }
}

export async function sameCandidateTree(root: string, base: string, candidate: string) {
  const trees = await git(root, ['rev-parse', base + '^{tree}', candidate + '^{tree}'])
  const [original, submitted] = trees.split(/\r?\n/)
  return !!original && original === submitted
}

export const teamBranch = (id: string) => 'rharness/team-' + id
export async function checkoutWorker(
  root: string,
  parent: string,
  directory: string,
  label: string,
  signal: AbortSignal,
  prior?: string,
) {
  await mkdir(directory, { recursive: true })
  const cwd = await mkdtemp(join(directory, label.slice(0, 8) + '-'))
  await git(
    directory,
    ['clone', '--no-local', '--no-checkout', '--no-tags', '-c', 'core.longpaths=true', '--', root, cwd],
    signal,
  )
  if (prior) await git(cwd, ['fetch', '--no-tags', 'origin', prior], signal)
  await git(cwd, ['checkout', '--detach', parent], signal)
  await git(cwd, ['remote', 'remove', 'origin'], signal)
  return cwd
}

export async function candidateCommit(
  root: string,
  cwd: string,
  base: string,
  title: string,
  ref: string,
  signal: AbortSignal,
) {
  if (await git(cwd, ['ls-files', '-u'], signal)) throw new Error('Worker 工作区存在未解决的合并冲突')
  await git(cwd, ['add', '-A'], signal)
  const tree = await git(cwd, ['write-tree'], signal)
  const sha = await git(cwd, ['commit-tree', tree, '-p', base, '-m', title], signal)
  await git(cwd, ['update-ref', ref, sha], signal)
  await git(root, ['fetch', '--no-tags', '--no-write-fetch-head', '--', cwd, ref + ':' + ref], signal)
  if ((await git(root, ['rev-parse', ref], signal)) !== sha)
    throw new Error('The submitted candidate changed during transfer')
  return { sha, tree }
}

export async function integrateCandidate(
  root: string,
  base: string,
  head: string,
  candidate: string,
  title: string,
  signal: AbortSignal,
) {
  if (base === head) return { sha: candidate }
  try {
    const tree = await git(root, ['merge-tree', '--write-tree', head, candidate], signal)
    return { sha: await git(root, ['commit-tree', tree, '-p', head, '-m', title], signal) }
  } catch (err) {
    if ((err as { code?: number }).code === 1 && (err as { stdout?: string }).stdout?.includes('CONFLICT'))
      return { conflict: true }
    throw err
  }
}

export async function publishCandidate(root: string, branch: string, base: string, candidate: string) {
  const ref = 'refs/heads/' + branch
  const current = await git(root, ['rev-parse', '--verify', ref])
  if (current === candidate) return // Replay following a crash after update-ref.
  if (current !== base) throw new Error('团队分支已在工作台外变更，请核对分支后继续')
  const checkouts = await git(root, ['worktree', 'list', '--porcelain'])
  if (checkouts.split(/\r?\n/).includes('branch ' + ref))
    throw new Error('团队分支正在工作区中检出。请先切到其他分支，再继续发布已通过审计的提交。')
  await git(root, ['update-ref', ref, candidate, base])
}

export async function pinReview(root: string, team: string, job: string, sha: string, signal: AbortSignal) {
  await git(root, ['update-ref', 'refs/rharness/reviews/' + team + '/' + job + '/' + sha, sha], signal)
}

export async function createTeamBranch(root: string, branch: string, head: string) {
  const ref = 'refs/heads/' + branch
  try {
    await git(root, ['update-ref', ref, head, '0'.repeat(head.length)])
  } catch (err) {
    if ((await git(root, ['rev-parse', '--verify', ref])) !== head) throw err
  }
}

export async function inspectCandidate(
  root: string,
  base: string,
  sha: string,
  kind: 'files' | 'diff' | 'read' | 'check',
  path: string,
  offset: number,
  signal: AbortSignal,
) {
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || path.split('/').includes('..'))
    throw new Error('Use a repository-relative path')
  const paths = path ? ['--', ':(literal)' + path] : ['--']
  const args =
    kind === 'read'
      ? ['cat-file', 'blob', sha + ':' + path]
      : kind === 'files'
        ? ['diff', '--name-status', base, sha, ...paths]
        : ['diff', '--no-ext-diff', '--no-textconv', ...(kind === 'check' ? ['--check'] : []), base, sha, ...paths]
  try {
    const output = await gitOutput(root, args, signal)
    return {
      sha,
      offset,
      text: output.slice(offset, offset + 20000),
      remaining: Math.max(0, output.length - offset - 20000),
      ok: true,
    }
  } catch (err) {
    if (kind === 'check' && (err as { stdout?: string }).stdout)
      return { sha, ok: false, text: String((err as { stdout: string }).stdout).slice(0, 20000) }
    throw err
  }
}

export async function projectFile(cwd: string, path: string) {
  const parts = path.split('/')
  if (
    parts.some(
      (p) =>
        !p ||
        p === '.' ||
        p === '..' ||
        /[\\:\x00-\x1f<>"|?*~]|[ .]$/.test(p) ||
        p.toLowerCase() === '.git' ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p),
    )
  )
    throw new Error('Use a project-relative file path')
  let current = cwd
  for (const part of parts) {
    current = join(current, part)
    const stat = await lstat(current).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
      return undefined
    })
    if (stat?.isSymbolicLink()) throw new Error('Symbolic links are outside the file tool scope')
  }
  return current
}

export async function workerFiles(cwd: string, offset: number, signal: AbortSignal) {
  const names = (await gitOutput(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], signal))
    .split('\0')
    .filter(Boolean)
  return { files: names.slice(offset, offset + 200), remaining: Math.max(0, names.length - offset - 200) }
}
export async function searchWorkerFiles(cwd: string, query: string, offset: number, signal: AbortSignal) {
  try {
    const matches = await gitOutput(
      cwd,
      ['grep', '--no-textconv', '--untracked', '-n', '-I', '-F', '-e', query, '--', '.'],
      signal,
    )
    return { text: matches.slice(offset, offset + 20000), remaining: Math.max(0, matches.length - offset - 20000) }
  } catch (err) {
    if ((err as { code?: number }).code === 1) return { text: '', remaining: 0 }
    throw err
  }
}
export async function readWorkerFile(cwd: string, path: string, offset: number, signal: AbortSignal) {
  const file = await projectFile(cwd, path)
  const stat = await lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
    return undefined
  })
  if (!stat) {
    const name = path.split('/').at(-1)!.replace(/\[/g, '[[]')
    const matches = await gitOutput(
      cwd,
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ':(icase,glob)**/' + name],
      signal,
    )
    const candidates = matches.split('\0').filter(Boolean).slice(0, 20)
    return {
      ok: false,
      path,
      error: 'File not found in this checkout. Check the candidate paths or use list_files.',
      candidates,
    }
  }
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Select a text file under 8 MiB')
  const text = await readFile(file, 'utf8')
  return { text: text.slice(offset, offset + 30000), remaining: Math.max(0, text.length - offset - 30000) }
}
export async function editWorkerFile(
  cwd: string,
  path: string,
  edit: { content?: string; before?: string; after?: string; remove?: boolean },
  signal: AbortSignal,
) {
  const file = await projectFile(cwd, path)
  signal.throwIfAborted()
  if (edit.remove) {
    await unlink(file)
    return { path, removed: true }
  }
  let content = edit.content
  if (content === undefined && edit.before && edit.after !== undefined) {
    const original = await readFile(file, 'utf8'),
      at = original.indexOf(edit.before)
    if (at < 0 || original.indexOf(edit.before, at + 1) >= 0)
      throw new Error('The text to replace must match exactly once')
    content = original.slice(0, at) + edit.after + original.slice(at + edit.before.length)
  }
  if (content === undefined) throw new Error('Supply content or one exact before/after replacement')
  await mkdir(dirname(file), { recursive: true })
  const temporary = join(dirname(file), '.rh-write-' + randomUUID())
  const existing = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
    return undefined
  })
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: existing?.mode ?? 0o644, signal })
    signal.throwIfAborted()
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
  }
  return { path, bytes: Buffer.byteLength(content) }
}
export async function workerTestRevision(cwd: string, signal: AbortSignal) {
  await git(cwd, ['add', '-A'], signal)
  return git(cwd, ['commit-tree', await git(cwd, ['write-tree'], signal), '-m', 'Check working files'], signal)
}

export const teamImages = ['node:24', 'python:3', 'golang:latest', 'rust:latest'] as const
const dockerEndpoint = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock'

export async function checkTeamRunner(requirement: string, signal: AbortSignal) {
  if (requirement === 'inspection') return
  if (!teamImages.some((image) => image === requirement))
    return (
      '本工作组的测试工具仅支持 Linux Docker，无法执行 ' +
      requirement +
      ' 正式验收。源码可以单独修改，正式验收仍待执行。'
    )
  try {
    const { stdout } = await exec(
      'docker',
      ['--host', dockerEndpoint, 'image', 'inspect', '--format', '{{.Os}}', requirement],
      { signal, timeout: 5000, windowsHide: true },
    )
    if (stdout.trim() === 'linux') return
  } catch {
    signal.throwIfAborted()
  }
  return '无法使用本机 Linux Docker 镜像 ' + requirement + '。请检查服务及本地镜像；要求的测试尚未运行。'
}

// Send only tracked candidate files on stdin. Project code runs without host mounts or credentials.
export async function testCandidate(root: string, sha: string, image: string, argv: string[], outer: AbortSignal) {
  const name = 'rharness-audit-' + randomUUID()
  const endpoint = dockerEndpoint
  const signal = AbortSignal.any([outer, AbortSignal.timeout(120000)])
  const archive = spawn('git', [...gitOptions, 'archive', sha], {
    cwd: root,
    signal,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const proc = spawn(
    'docker',
    [
      '--host',
      endpoint,
      'run',
      '--rm',
      '--name',
      name,
      '--pull=never',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--pids-limit=128',
      '--memory=768m',
      '--cpus=1',
      '--user=65534:65534',
      '--tmpfs',
      '/tmp:rw,exec,size=384m,mode=1777',
      '-e',
      'HOME=/tmp',
      '-w',
      '/tmp',
      '-i',
      '--entrypoint',
      'sh',
      image,
      '-c',
      'mkdir project && cd project && tar -xf - && exec "$@"',
      'audit',
      ...argv,
    ],
    { signal, windowsHide: true },
  )
  let output = ''
  const collect = (buf: Buffer) => {
    output = (output + buf.toString()).slice(-24000)
  }
  proc.stdout.on('data', collect)
  proc.stderr.on('data', collect)
  proc.stdin.on('error', () => {}) // Docker can exit before consuming the archive.
  archive.stdout.pipe(proc.stdin)
  const end = (child: typeof archive | typeof proc) =>
    new Promise<number | null>((ok, fail) => {
      child.once('error', fail)
      child.once('close', ok)
    })
  try {
    const exit = end(proc)
    const zipped = end(archive)
    void exit.finally(() => archive.kill()).catch(() => {})
    const [code, archiveCode] = await Promise.all([exit, zipped])
    return { sha, code, ran: code !== 125 && archiveCode === 0, output }
  } catch (err) {
    outer.throwIfAborted()
    return { sha, ran: false, output: String(err) }
  } finally {
    archive.kill()
    if (signal.aborted)
      await exec('docker', ['--host', endpoint, 'rm', '-f', name], { windowsHide: true, timeout: 5000 }).catch(() => {})
  }
}
