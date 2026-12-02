import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ClusterReleaseEnvelope } from '../app/cluster-update-and-backup.ts'

const directory = dirname(fileURLToPath(import.meta.url))
const repo = resolve(directory, existsSync(join(directory, '../package.json')) ? '..' : '../..')

/** HTTP status returned by the plugin transport or by a rejected plugin command. */
export class PluginError extends Error {
  constructor(message: string, readonly status = 503) { super(message) }
}

/** Multiplexes requests over the private pipe to the Rust kernel and matches concurrent replies by ID. */
class Connection {
  private sequence = 0
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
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
      let frame
      try { frame = JSON.parse(line) } catch { this.fail(); return }
      if (!Number.isSafeInteger(frame?.id)) { this.fail(); return }
      const entry = this.pending.get(frame.id)
      if (!entry) return
      this.pending.delete(frame.id)
      clearTimeout(entry.timer)
      try {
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
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new PluginError('Native plugin unavailable'))
    }
    this.pending.clear()
    this.child.kill()
  }

  request(plugin: string, method: string, params: unknown): Promise<unknown> {
    if (this.failed || !this.child.stdin.writable) return Promise.reject(new PluginError('Native plugin stopped'))
    if (this.pending.size >= 32) return Promise.reject(new PluginError('Native plugin busy', 429))
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new PluginError('Native request timed out'))
      }, 30_000)
      this.pending.set(id, {resolve, reject, timer})
      this.child.stdin.write(JSON.stringify({ id, plugin, method, params }) + '\n')
    })
  }
}

interface PluginProfile { version: number; plugins: {id:string;program:string;revision:string;routes:Record<string,string>}[] }

function installed(deployment?: string) {
  const platform = ({ win32: 'win', darwin: 'osx', linux: 'linux' } as Record<string, string>)[process.platform]
  const target = platform + '-' + process.arch
  const built = join(repo, 'lib/native/assistant')
  const dev = join(repo, '.artifacts/native/assistant')
  const roots = deployment ? [join(deployment,'lib/native/assistant')] : process.env.VITEST ? [dev, built] : [built, dev]
  const root = roots.find(root => existsSync(join(root, target, 'profile.json')))
  if (!root) throw new PluginError('Missing native runtime for ' + target)
  return { root, rid: target, target: join(root,target), kernel: platform === 'win' ? 'rharness-kernel.exe' : 'rharness-kernel' }
}

/** Publish immutable worker binaries before replacing the watched profile. Old workers can finish using their own driver. */
function stage(directory: string, files: ReturnType<typeof installed>, release?: ClusterReleaseEnvelope) {
  const read = (path: string) => {
    if (!release) return readFileSync(join(files.root, path))
    const entry = release.libFiles.find(f => f.relativePath === 'native/assistant/' + path)
    if (!entry) throw new PluginError('Missing native release file ' + path)
    return Buffer.from(entry.dataB64,'base64')
  }
  mkdirSync(directory, {recursive:true,mode:0o700})
  const profile: PluginProfile = JSON.parse(read(files.rid + '/profile.json').toString('utf8'))
  const driver = read('drivers/evaluate.mjs')
  for (const p of profile.plugins) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(p.program) || !/^[0-9a-f]{64}$/.test(p.revision)) throw new PluginError('Invalid packaged native profile')
    const destination = join(directory, p.revision, p.program)
    if (!existsSync(destination)) {
      const binary = read(files.rid + '/' + p.program)
      if (createHash('sha256').update(binary).update(driver).digest('hex') !== p.revision) throw new PluginError('Native package digest mismatch')
      const staging = mkdtempSync(join(directory,'.stage-'))
      try {
        mkdirSync(join(staging,'drivers'),{mode:0o700})
        writeFileSync(join(staging,'drivers','evaluate.mjs'),driver,{mode:0o600})
        writeFileSync(join(staging,p.program),binary,{mode:0o700})
        renameSync(staging,join(directory,p.revision))
      } finally { rmSync(staging,{recursive:true,force:true}) }
    }
    p.program = join(p.revision,p.program)
  }
  const manifest = join(directory, 'profile.json')
  const temporary = manifest + '.' + randomUUID()
  const generation = createHash('sha256').update(JSON.stringify(profile)).digest('hex')
  writeFileSync(temporary, JSON.stringify({...profile,generation}), {mode:0o600})
  renameSync(temporary, manifest)
  return {manifest,generation}
}

