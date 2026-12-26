param(
  [ValidateSet('Install','Status','Uninstall','Run','VerifyClient')]
  [string]$Action = 'Status',
  [int]$ClientPort,
  [int]$ServerPort
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$hostAddress = '127.0.0.1'

if ($Action -eq 'VerifyClient') {
  # Match both ports so a different local process cannot use the desktop's identity.
  $tcp = @(Get-NetTCPConnection -State Established -LocalAddress $hostAddress -RemoteAddress $hostAddress -LocalPort $ClientPort -RemotePort $ServerPort)
  if ($tcp.Count -ne 1) { throw 'No unique desktop connection' }
  $clientId = [int]$tcp[0].OwningProcess
  $client = Get-CimInstance Win32_Process -Filter "ProcessId=$clientId"
  if (!$client -or $client.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
      (Invoke-CimMethod -InputObject $client -MethodName GetOwnerSid).Sid -ne $sid) { throw 'Different Windows user or session' }
  $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
  $app = Join-Path $package.InstallLocation 'app'
  if ($client.ExecutablePath -ne (Join-Path $app 'ChatGPT.exe')) { throw 'Expected the installed Codex desktop client' }
  $cli = Join-Path $app 'resources\codex.exe'
  if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Missing Codex CLI' }
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::WriteLine($cli)
  exit 0
}

$folder = Join-Path $env:LOCALAPPDATA 'RHarness\CodexBridge'
$configFile = Join-Path $folder 'bridge.json'
$stopFile = Join-Path $folder 'stop.request'
$worker = Join-Path $folder 'codex-bridge.mjs'
$controller = Join-Path $folder 'codex-bridge.ps1'
$taskName = "RHarness Codex Bridge $sid"
$key = 'CODEX_APP_SERVER_WS_URL'
$shell = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $controller + '" -Action Run'

function Read-BridgeConfiguration {
  $cfg = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.service -ne 'RHarness.CodexBridge' -or $cfg.path -cnotmatch '^/[a-f0-9]{64}$' -or
      $cfg.port -lt 1024 -or $cfg.port -gt 65535) { throw 'Invalid bridge configuration' }
  return $cfg
}
function Get-BridgeHealth($config) {
  try {
    $url = 'http://127.0.0.1:' + $config.port + $config.path + '/health'
    $request = [Net.WebRequest]::Create($url)
    $request.Proxy = $null
    $request.Timeout = 1200
    $response = $request.GetResponse()
    try {
      $reader = [IO.StreamReader]::new($response.GetResponseStream())
      $data = $reader.ReadToEnd() | ConvertFrom-Json
      if ($data.service -eq 'RHarness.CodexBridge') { return $data }
    } finally { $response.Dispose() }
  } catch { return $null }
}
function Get-BridgeTask {
  $task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
  if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $shell -or
      $task.Actions[0].Arguments -ne $arguments)) { throw 'Unexpected task with this name. Refusing to change it.' }
  return $task
}
function Remove-BridgeTask {
  if (Get-BridgeTask) {
    [IO.File]::WriteAllText($stopFile,'stop')
    foreach ($n in 1..30) {
      Start-Sleep -Milliseconds 250
      if ((Get-BridgeTask).State -ne 'Running') { break }
    }
    if ((Get-BridgeTask).State -eq 'Running') { throw 'Worker still stopping. Retry Uninstall shortly.' }
    Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false
  }
}
function Remove-BridgeFiles {
  foreach ($file in @($worker,$stopFile,$configFile,$controller)) {
    if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
  }
  if ((Test-Path -LiteralPath $folder) -and !(Get-ChildItem -LiteralPath $folder -Force)) {
    foreach ($n in 1..20) {
      try { [IO.Directory]::Delete($folder,$false); break }
      catch [IO.IOException] { if ($n -eq 20) { throw }; Start-Sleep -Milliseconds 200 }
    }
  }
}
if ($Action -eq 'Run') {
  $cfg = Read-BridgeConfiguration
  Set-Location -LiteralPath $folder
  # This task runs under the interactive user, independently of the RHarness checkout.
  # A short retry handles a worker crash. The scheduler also retries supervisor failure.
  while ((Test-Path -LiteralPath $configFile) -and !(Test-Path -LiteralPath $stopFile)) {
    $started = [DateTime]::UtcNow
    & $cfg.node $worker
    if ($LASTEXITCODE -eq 0) { exit 0 }
    if (([DateTime]::UtcNow - $started).TotalSeconds -lt 3) { exit 1 }
    Start-Sleep -Seconds 2
  }
  exit 0
}

