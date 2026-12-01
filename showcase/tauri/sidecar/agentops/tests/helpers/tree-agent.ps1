# AgentOps test fixture (no model quota): an "agent" that starts a chain of descendant processes.
# Started only by tests\Test-AgentOps-Adoption.ps1. Every process appends "<role> <pid> <creation FILETIME>" to the
# pid file so the test can check, by exact identity, which of them are alive.
#   -Depth N          number of descendant levels below the agent
#   -HoldMs           how long each descendant stays alive
#   -AgentHoldMs      how long the agent itself stays alive (0 = exit as soon as the chain has registered)
#   -ShellExecute     start descendants through ShellExecute: they inherit no handles, so they do not hold the
#                     agent's stdout/stderr pipes. Without it they inherit and hold them (the common case).
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$Role = 'agent',
  [int]$Depth = 1,
  [int]$HoldMs = 30000,
  [int]$AgentHoldMs = 0,
  [switch]$ShellExecute,
  [string]$PidFile,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
$self = [System.Diagnostics.Process]::GetCurrentProcess()
if (-not $PidFile) { $PidFile = Join-Path $env:AGENTOPS_RUN_DIR 'tree-pids.txt' }
function Add-PidLine([string]$Line) {
  for ($i = 0; $i -lt 100; $i++) {
    try { [System.IO.File]::AppendAllText($PidFile, $Line + "`n"); return } catch { Start-Sleep -Milliseconds 20 }
  }
}
Add-PidLine ('{0} {1} {2}' -f $Role, $PID, $self.StartTime.ToFileTimeUtc())
if ($Depth -gt 0) {
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $self.MainModule.FileName
  if ($ShellExecute) { $psi.UseShellExecute = $true; $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden }
  else { $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true }
  $childArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $MyInvocation.MyCommand.Path, '-Role', 'descendant',
    '-Depth', [string]($Depth - 1), '-HoldMs', [string]$HoldMs, '-PidFile', $PidFile)
  if ($ShellExecute) { $childArgs += '-ShellExecute' }
  foreach ($a in $childArgs) { [void]$psi.ArgumentList.Add($a) }
  [void][System.Diagnostics.Process]::Start($psi)
}
if ($Role -eq 'agent') {
  [Console]::Out.WriteLine('tree agent started')
  [Console]::Out.Flush()
  if ($AgentHoldMs -gt 0) { Start-Sleep -Milliseconds $AgentHoldMs }
  else {
    # Exit as soon as every level of the chain has registered itself.
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
      $lines = @()
      try { $lines = @([System.IO.File]::ReadAllLines($PidFile) | Where-Object { $_ }) } catch { }
      if ($lines.Count -ge $Depth + 1) { break }
      Start-Sleep -Milliseconds 100
    }
  }
  exit 0
}
Start-Sleep -Milliseconds $HoldMs
exit 0
