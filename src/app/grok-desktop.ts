import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// This helper only sees the native accessibility tree. Requests are JSON on
// stdin. Never interpolate a prompt or a session identifier into a command.
const script = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$u=[System.Windows.Automation.AutomationElement]
$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker
$scope=[System.Windows.Automation.TreeScope]::Descendants
$edit=[System.Windows.Automation.PropertyCondition]::new($u::ControlTypeProperty,[System.Windows.Automation.ControlType]::Edit)
$button=[System.Windows.Automation.PropertyCondition]::new($u::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
$invoke=[System.Windows.Automation.InvokePattern]::Pattern
$vp=[System.Windows.Automation.ValuePattern]::Pattern

function Find-Prompts {
  foreach ($process in (Get-Process -Name Cursor -ErrorAction SilentlyContinue)) {
    if ($process.MainWindowHandle -eq [IntPtr]::Zero -or $process.MainModule.FileVersionInfo.ProductName -notin @('Cursor','Grok Build')) {continue}
    $root=$u::FromHandle($process.MainWindowHandle)
    foreach ($e in $root.FindAll($scope,$edit)) {
      if ($e.Current.IsOffscreen -or $e.Current.ClassName -notmatch '(?:^| )ui-prompt-input-editor__input(?: |$)') {continue}
      $box=$walker.GetParent($e)
      if ($box.Current.ClassName -notmatch '(?:^| )ui-prompt-input(?: |$)') {continue}
      $pane=$box
      for ($i=0; $i -lt 8 -and $pane -and $pane.Current.AutomationId -notlike 'tabpanel-*'; $i++) {$pane=$walker.GetParent($pane)}
      if (!$pane -or $pane.Current.IsOffscreen -or $pane.Current.AutomationId -notmatch '^tabpanel-chat-title-pane-[0-9]+-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$') {continue}
      $id=$Matches[1].ToLowerInvariant()
      $value=$e.GetCurrentPattern($vp)
      $buttons=@{}
      $blocked=$false
      foreach ($b in $box.FindAll($scope,$button)) {
        if ($b.Current.IsOffscreen) {continue}
        $name=$b.Current.Name.Trim()
        if ($name -match '^(移除|删除附件|Remove |Detach )') {$blocked=$true}
        $kind=switch -Regex ($name) {
          '^(停止生成|停止|Stop generating|Stop generation|Stop)(\s*\([^)]+\))?$' {'stop'}
          '^(发送|发送消息|Send|Send message|Submit)(\s*\([^)]+\))?$' {'send'}
          '^(排队|加入队列|排队发送|Queue|Queue message|Add to queue)(\s*\([^)]+\))?$' {'queue'}
          '^(引导|即时引导|插话|立即引导|Steer|Steer agent|Steer now)(\s*\([^)]+\))?$' {'steer'}
        }
        if ($kind) {
          if ($buttons.ContainsKey($kind)) {throw 'ambiguous'}
          $buttons[$kind]=$b
        }
      }
      $state=@{id=$id;key=($e.GetRuntimeId() -join '.');running=$buttons.ContainsKey('stop')
        blocked=($blocked -or !$e.Current.IsEnabled -or $value.Current.IsReadOnly -or $value.Current.Value -notmatch '^(?:\r?\n)?\z')
        steer=$buttons.ContainsKey('steer');cancel=($buttons.ContainsKey('stop') -and $buttons.stop.Current.IsEnabled -and $buttons.stop.GetCurrentPropertyValue($u::IsInvokePatternAvailableProperty))}
      if ($state.running) {$state.stopKey=$buttons.stop.GetRuntimeId() -join '.'}
      @{state=$state;buttons=$buttons;value=$value;attachments=$blocked}
    }
  }
}
function Get-Target($r) {
  $items=@(Find-Prompts | Where-Object {$_.state.id -eq $r.id})
  if ($items.Count -ne 1 -or $items[0].state.key -ne $r.key) {throw 'changed'}
  return $items[0]
}
function Read-Input($target) {
  return ($target.value.Current.Value -replace '\r\n',[string][char]10)
}
function Invoke-Control($target,$kind) {
  $b=$target.buttons[$kind]
  if (!$b -or !$b.Current.IsEnabled -or $b.Current.IsOffscreen -or !$b.GetCurrentPropertyValue($u::IsInvokePatternAvailableProperty)) {throw 'unsupported'}
  $pattern=$b.GetCurrentPattern($invoke)
  $script:clicked=$true
  $pattern.Invoke()
}
function Run-Request($r) {
  if ($r.action -eq 'probe') {return @{panels=@(Find-Prompts | ForEach-Object {$_.state})}}
  $target=Get-Target $r
  if ($target.state.running -ne $r.running -or $target.state.stopKey -ne $r.stopKey) {throw 'changed'}
  if ($r.action -eq 'stop') {
    if (!$target.state.cancel) {throw 'changed'}
    Invoke-Control $target 'stop'
  } else {
    if ($target.state.blocked) {throw 'draft'}
    if ($r.action -eq 'steer' -and (!$target.state.running -or !$target.state.steer)) {throw 'unsupported'}
    if ($r.action -eq 'send' -and $target.state.running) {throw 'changed'}
    $text=$r.text -replace '\r\n',[string][char]10
    if ([string]::IsNullOrWhiteSpace($text)) {throw 'unsupported'}
    $target.value.SetValue($text)
    try {
      Start-Sleep -Milliseconds 130
      $target=Get-Target $r
      if ($target.attachments -or (Read-Input $target) -cne $text) {throw 'input'}
      if ($r.action -eq 'send' -and $target.state.running) {throw 'changed'}
      if ($target.state.running -and $r.running -and $target.state.stopKey -ne $r.stopKey) {throw 'changed'}
      Invoke-Control $target $r.action
    } finally {
      if (!$script:clicked) {
        $same=Get-Target $r
        if (!$same.attachments -and (Read-Input $same) -ceq $text) {$same.value.SetValue('')}
      }
    }
  }
  for ($i=0; $i -lt 9; $i++) {
    Start-Sleep -Milliseconds 120
    $check=Get-Target $r
    if ($r.action -eq 'stop') {
      if (!$check.state.running) {return @{ok=$true}}
    } elseif ((Read-Input $check) -match '^\n?\z') {return @{ok=$true}}
  }
  throw 'unknown'
}
while ($null -ne ($line=[Console]::ReadLine())) {
  $script:clicked=$false
  try {$result=Run-Request (ConvertFrom-Json -InputObject $line)}
  catch {
    $code=$_.Exception.Message
    if ($script:clicked) {$code='unknown'}
    elseif ($code -notin @('ambiguous','changed','draft','input','unsupported')) {$code='unavailable'}
    $result=@{error=$code}
  }
  [Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 5 -Compress))
}
`

export interface GrokPanel {
  id: string
  key: string
  running: boolean
  blocked: boolean
  cancel: boolean
  steer: boolean
  stopKey?: string
}
type Request = { action: 'probe' } | { action: 'send' | 'queue' | 'steer' | 'stop'; text?: string } & GrokPanel
type Result = { panels?: GrokPanel[]; ok?: boolean; error?: string }

/** Serializes requests on one short-lived, hidden Windows UI Automation worker. */
class AccessibilityHost {
  private child?: ChildProcessWithoutNullStreams
  private pending?: (value: Result) => void
  private idle?: NodeJS.Timeout
  private tail = Promise.resolve()

  private start() {
    const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = this.child = spawn(exe, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], { windowsHide:true })
    const fail = () => { if (this.child === child) this.close() }
    child.on('error', fail).on('exit', fail)
    child.stdin.on('error', fail)
    child.stderr.resume()
    createInterface({input:child.stdout}).on('line', line => {
      if (child !== this.child) return
      try { this.pending?.(JSON.parse(line)) } catch { fail() }
    })
    return child
  }

  request(message: Request): Promise<Result> {
    const result = this.tail.then(() => new Promise<Result>(resolve => {
      clearTimeout(this.idle)
      const child = this.child ?? this.start()
      const timeout = setTimeout(() => this.close(), 8000)
      this.pending = response => {
        clearTimeout(timeout)
        this.pending = undefined
        this.idle = setTimeout(() => this.close(), 45_000).unref()
        resolve(response)
      }
      child.stdin.write(JSON.stringify(message) + '\n')
    }))
    this.tail = result.then(() => {}, () => {})
    return result
  }

  close() {
    const child = this.child
    this.child = undefined
    child?.kill()
    this.pending?.({error:'unknown'})
    clearTimeout(this.idle)
  }
}

export interface GrokDesktop {
  panels(): Promise<Map<string,GrokPanel>>
  perform(panel: GrokPanel, action: 'send' | 'queue' | 'steer' | 'stop', text?: string): Promise<void>
  close(): void
}

const reasons: Record<string,string> = {
  draft:'桌面输入框有草稿或附件，请先在原客户端处理。',
  changed:'原会话、输入框或运行状态已变化，请重新查看。',
  input:'桌面输入框未能准确接收文字，请检查原客户端。',
  unsupported:'原客户端没有开放对应操作，请检查桌面输入框。',
  unavailable:'无法读取桌面控件，请检查 Grok Build 窗口。',
  ambiguous:'存在多个匹配的原生控件，已取消操作。',
}
export function desktopError(code: string) {
  return Object.assign(new Error('Grok Build · ' + (reasons[code] ?? '无法确认操作结果，请检查原对话，避免重复操作。')),
    {notSent: !!reasons[code]})
}

export function grokDesktop(home = homedir(), host: Pick<AccessibilityHost,'request'|'close'> = new AccessibilityHost()): GrokDesktop {
  const enabled = () => process.platform === 'win32' && existsSync(join(home,'.rharness-grok-bridge.enabled'))
  let scan: Promise<Map<string,GrokPanel>> | undefined
  let until = 0
  let closed = false
  const empty = () => new Map<string,GrokPanel>()
  return {
    async panels() {
      if (closed || !enabled()) {
        if (scan) host.close()
        scan = undefined
        return empty()
      }
      if (scan && Date.now() < until) return scan
      until = Infinity
      scan = host.request({action:'probe'}).then(result => {
        const map = empty()
        const seen = new Set<string>()
        for (const p of result.panels ?? []) {
          if (seen.has(p.id)) map.delete(p.id)
          else map.set(p.id,p)
          seen.add(p.id)
        }
        return map
      },empty).finally(() => { until = Date.now() + 1400 })
      return scan
    },
    async perform(panel, action, text) {
      if (closed || !enabled()) throw desktopError('unavailable')
      const result = await host.request({...panel, action, text}).catch((): Result => ({error:'unknown'}))
      scan = undefined
      if (!result.ok) throw desktopError(result.error ?? 'unknown')
    },
    close() {
      closed = true
      host.close()
    },
  }
}
