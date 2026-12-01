# AgentOps test fixture (no model quota). Reports exactly what a launched agent process received.
# Started only by tests\Test-AgentOps.ps1 through the PowerShell -File wrapper.
[CmdletBinding(PositionalBinding = $false)]
param(
  [int]$SleepMs = 0,
  [int]$ExitCode = 0,
  [string]$PromptFile,
  [switch]$EmitStderr,
  # Names of environment variables, separated by commas: the facts then say which of them this process has.
  # Only "set" or "not set" is reported, never a value.
  [string]$ReportEnvironment,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
$utf8 = [System.Text.UTF8Encoding]::new($false)
function Get-Sha([byte[]]$Bytes) {
  $s = [System.Security.Cryptography.SHA256]::Create()
  try { return -join ($s.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') }) } finally { $s.Dispose() }
}
[Console]::Out.WriteLine('fixture line one')
[Console]::Out.Flush()
if ($EmitStderr) { [Console]::Error.WriteLine('fixture stderr line') }
if ($SleepMs -gt 0) { Start-Sleep -Milliseconds $SleepMs }
$items = @()
foreach ($a in @($Rest)) {
  if ($null -eq $a) { continue }
  $items += [ordered]@{ chars = $a.Length; sha256 = (Get-Sha $utf8.GetBytes([string]$a)) }
}
$facts = [ordered]@{
  helper = 'fixture-agent.ps1'
  argc = $items.Count
  args = $items
  promptFile = $null
  env = [ordered]@{ runDir = $env:AGENTOPS_RUN_DIR; runId = $env:AGENTOPS_RUN_ID }
  commandLineChars = [Environment]::CommandLine.Length
  commandLineSha256 = (Get-Sha $utf8.GetBytes([Environment]::CommandLine))
}
if ($PromptFile) {
  $bytes = [System.IO.File]::ReadAllBytes($PromptFile)
  $facts.promptFile = [ordered]@{ path = $PromptFile; bytes = $bytes.Length; sha256 = (Get-Sha $bytes) }
}
if ($ReportEnvironment) {
  $present = [ordered]@{}
  foreach ($name in $ReportEnvironment.Split(',')) {
    $n = $name.Trim()
    if ($n) { $present[$n] = ($null -ne [Environment]::GetEnvironmentVariable($n)) }
  }
  $facts['environmentSet'] = $present
}
[Console]::Out.WriteLine('FACTS ' + (ConvertTo-Json -InputObject $facts -Depth 5 -Compress -EscapeHandling EscapeNonAscii))
exit $ExitCode
