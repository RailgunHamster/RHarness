import { readdir, lstat } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { gitOutput, nestedTeamRepository, projectFile } from './bridge-repository.ts'

type Repository = { path: string; root: string; head: string }
type Match = { repository: string; path: string; workspacePath: string; head: string }
const generated = new Set(['node_modules', 'target', 'obj', 'Intermediate', 'DerivedDataCache'])

/** Read-only, per coordinator turn. Search committed names at the actual team heads, including ignored nested repos. */
export class TeamWorkspace {
  private roots = new Map<string, Repository>()
  private files = new Map<string, Promise<string[]>>()
  private scan?: Promise<void>
  private partial = false
  constructor(
    private workspace: string,
    head: string,
    known: Repository[],
    private signal: AbortSignal,
  ) {
    this.roots.set('.', { path: '.', root: workspace, head })
    for (const repo of known) this.roots.set(repo.path, repo)
  }
  private async include(path: string) {
    if (path === '.') return this.roots.get('.')!
    const repo = await nestedTeamRepository(this.workspace, path)
    if (!this.roots.has(repo.path)) this.roots.set(repo.path, repo)
    return this.roots.get(repo.path)!
  }
  private async discover() {
    const queue = ['.']
    for (let i = 0; i < queue.length;) {
      this.signal.throwIfAborted()
      const results = await Promise.all(
        queue.slice(i, i + 24).map(async (path) => {
          try {
            const entries = await readdir(join(this.workspace, path), { withFileTypes: true })
            if (path !== '.' && entries.some((e) => e.name === '.git' && (e.isDirectory() || e.isFile())))
              await this.include(path)
            return entries
              .filter(
                (e) => e.isDirectory() && !e.isSymbolicLink() && !generated.has(e.name) && !e.name.startsWith('.'),
              )
              .map((e) => posix.join(path, e.name))
          } catch {
            this.partial = true
            return []
          }
        }),
      )
      // Process breadth first. A bounded scan can always be extended by an exact workspace path.
      i += results.length
      for (const children of results) {
        const remaining = 2048 - queue.length
        if (children.length > remaining) this.partial = true
        queue.push(...children.slice(0, remaining))
      }
    }
  }
  baseline(repository: string) {
    return this.roots.get(repository)!.head
  }
  async inventory() {
    await (this.scan ??= this.discover())
    return { repositories: [...this.roots.keys()].sort(), partial: this.partial }
  }
  private names(repo: Repository) {
    let names = this.files.get(repo.path)
    if (!names) {
      names = gitOutput(repo.root, ['ls-tree', '-rz', repo.head], this.signal)
        .then((text) =>
          text
            .split('\0')
            .filter((row) => row.startsWith('100'))
            .map((row) => row.slice(row.indexOf('\t') + 1)),
        )
        .catch(() => {
          this.signal.throwIfAborted()
          this.partial = true
          return []
        })
      this.files.set(repo.path, names)
    }
    return names
  }
  private async matches(target: string): Promise<Match[]> {
    const explicit = target.replaceAll('\\', '/').startsWith('./')
    target = target.replaceAll('\\', '/').replace(/^\.\//, '')
    await projectFile(this.workspace, target)
    await this.inventory()
    // Inspect exact ancestors even when a generated directory or the scan budget excluded them.
    let owner = this.roots.get('.')!
    for (let parent = posix.dirname(target); parent !== '.'; parent = posix.dirname(parent)) {
      const known = this.roots.get(parent)
      if (known) {
        owner = known
        break
      }
      const marker = await lstat(join(this.workspace, parent, '.git')).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e
      })
      if (marker?.isFile() || marker?.isDirectory()) {
        owner = await this.include(parent)
        break
      }
    }
    if (target.includes('/') || explicit) {
      const path = owner.path === '.' ? target : target.slice(owner.path.length + 1)
      const entry = await gitOutput(
        owner.root,
        ['--literal-pathspecs', 'ls-tree', '-z', owner.head, '--', path],
        this.signal,
      )
      if (entry.startsWith('100')) return [{ repository: owner.path, head: owner.head, path, workspacePath: target }]
      if (explicit) return []
    }
    const suffix: Match[] = []
    const name = posix.basename(target)
    for (const repo of this.roots.values()) {
      for (const path of await this.names(repo)) {
        if (path !== name && !path.endsWith('/' + name)) continue
        const workspacePath = posix.join(repo.path, path)
        if (path !== target && !workspacePath.endsWith('/' + target) && workspacePath !== target) continue
        const match = { repository: repo.path, path, workspacePath, head: repo.head }
        suffix.push(match)
      }
    }
    return suffix
  }
  async locate(target: string) {
    const matches = await this.matches(target)
    return { matches: matches.slice(0, 32), more: matches.length > 32, partial: this.partial }
  }
  async resolve(targets: string[], requested?: string, creating = false) {
    const inventory = await this.inventory()
    const selected = requested ? (await this.include(requested)).path : undefined
    if (!targets.length) {
      if (selected && creating) return selected
      if (this.roots.size === 1 && !inventory.partial) return '.'
      throw new Error(
        '工作区有多个仓库或清点未完成。请提供已有目标文件；全新文件请明确目标仓库。已发现：' +
          inventory.repositories.join(', '),
      )
    }
    let owners: string[] | undefined
    for (const target of targets) {
      const matches = await this.matches(target)
      if (!matches.length) throw new Error('当前提交中找不到目标文件：' + target + '。请核对交接文档中的源码路径。')
      const normalized = target.replaceAll('\\', '/').replace(/^\.\//, '')
      if (
        this.partial &&
        !selected &&
        !matches.some((m) => m.workspacePath === normalized && (normalized.includes('/') || target.startsWith('./')))
      )
        throw new Error(
          '仓库清点不完整，请用已核实的工作区相对路径确认 ' +
            target +
            '：' +
            matches
              .slice(0, 8)
              .map((m) => m.workspacePath)
              .join(', '),
        )
      const here = [...new Set(matches.map((m) => m.repository))]
      owners = owners ? owners.filter((p) => here.includes(p)) : here
    }
    if (selected && owners?.includes(selected)) return selected
    if (!selected && owners?.length === 1) return owners[0]!
    throw new Error(
      '目标文件归属有歧义、跨仓或与指定仓库不一致。请补充具体源码路径，跨仓修改请拆单。候选：' +
        (owners?.join(', ') || '无共同仓库'),
    )
  }
  async readReference(target: string, contains: string | undefined, offset: number) {
    const matches = await this.matches(target)
    if (matches.length !== 1)
      throw new Error(
        '请提供唯一的交接文档路径：' +
          matches
            .slice(0, 8)
            .map((m) => m.workspacePath)
            .join(', '),
      )
    const file = matches[0]!
    const repo = this.roots.get(file.repository)!
    const body = await gitOutput(repo.root, ['cat-file', 'blob', file.head + ':' + file.path], this.signal)
    const index = contains ? body.toLowerCase().indexOf(contains.toLowerCase()) : 0
    if (index < 0) return { path: file.workspacePath, found: false }
    const text = body.slice(index + offset, index + offset + 6500)
    const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].flatMap((m) => {
      const href = m[1]!.split('#')[0]!
      if (!href || /^(?:[\w+.-]+:|\/)/.test(href)) return []
      const path = posix.join(posix.dirname(file.workspacePath), href)
      return path === '..' || path.startsWith('../') ? [] : [path]
    })
    return {
      path: file.workspacePath,
      head: file.head,
      text,
      links: [...new Set(links)].slice(0, 40),
      remaining: Math.max(0, body.length - index - offset - text.length),
    }
  }
}
