import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const directory = dirname(fileURLToPath(import.meta.url))
const repo = resolve(directory, existsSync(join(directory, '../package.json')) ? '..' : '../..')

/** HTTP status returned by the plugin transport or by a rejected plugin command. */
export class PluginError extends Error {
  constructor(message: string, readonly status = 503) { super(message) }
}

/** An ordered JSON-lines client. Every process uses its own immutable assembly copy during signed updates. */
class Connection {
  private readonly queue: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = []
  private failed = false
  readonly closed: Promise<void>

  constructor(readonly child: ChildProcessWithoutNullStreams, directory: string) {
    this.closed = new Promise(resolve => child.once('close', () => {
      this.fail()
      try { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }) } catch { /* An antivirus scanner may still hold the retired binary. */ }
      resolve()
    }))
    child.on('error', () => this.fail())
    child.stdin.on('error', () => this.fail())
    child.stderr.resume()
    createInterface({ input: child.stdout }).on('line', line => {
      const entry = this.queue.shift()
      if (!entry) { this.fail(); return }
      clearTimeout(entry.timer)
      try {
        const frame = JSON.parse(line)
        if (frame.error) {
          const status = Number(frame.error.status)
          entry.reject(new PluginError(status >= 400 && status < 500 ? String(frame.error.message) : 'Native plugin request failed',
            status >= 400 && status <= 599 ? status : 503))
        } else if ('result' in frame) entry.resolve(frame.result)
        else throw new Error('Invalid response')
      } catch {
        entry.reject(new PluginError('Invalid native plugin response'))
        this.fail()
      }
    })
  }

  private fail() {
    if (this.failed) return
    this.failed = true
    for (const entry of this.queue.splice(0)) {
      clearTimeout(entry.timer)
      entry.reject(new PluginError('Native plugin unavailable'))
    }
    this.child.kill()
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.failed || !this.child.stdin.writable) return Promise.reject(new PluginError('Native plugin stopped'))
    if (this.queue.length >= 32) return Promise.reject(new PluginError('Native plugin busy', 429))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(), 15_000)
      this.queue.push({ resolve, reject, timer })
      this.child.stdin.write(JSON.stringify({ method, params }) + '\n')
    })
  }
}

/** Starts a node-local plugin on demand and drains its accepted work before shutdown. */
export class ManagedPlugin {
  private connection?: Promise<Connection>
  private stopping = false

  constructor(private stateDir: string, private id: string, private args: string[],
    private env: NodeJS.ProcessEnv = {}) {}

  private async open(): Promise<Connection> {
    const platform = ({ win32: 'win', darwin: 'osx', linux: 'linux' } as Record<string, string>)[process.platform]
    const target = platform + '-' + process.arch
    const name = platform === 'win' ? 'RHarness.Assistant.exe' : 'RHarness.Assistant'
    const built = join(repo, 'lib/native/assistant')
    const dev = join(repo, '.artifacts/native/assistant')
    const root = (process.env.VITEST ? [dev, built] : [built, dev]).find(path => existsSync(join(path, target, name)))
    if (!root) throw new PluginError('Missing native plugin. Build or install the RHarness release.')
    const directory = mkdtempSync(join(tmpdir(), 'rh-managed-'))
    let link: Connection
    try {
      const executable = join(directory, name)
      copyFileSync(join(root, target, name), executable)
      chmodSync(executable, 0o700)
      const child = spawn(executable, this.args, {
        cwd: repo, env: { ...process.env, ...this.env, RHARNESS_STATE_DIR: this.stateDir,
          RHARNESS_DISCOVERY_DRIVER: join(root, 'drivers/evaluate.mjs') }, windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      link = new Connection(child, directory)
    } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error }
    const owner = this.connection
    void link.closed.then(() => { if (this.connection === owner) this.connection = undefined })
    try {
      const profile = await link.request('describe', {}) as { protocol: number; id: string; methods: string[] }
      if (profile.protocol !== 1 || profile.id !== this.id || !profile.methods.includes('lifecycle.drain'))
        throw new PluginError('Incompatible native plugin')
      return link
    } catch (error) { link.child.kill(); throw error }
  }

  async request(method: string, params: unknown = {}) {
    if (this.stopping) throw new PluginError('Node is stopping')
    if (!this.connection) {
      const started = Promise.resolve().then(() => this.open())
      this.connection = started
      void started.catch(() => { if (this.connection === started) this.connection = undefined })
    }
    return (await this.connection).request(method, params)
  }

  async stop() {
    this.stopping = true
    if (!this.connection) return
    const link = await this.connection.catch(() => undefined)
    if (!link) return
    try {
      while (!(await link.request('lifecycle.drain', {}) as { idle: boolean }).idle) await delay(150)
    } finally {
      link.child.stdin.end()
      await link.closed
    }
  }
}
