// Only a local deployment operator can enable desktop controls. No web install route.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const file = name => join(root,name)
const pkg = JSON.parse(readFileSync(file('package.json'),'utf8'))
const bundle = pkg.name === 'rteam' && !pkg.scripts.build
const entry = bundle ? 'rteam.js' : 'lib/rteam.js'
const windows = process.platform === 'win32'
const shell = join(process.env.ProgramFiles || 'C:\\Program Files','PowerShell','7','pwsh.exe')
const products = ['codex','grok']

function run(program, args, options={}) {
  const result = spawnSync(program,args,{cwd:root,encoding:'utf8',windowsHide:true,stdio:'inherit',...options})
  if (result.status !== 0) throw Error(program + ' 运行失败。请检查前置条件及上面的错误。')
}
function prepare() {
  if (!bundle) {
    // Use only fixed commands, including when pnpm is a .cmd shim.
    const pnpm = (...args) => windows
      ? run(process.env.ComSpec || 'cmd.exe',['/d','/c','pnpm',...args])
      : run('pnpm',args)
    pnpm('install','--frozen-lockfile')
    pnpm('run',pkg.name === 'rteam' ? 'build' : 'build:rteam')
  }
  for (const path of [entry,entry.replace('rteam.js','rteam-web.js'),'lib/codex-bridge.js','scripts/codex-bridge.ps1','scripts/grok-bridge.mjs']) {
    if (!existsSync(file(path))) throw Error('缺少 ' + path + '，请重新获取完整 RTeam 包。')
  }
  run(process.execPath,['--check',file('lib/codex-bridge.js')])
}

function hasCodexDesktop() {
  const ps = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  const result = spawnSync(ps,['-NoProfile','-NonInteractive','-Command',
    "if (!(Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop)) {exit 1}"],{windowsHide:true,stdio:'ignore',timeout:15000})
  return result.status === 0
}

export async function setupBridges({states, selected, interactive, detected, confirm, install, inspect}) {
  const result = {}
  for (const name of products) {
    const state = states[name].state
    if (state === 'unsupported') { result[name] = 'unsupported'; continue }
    if (state === 'connected' || state === 'waiting') { result[name] = 'reused'; continue }
    if (state === 'offline' || state === 'conflict') { result[name] = 'repair'; continue }
    if (!detected(name)) { result[name] = 'missing'; continue }
    const approved = selected ? selected.includes(name) : (interactive && await confirm(name))
    if (!approved) { result[name] = 'pending'; continue }
    try {
      await install(name)
      const actual = await inspect(name)
      result[name] = ['connected','waiting'].includes(actual.state) ? 'enabled' : 'failed'
    } catch { result[name] = 'failed' }
  }
  return result
}

const hints = {
  missing:'未检测到桌面应用，请安装并打开该客户端后重试',
  pending:'待本机用户同意，未更改设置',
  repair:'已有配置异常，未覆盖。请检查安装状态和启动任务',
  reused:'复用已有桥接',
  unsupported:'本系统无此 Windows 桥接，原生接入仍可用',
  enabled:'已启用，请打开原客户端并运行 doctor',
  failed:'启用失败，请检查本机前置条件和安装输出',
}
const consent = {
  codex:'Codex 会创建当前 Windows 用户的登录任务，修改用户级 CODEX_APP_SERVER_WS_URL，使原客户端通过本地桥接接受控制。要求商店版及 PowerShell 7。',
  grok:'Grok Build 会允许已获授权的客户端通过 Windows 辅助功能操作可见对话的输入框和按钮。不会自动切换窗口。',
}

async function setup(api, options) {
  const selected = options.enable?.split(',') ?? (options['no-bridges'] ? [] : undefined)
  const inspect = name => name === 'codex' ? api.codexBridgeStatus() : api.grokBridgeStatus([])
  const states = {codex:await inspect('codex'), grok:await inspect('grok')}
  const result = await setupBridges({
    states,selected,interactive:!!process.stdin.isTTY && !!process.stdout.isTTY,
    detected:name=>name==='codex' ? hasCodexDesktop() : existsSync(join(homedir(),'.grok','agent-host-daemon')),
    async confirm(name) {
      const prompt = createInterface({input:process.stdin,output:process.stdout})
      try { return /^(y|yes|是)$/i.test((await prompt.question(consent[name]+' 是否允许？ [y/N] ')).trim()) }
      finally { prompt.close() }
    },
    install(name) {
      console.log(consent[name])
      if (name === 'grok') return run(process.execPath,[file('scripts/grok-bridge.mjs'),'enable'])
      if (!existsSync(shell)) throw Error('PowerShell 7')
      run(shell,['-NoProfile','-NonInteractive','-File',file('scripts/codex-bridge.ps1'),'-Action','Install'])
    },inspect,
  })
  for (const name of products) console.log(name+'  '+hints[result[name]])
  if (result.codex==='enabled' || states.codex.state==='waiting') console.log('当前任务结束后完全退出 Codex，再从原图标启动。')
  if (Object.values(result).includes('pending')) console.log('取得同意后可执行 node scripts/rteam.mjs setup --enable=codex,grok ，只填获授权的项目。')
  const failed = products.some(name=>result[name]==='failed' ||
    (selected?.includes(name) && !['enabled','reused'].includes(result[name])))
  if (failed) process.exitCode=1
}

