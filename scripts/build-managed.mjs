import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const repo = fileURLToPath(new URL('../', import.meta.url))
const release = process.argv.includes('--install')
const output = resolve(repo, release ? 'lib/native/assistant' : '.artifacts/native/assistant')
const platform = { win32: 'win', linux: 'linux', darwin: 'osx' }[process.platform]
if (!platform) throw new Error('Unsupported native plugin platform ' + process.platform)
const local = platform + '-' + process.arch
const targets = process.argv.includes('--cluster') ? new Set(['win-x64', 'linux-x64', local]) : [local]
mkdirSync(output,{recursive:true})
// Non-plugin runtime inputs may be cached by the web gateway, even if its bundled JavaScript is identical.
const tracked = execFileSync('git',['ls-files','-z','--','src','prompts','skills','locale','scripts','native/kernel',
  'native/Cargo.toml','native/Cargo.lock','package.json','pnpm-lock.yaml','cordis.patch.yml','tsdown.config.ts','rteam.config.ts'],{cwd:repo})
const sourceHash = createHash('sha256')
for (const path of tracked.toString().split('\0').filter(Boolean)) {
  sourceHash.update(path).update('\0').update(createHash('sha256').update(readFileSync(join(repo,path))).digest())
}
writeFileSync(join(output,'host-source.json'),JSON.stringify({sha256:sourceHash.digest('hex')}))
execFileSync(process.execPath, [resolve(repo, 'node_modules/tsdown/dist/run.mjs'), '--config', 'native/drivers/tsdown.config.ts'],
  { cwd: repo, stdio: 'inherit' })
const driver = resolve(repo, '.artifacts/native-drivers/evaluate.mjs')
mkdirSync(join(output, 'drivers'), { recursive: true })
copyFileSync(driver, join(output, 'drivers', basename(driver)))
for (const rid of targets) {
  const build = join(repo, '.artifacts', 'publish', rid)
  const published = join(build, 'app')
  execFileSync('dotnet', ['publish', 'native/plugins/Assistant/Assistant.csproj', '-c', 'Release', '-r', rid,
    '--artifacts-path', build, '-o', published, '--self-contained', 'true', '-p:RHarnessSingleFile=true'],
    { cwd: repo, stdio: 'inherit' })
  const executable = rid.startsWith('win-') ? 'RHarness.Assistant.exe' : 'RHarness.Assistant'
  const destination = join(output, rid, executable)
  mkdirSync(join(output, rid), { recursive: true })
  copyFileSync(join(published, executable), destination)
  chmodSync(destination, 0o755)
  const target = rid === local ? null : { 'linux-x64': 'x86_64-unknown-linux-gnu', 'win-x64': 'x86_64-pc-windows-msvc' }[rid]
  execFileSync('cargo', ['build', '--release', '--locked', '-p', 'rharness-kernel', ...(target ? ['--target', target] : [])],
    { cwd: join(repo, 'native'), stdio: 'inherit' })
  const kernel = rid.startsWith('win-') ? 'rharness-kernel.exe' : 'rharness-kernel'
  copyFileSync(join(repo, 'native/target', target ?? '', 'release', kernel), join(output, rid, kernel))
  const revision = createHash('sha256').update(readFileSync(destination)).update(readFileSync(driver)).digest('hex')
  const base = '/orchestrator/standalone/'
  const plugins = [
    { id: 'news.discovery', args: ['--discovery'], lifecycle: true, routes: {
      [base + 'discovery']: 'discovery.status', [base + 'discovery/config']: 'discovery.settings',
      ['POST ' + base + 'discovery/config']: 'discovery.configure', ['POST ' + base + 'discovery/inspect']: 'discovery.inspect',
      ['POST ' + base + 'discovery/history']: 'discovery.history',
      ['POST ' + base + 'discovery/frame']: 'discovery.frame', ['POST ' + base + 'discovery/recapture']: 'discovery.recapture',
      ['POST ' + base + 'discovery/recheck']: 'discovery.recheck',
      ['POST ' + base + 'discovery/run']: 'discovery.run', ['POST ' + base + 'discovery/preview']: 'discovery.preview',
      ['POST ' + base + 'discovery/trial']: 'discovery.trial', ['POST ' + base + 'discovery/feedback']: 'discovery.feedback' } },
    { id: 'conversations.reader', args: ['--conversations'], routes: {
      [base + 'conversations']: 'conversations.read', [base + 'conversations/*']: 'conversations.read' } },
    { id: 'workspace.records', args: ['--workspace-gateway'], privateMethods:['workspace.begin','workspace.finish'], routes:{
      [base + 'workspace']:'workspace.read', ['POST '+base+'workspace/save']:'workspace.save',
      ['POST '+base+'workspace/decide']:'workspace.decide' } },
  ].map(plugin => ({ ...plugin, program: executable, revision }))
  writeFileSync(join(output, rid, 'profile.json'), JSON.stringify({version: 1, plugins}))
}
