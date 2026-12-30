// Generate a reviewable source tree from RTeam's actual import graph, plus a dependency-free Node distribution.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const output = resolve('.artifacts/apps/release')
mkdirSync(output, { recursive: true })
const work = mkdtempSync(resolve('.artifacts/apps/export-'))
const src = join(work, 'RTeam')
const node = join(work, 'RTeam-server')
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const get = id => pkg.dependencies[id] || pkg.devDependencies[id] || pkg.peerDependencies[id]
function put(folder, file, contents) {
  const path = join(folder, file)
  mkdirSync(dirname(path), { recursive: true })
  // Exported sources are text. A Windows checkout must not break the macOS shell script.
  if (folder === src) {
    contents ??= readFileSync(file, 'utf8')
    if (Buffer.isBuffer(contents)) contents = contents.toString('utf8')
    if (typeof contents === 'string') contents = contents.replace(/\r\n/g, '\n')
  }
  if (contents === undefined) copyFileSync(file, path)
  else writeFileSync(path, typeof contents === 'string' || Buffer.isBuffer(contents) ? contents : JSON.stringify(contents, null, 2) + '\n')
}
const files = new Set()
function include(file) {
  if (files.has(file)) return
  if (!/^(?:src\/(?:app|client|server)\/[\w.-]+\.(?:tsx?|css)|rteam\.config\.ts|tests\/team\.spec\.ts)$/.test(file))
    throw Error('Review new source dependency: ' + file)
  files.add(file)
  const text = readFileSync(file,'utf8')
  if (/\b(?:PersonalAssistantSlotView|RHARNESS_PRIVATE_PACK_DIR|StandaloneRoot|RHToolkitSlotView|ClawFeedNotificationsSlotView)\b|[a-z]:[\\/]+Users[\\/]|-----BEGIN .*PRIVATE KEY-----/i.test(text))
    throw Error('Unexpected application or local data in ' + file)
  put(src,file,text)
  if (file.endsWith('.css')) return
  for (const { fileName: name } of ts.preProcessFile(text,true,true).importedFiles)
    if (name.startsWith('.')) include(posix.join(posix.dirname(file),name.split('?')[0]))
}
for (const entry of ['src/client/rteam-web.tsx','src/client/css.d.ts','src/server/rteam.ts','src/app/codex-bridge.ts','tests/team.spec.ts','rteam.config.ts']) include(entry)
for (const file of ['apps/android/AndroidManifest.xml','apps/android/MainActivity.java','apps/android/ClientUpdate.java','apps/windows/Client.csproj','apps/windows/Program.cs','apps/macos/build.sh','apps/macos/Client.swift','apps/macos/Icon.swift','apps/build.mjs']) put(src,file)
put(src,'.gitignore','node_modules/\nlib/\n.artifacts/\n.rteam/\n.rharness*/\nbug-reports/\n*.log\n.env*\n*.p12\n*.jks\napps/windows/bin/\napps/windows/obj/\n')
put(src,'.gitattributes','* text=auto\n*.sh text eol=lf\n')
put(src,'pnpm-lock.yaml',readFileSync('apps/rteam-source/pnpm-lock.yaml'))
for (const file of ['rteam-bug.md','rteam-feature.md']) put(src,'.github/ISSUE_TEMPLATE/'+file)
const deps = names => Object.fromEntries(names.map(id => {
  const version = get(id)
  if (!version) throw Error('Missing dependency ' + id)
  return [id,version]
}))
const base = { name:'rteam', version:pkg.version, type:'module', license:'MIT', engines:{node:'>=24'} }
const commands = {setup:pkg.scripts.setup, doctor:pkg.scripts.doctor}
put(src,'package.json',{...base, packageManager:'pnpm@10.33.2', scripts:{
  ...commands, build:'tsdown --config rteam.config.ts', start:'node lib/rteam.js', test:'vitest run', clients:'node apps/build.mjs',
  check:'tsc --noEmit && pnpm test && pnpm build',
}, dependencies:deps(['@deepseek-ai/cordis','react','react-dom','ws','zod']),
devDependencies:deps(['marked','typescript','tsdown','vitest','@types/node','@types/ws','@types/react','@types/react-dom'])})
put(src,'tsconfig.json',{...JSON.parse(readFileSync('tsconfig.json','utf8')), include:['src','tests','rteam.config.ts']})
put(node,'package.json',{...base, scripts:{...commands,start:'node rteam.js'}})
if (existsSync('lib/client-updates/RTeam.json')) {
  for (const name of ['RTeam.json','RTeam.apk']) {
    const file = 'client-updates/' + name
    const bytes = readFileSync(join('lib', file))
    put(node, file, bytes)
    if (!readFileSync(join(node, file)).equals(bytes)) throw Error('Corrupt update asset: ' + name)
  }
}
for (const name of ['rteam.js','rteam-web.js','codex-bridge.js']) {
  const contents = readFileSync(join('lib',name),'utf8')
  if (/^import .* from ["'](?!node:)/m.test(contents)) throw Error(name + ' requires external modules')
  put(node,name === 'codex-bridge.js' ? 'lib/'+name : name,contents)
}
put(node,'Start.cmd','@echo off\r\ncd /d "%~dp0"\r\nnode rteam.js\r\npause\r\n')
let notices = ''
function license(name, from = import.meta.url) {
  const entry = createRequire(from).resolve(name)
  let dir = dirname(entry)
  while (!existsSync(join(dir,'package.json')) && dir !== dirname(dir)) dir = dirname(dir)
  const file = readdirSync(dir).find(x => /^licen[cs]e(\.md|\.txt)?$/i.test(x))
  if (!file) throw Error('Missing license of ' + name)
  notices += name + '\n' + readFileSync(join(dir,file),'utf8') + '\n\n'
  return entry
}
license('@deepseek-ai/cosmokit',license('@deepseek-ai/cordis'))
license('scheduler',license('react-dom'))
for (const name of ['react','ws','zod','marked']) license(name)
for (const dir of [src,node]) {
  put(dir,'scripts/codex-bridge.ps1')
  put(dir,'scripts/rteam.mjs')
  put(dir,'AGENTS.md',readFileSync('apps/rteam-source/AGENTS.md','utf8'))
  put(dir,'scripts/latest-report.mjs')
  put(dir,'scripts/grok-bridge.mjs')
  put(dir,'LICENSE')
  put(dir,'THIRD-PARTY.txt',notices)
  put(dir,'README.md',readFileSync('apps/RTeam.md','utf8'))
  const name = dir===src ? 'RTeam-source' : 'RTeam-server'
  execFileSync('tar',['-a','-cf',join(output,name+'.zip'),'-C',dir,'.'],{windowsHide:true})
}
console.log('RTeam source files:',files.size,'export:',work)