export function summarize(index) {
  const local = index.devices?.find(d=>d.local)?.deviceId
  const runtimes = index.runtimes?.filter(rt=>local && rt.deviceId===local) ?? []
  return runtimes.map(rt=>{
    const ready=!!rt.available && !rt.indexState
    const capabilities = Object.fromEntries(['history','send','steer','cancel'].map(k=>[k,ready && !!rt.capabilities?.[k]]))
    const b=rt.desktopBridge
    return {runtime:rt.runtime,available:ready,state:rt.indexState ?? (ready?'ready':'unavailable'),
      ...capabilities,...(b ? {desktop:{state:b.state,visible:b.visible,send:b.send,steer:b.steer,cancel:b.cancel}} : {})}
  })
}

async function doctor(api, options) {
  const ports = process.env.RTEAM_INDEPENDENT === '1' ? [] : [Number(process.env.RHARNESS_PORT || 4318)]
  ports.push(Number(process.env.RTEAM_PORT || 4328))
  let url
  for (const port of new Set(ports)) {
    url = await api.existingCoordinator(port)
    if (url) break
  }
  if (!url) throw Error('未检测到运行中的本机服务。请先在另一个终端启动 node '+entry)
  let runtimes=[]
  for (let n=0;n<5;n++) {
    const response=await fetch(new URL('/orchestrator/standalone/federation/index',url),{
      headers:{'x-orchestrator-request':'1'},signal:AbortSignal.timeout(15000),redirect:'error',
    })
    if (!response.ok) throw Error('无法读取本机连接状态 HTTP '+response.status)
    runtimes=summarize(await response.json())
    if (runtimes.length && !runtimes.some(rt=>rt.state==='loading') && n>0) break
    await delay(1600)
  }
  if (!runtimes.length) throw Error('节点没有返回本机平台，请检查协调中介插件。')
  const missing=options.require?.split(',').filter(name=>!runtimes.some(rt=>
    rt.runtime===(name==='grok'?'cursor':name) && rt.available &&
    (!products.includes(name) || rt.desktop?.state==='connected'))) ?? []
  if (options.json) console.log(JSON.stringify({url,runtimes,missing}))
  else {
    console.log('RTeam  '+url+'\n本机平台能力（具体操作以原对话实际可用控件为准）')
    console.table(runtimes.map(({desktop,...rest})=>({...rest,bridge:desktop?.state || '—'})))
    if (windows && runtimes.some(row=>['codex','cursor'].includes(row.runtime) && !row.desktop))
      console.log('当前服务缺少桌面桥接诊断，请先更新正在运行的节点。')
    for (const row of runtimes) if (row.desktop) {
      const b=row.desktop
      console.log(row.runtime+' 桌面  '+b.state, b.visible ? '可见 '+b.visible+' 发送 '+b.send+' 插话 '+b.steer+' 停止 '+b.cancel : '')
      if (b.state==='connected' && !row.available) console.log(row.runtime==='codex'?'请检查 Codex CLI、登录和原生列表是否可用':'请检查 Grok Build 本机对话列表')
      if (b.state==='waiting') console.log(row.runtime==='codex'?'请在任务结束后完全退出并重新打开 Codex':'请让同一 Windows 用户的 Grok Build 显示未归档原对话')
      if (['missing','disabled'].includes(b.state)) console.log('用户同意后运行 node scripts/rteam.mjs setup --enable='+(row.runtime==='cursor'?'grok':'codex'))
      if (['offline','conflict'].includes(b.state)) console.log(hints.repair)
    }
    if (missing.length) console.error('未通过  '+missing.join(', '))
  }
  if (missing.length || runtimes.some(r=>['offline','conflict'].includes(r.desktop?.state))) process.exitCode=1
}

async function main() {
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    enable:{type:'string'},'no-bridges':{type:'boolean'},start:{type:'boolean'},json:{type:'boolean'},require:{type:'string'},
  }})
  const op=positionals[0]
  if (positionals.length!==1 || !['setup','doctor'].includes(op) ||
      (values.enable!==undefined && (values['no-bridges'] || values.enable.split(',').some(n=>!products.includes(n)))) ||
      (op==='doctor' && (values.enable!==undefined || values.start || values['no-bridges'])) ||
      (op==='setup' && (values.require!==undefined || values.json))) {
    throw Error('node scripts/rteam.mjs setup [--enable=codex,grok | --no-bridges] [--start]  /  doctor [--json] [--require=codex,grok]')
  }
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('请先安装 Node.js 24 或更新版本')
  if (op==='setup') prepare()
  if (!existsSync(file(entry))) throw Error('请先执行 node scripts/rteam.mjs setup')
  const api=await import(pathToFileURL(file(entry)).href)
  if (op==='doctor') return doctor(api,values)
  await setup(api,values)
  if (values.start && !process.exitCode) {
    process.argv = process.argv.slice(0,2)
    await api.launchTeam()
  } else console.log('启动或复用服务  node '+entry+'\n启动后核验  node scripts/rteam.mjs doctor')
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  main().catch(e=>{console.error(e.message);process.exitCode=1})
}