$userValue = [Environment]::GetEnvironmentVariable($key,'User')
$task = Get-BridgeTask
if (Test-Path -LiteralPath $configFile) {
  $config = Read-BridgeConfiguration
  $url = 'ws://127.0.0.1:' + $config.port + $config.path
  $health = Get-BridgeHealth $config
  if ($Action -eq 'Uninstall') {
    if ($health.connected -or $health.connecting) { throw 'Fully quit the connected desktop first.' }
    if ($userValue -ceq $url) { [Environment]::SetEnvironmentVariable($key,$null,'User') }
    Remove-BridgeTask
    Remove-BridgeFiles
    Write-Output 'Codex bridge removed. Other connection settings were preserved.'
    exit 0
  }
  if ($Action -eq 'Install' -and (!$health -or !$task -or $userValue -cne $url)) {
    throw 'An installation already exists. Check Status before reinstalling.'
  }
  [pscustomobject]@{Installed=$true;TaskState=[string]$task.State;Configured=($userValue -ceq $url);
    Listening=[bool]$health;DesktopConnections=[int]$health.connected;LastFailure=$health.lastFailure}
  exit 0
}
if ($Action -ne 'Install') { Write-Output 'Codex bridge is not installed.'; exit 0 }
if (!(Test-Path -LiteralPath $shell)) { throw 'Install the standard PowerShell 7 runtime first.' }
if ($task -or (Test-Path -LiteralPath $folder)) { throw 'The bridge directory or task is already in use.' }
foreach ($setting in @($key,'CODEX_APP_SERVER_FORCE_CLI','CODEX_CLI_PATH')) {
  foreach ($scope in @('User','Machine')) {
    if ([Environment]::GetEnvironmentVariable($setting,$scope)) { throw "Existing $setting setting. No changes made." }
  }
}
$package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
if (!$package -or !(Test-Path -LiteralPath (Join-Path $package.InstallLocation 'app\resources\codex.exe'))) {
  throw 'Windows Codex desktop is required.'
}
$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'lib\codex-bridge.js'
if (!(Test-Path -LiteralPath $source)) { throw 'Build RHarness first.' }
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$tcp = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$tcp.Start()
try { $port = $tcp.LocalEndpoint.Port } finally { $tcp.Stop() }
$bytes = [byte[]]::new(32)
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
$config = [pscustomobject]@{service='RHarness.CodexBridge';node=$node;port=$port;
  path=('/'+[BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant())}
$url = 'ws://127.0.0.1:' + $port + $config.path
$registered = $false
$null = New-Item -ItemType Directory -Path $folder
try {
  $acl = Get-Acl -LiteralPath $folder
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity.User,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  Set-Acl -LiteralPath $folder -AclObject $acl
  Copy-Item -LiteralPath $source -Destination $worker
  Copy-Item -LiteralPath $PSCommandPath -Destination $controller
  [IO.File]::WriteAllText($configFile,($config | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
  & $node --check $worker
  if ($LASTEXITCODE -ne 0) { throw 'Bridge syntax check failed.' }
  $actionSpec = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $folder
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
  $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 5 -RestartInterval ([TimeSpan]::FromMinutes(1))
  $null = Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $actionSpec -Trigger $trigger -Settings $settings -Principal $principal -Description 'Connect this user''s Codex desktop to its local app-server for RHarness turn control.'
  $registered = $true
  Start-ScheduledTask -TaskName $taskName -TaskPath '\'
  foreach ($n in 1..30) {
    Start-Sleep -Milliseconds 400
    $health = Get-BridgeHealth $config
    if ($health) { break }
  }
  if (!$health) { throw 'Bridge did not start. Rolling back.' }
  if ([Environment]::GetEnvironmentVariable($key,'User')) { throw 'Connection setting changed during installation.' }
  [Environment]::SetEnvironmentVariable($key,$url,'User')
  if ([Environment]::GetEnvironmentVariable($key,'User') -cne $url) { throw 'Unable to save the connection setting.' }
  Write-Output 'Codex bridge installed and listening. Fully quit and reopen Codex to connect.'
} catch {
  if ([Environment]::GetEnvironmentVariable($key,'User') -ceq $url) { [Environment]::SetEnvironmentVariable($key,$null,'User') }
  if ($registered) { Remove-BridgeTask }
  Remove-BridgeFiles
  throw
}
