import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const repo = fileURLToPath(new URL('../', import.meta.url))
const release = process.argv.includes('--install')
const output = resolve(repo, release ? 'lib/native/assistant' : '.artifacts/native/assistant')
const platform = { win32: 'win', linux: 'linux', darwin: 'osx' }[process.platform]
if (!platform) throw new Error('Unsupported native plugin platform ' + process.platform)
const local = platform + '-' + process.arch
const targets = release ? new Set(['win-x64', 'linux-x64', local]) : [local]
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
}
execFileSync(process.execPath, [resolve(repo, 'node_modules/tsdown/dist/run.mjs'), '--config', 'native/drivers/tsdown.config.ts'],
  { cwd: repo, stdio: 'inherit' })
const driver = resolve(repo, '.artifacts/native-drivers/evaluate.mjs')
mkdirSync(join(output, 'drivers'), { recursive: true })
copyFileSync(driver, join(output, 'drivers', basename(driver)))