/** Owns the Rust kernel for one web gateway, including its plugin graph and draining shutdown. */
export class NativeRuntime {
  private connection?: Promise<Connection>
  private stopping = false
  private activeDirectory?: string
  constructor(private stateDir: string, private env: NodeJS.ProcessEnv = {}, private deployment?: string) {}

  private async open() {
    const files = installed(this.deployment)
    const directory = mkdtempSync(join(tmpdir(),'rh-gateway-'))
    let link: Connection
    try {
      const executable = join(directory, files.kernel)
      copyFileSync(join(files.target,files.kernel), executable)
      chmodSync(executable,0o700)
      const persistent = join(this.stateDir,'native-runtime','web-gateway')
      const {manifest} = stage(persistent,files)
      const child = spawn(executable, [manifest, this.stateDir, '--stdio'], {
        cwd: repo, env: { ...process.env, ...this.env }, windowsHide: true, stdio:['pipe','pipe','pipe'],
      })
      link = new Connection(child,directory)
    } catch (error) { rmSync(directory,{recursive:true,force:true}); throw error }
    const owner = this.connection
    void link.closed.then(() => {
      if (this.connection === owner) { this.connection = undefined; this.activeDirectory = undefined }
    })
    try {
      const status = await link.request('', 'gateway.status', {}) as {protocol:number}
      if (status.protocol !== 1) throw new PluginError('Incompatible native runtime')
      this.activeDirectory = join(this.stateDir,'native-runtime','web-gateway')
      return link
    } catch (error) { link.child.stdin.end(); await link.closed; throw error }
  }

  async request(plugin:string, method:string, params:unknown = {}) {
    if (this.stopping) throw new PluginError('Node is stopping')
    if (!this.connection) {
      const started = Promise.resolve().then(() => this.open())
      this.connection = started
      void started.catch(() => { if (this.connection === started) this.connection = undefined })
    }
    return (await this.connection).request(plugin,method,params)
  }

  async health() {
    try {
      const status = await this.request('', 'gateway.status') as {
        core:{name:string;version:string};plugins:{running:boolean}[];reloadError?:string
      }
      const running = status.plugins.filter(p => p.running).length
      return {core:status.core, running, total:status.plugins.length, healthy:running === status.plugins.length && !status.reloadError}
    } catch { return {healthy:false} }
  }

  async refreshPlugins(release?: ClusterReleaseEnvelope) {
    await this.request('', 'gateway.status')
    const directory = this.activeDirectory!
    const previous = readFileSync(join(directory,'profile.json.last-good'))
    const {manifest,generation} = stage(directory,installed(this.deployment),release)
    await this.waitForGeneration(generation)
    return async () => {
      const temporary = manifest + '.' + randomUUID()
      writeFileSync(temporary,previous,{mode:0o600})
      renameSync(temporary,manifest)
      await this.waitForGeneration(JSON.parse(previous.toString('utf8')).generation)
    }
  }

  private async waitForGeneration(generation: string) {
    const deadline = Date.now() + 30_000
    do {
      const status = await this.request('', 'gateway.status') as {
        generation:string;plugins: {running:boolean}[];reloadError?:string;rejectedGeneration?:string
      }
      if (status.generation === generation && status.plugins.every(p => p.running)) return
      if (status.reloadError && status.rejectedGeneration === generation)
        throw new PluginError('Native kernel rejected the new plugin profile: ' + status.reloadError)
      await delay(150)
    } while (Date.now() < deadline)
    throw new PluginError('Native plugin update timed out')
  }

  async stop() {
    this.stopping = true
    const link = await this.connection?.catch(() => undefined)
    if (link) { link.child.stdin.end(); await link.closed }
  }
}
