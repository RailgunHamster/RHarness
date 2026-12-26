# Launch from the RHarness checkout without changing the default Codex shortcut.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
try {
  $root = Split-Path -Parent $PSScriptRoot
  $cli = Join-Path $root 'lib\cli.js'
  if (-not (Test-Path -LiteralPath $cli)) { throw 'Build RHarness before starting Codex.' }
  $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
  Set-Location -LiteralPath $root
  $child = Start-Process -FilePath $node -ArgumentList @('lib\cli.js', 'codex-desktop') -WorkingDirectory $root -WindowStyle Hidden -PassThru -Wait
  if ($child.ExitCode -ne 0) {
    throw 'Please fully quit Codex and start it again with this shortcut. For diagnostics run node lib/cli.js codex-desktop in the RHarness directory.'
  }
} catch {
  [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Codex (RHarness)')
  exit 1
}
