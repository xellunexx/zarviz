# AgentOps adoption suite: process ownership / stop, run.json synchronization, relocation, strict validation.
# Spends no model quota: local fixtures in a sandbox copy of the toolkit, and for the real CLIs only --version.
# Companion of tests\Test-AgentOps.ps1 (the launch-hardening regression suite), which it does not replace.
#
#   pwsh -NoProfile -ExecutionPolicy Bypass -File tests\Test-AgentOps-Adoption.ps1
#     -ToolkitRoot <dir>  test another copy of the toolkit (default: the parent of this folder)
#     -KeepSandbox        leave tests\.tmp\<sandbox> in place for inspection
#     -JarvisImporter <path to agentpolicy.mjs>
#                         also ask the Jarvis importer itself (needs node). Its exported function
#                         parseAgentOpsRegistry is called on files in the sandbox; it validates in memory, nothing is
#                         imported, saved or launched. Without this switch the two importer-* cases are SKIPped.
#
# Outcomes: PASS / FAIL / SKIP, plus FACT lines (measurements that back statements in tool-registry.json).
# Exit code 1 when any case FAILs.
param(
  [string]$ToolkitRoot,
  [switch]$KeepSandbox,
  [string]$JarvisImporter
)
$ErrorActionPreference = 'Stop'
$TestsDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ToolkitRoot) { $ToolkitRoot = Split-Path -Parent $TestsDir }
$ToolkitRoot = (Resolve-Path -LiteralPath $ToolkitRoot).Path
$HelpersDir = Join-Path $TestsDir 'helpers'
$Utf8 = [System.Text.UTF8Encoding]::new($false)
$PwshExe = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$LibPath = Join-Path $ToolkitRoot 'agentops-lib.ps1'
. $LibPath
$WrapperHostArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File')
function Test-HasCommand([string]$Name) { return [bool](Get-Command $Name -ErrorAction SilentlyContinue) }

# ---------------------------------------------------------------------------------------------- harness
$script:Results = [System.Collections.Generic.List[object]]::new()
function Add-Result([string]$Id, [string]$Outcome, [string]$Detail) {
  $script:Results.Add([pscustomobject]@{ id = $Id; outcome = $Outcome; detail = $Detail })
  Write-Host ('{0,-4} {1} :: {2}' -f $Outcome, $Id, $Detail)
}
function Test-Case([string]$Id, [scriptblock]$Body) {
  try { Add-Result $Id 'PASS' ([string](@(& $Body) | Select-Object -Last 1)) }
  catch {
    $msg = ($_.Exception.Message -replace '\s+', ' ')
    if ($msg -like 'SKIP:*') { Add-Result $Id 'SKIP' $msg.Substring(5).Trim() } else { Add-Result $Id 'FAIL' $msg }
  }
}
function Fact-Case([string]$Id, [scriptblock]$Body) {
  try { Add-Result $Id 'FACT' ([string](@(& $Body) | Select-Object -Last 1)) }
  catch {
    $msg = ($_.Exception.Message -replace '\s+', ' ')
    if ($msg -like 'SKIP:*') { Add-Result $Id 'SKIP' $msg.Substring(5).Trim() } else { Add-Result $Id 'FAIL' $msg }
  }
}
function Assert([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Skip([string]$Why) { throw "SKIP: $Why" }
function Short([string]$Text, [int]$Max = 220) {
  if ($null -eq $Text) { return '' }
  $t = ($Text -replace '\s+', ' ').Trim()
  if ($t.Length -gt $Max) { return $t.Substring(0, $Max) + '...' }
  return $t
}
function Get-Sha([byte[]]$Bytes) {
  $s = [System.Security.Cryptography.SHA256]::Create()
  try { return -join ($s.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') }) } finally { $s.Dispose() }
}
function Get-FileSha([string]$Path) {
  for ($i = 0; $i -lt 40; $i++) { try { return (Get-Sha ([System.IO.File]::ReadAllBytes($Path))) } catch { Start-Sleep -Milliseconds 25 } }
  throw "cannot read $Path"
}
function Invoke-Capped {
  param([string]$Exe, [string[]]$ArgList, [int]$TimeoutMs = 60000, [string]$Cwd = $TestsDir)
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $Exe; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.WorkingDirectory = $Cwd
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
  $psi.StandardOutputEncoding = $Utf8; $psi.StandardErrorEncoding = $Utf8
  foreach ($a in $ArgList) { [void]$psi.ArgumentList.Add($a) }
  $p = [System.Diagnostics.Process]::new(); $p.StartInfo = $psi
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  [void]$p.Start()
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  try { $p.StandardInput.Close() } catch { }
  $timedOut = -not $p.WaitForExit($TimeoutMs)
  if ($timedOut) { try { $p.Kill($true) } catch { }; [void]$p.WaitForExit(5000) } else { $p.WaitForExit() }
  $r = [pscustomobject]@{
    exitCode = $p.ExitCode; timedOut = $timedOut; ms = $sw.ElapsedMilliseconds
    stdout = $(if ($o.Wait(5000)) { $o.Result } else { '' }); stderr = $(if ($e.Wait(5000)) { $e.Result } else { '' })
  }
  $p.Dispose()
  return $r
}
function Invoke-Ctl([string]$Root, [string[]]$CtlArgs, [int]$TimeoutMs = 90000) {
  $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @((Join-Path $Root 'agentctl.ps1')) + @($CtlArgs)) $TimeoutMs
  $json = $null
  try { if ($r.stdout -and $r.stdout.Trim()) { $json = $r.stdout | ConvertFrom-Json } } catch { $json = $null }
  $r | Add-Member -NotePropertyName json -NotePropertyValue $json
  return $r
}
function Start-Hidden([string[]]$ArgList) {
  # A detached helper process (stdio not connected to this suite).
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $PwshExe; $psi.UseShellExecute = $true; $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  foreach ($a in $ArgList) { [void]$psi.ArgumentList.Add($a) }
  return [System.Diagnostics.Process]::Start($psi)
}
function Get-ResultLine([string]$Text) {
  foreach ($line in ($Text -split "`r?`n")) { if ($line.StartsWith('RESULT ')) { return ($line.Substring(7) | ConvertFrom-Json) } }
  return $null
}
function Get-FactsFromText([string]$Text) {
  foreach ($line in ($Text -split "`r?`n")) { if ($line.StartsWith('FACTS ')) { return ($line.Substring(6) | ConvertFrom-Json) } }
  return $null
}

# ---------------------------------------------------------------------------------------------- process helpers
function Get-StartTicks([int]$ProcId) {
  try { $p = [System.Diagnostics.Process]::GetProcessById($ProcId); if ($p.HasExited) { return [long]0 }; return $p.StartTime.ToFileTimeUtc() } catch { return [long]0 }
}
function Test-LiveExact($ProcId, $Ticks) { return ($ProcId -and $Ticks -and ((Get-StartTicks ([int]$ProcId)) -eq [long]$Ticks)) }
function Stop-Exact($ProcId, $Ticks) {
  # Ends a process only when both its id and its creation time match what the test recorded.
  if (-not (Test-LiveExact $ProcId $Ticks)) { return }
  try { $p = [System.Diagnostics.Process]::GetProcessById([int]$ProcId); if ($p.StartTime.ToFileTimeUtc() -eq [long]$Ticks) { $p.Kill() } } catch { }
}
function Wait-Until([scriptblock]$Condition, [int]$TimeoutMs = 10000, [int]$StepMs = 100) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) { if (& $Condition) { return $true }; Start-Sleep -Milliseconds $StepMs }
  return [bool](& $Condition)
}

# ---------------------------------------------------------------------------------------------- sandbox
$rand = [System.IO.Path]::GetRandomFileName().Replace('.', '').Substring(0, 6)
$SandboxParent = Join-Path (Join-Path $TestsDir '.tmp') "ad $rand"
$Sandbox = Join-Path $SandboxParent 'agent ops'          # toolkit copy with fixture policies
$Relocated = Join-Path $SandboxParent 'moved toolkit'    # toolkit copy with the real policies.json, at another path
$ProjectDir = Join-Path $SandboxParent 'project dir'
$PromptDir = Join-Path $SandboxParent 'prompts'
foreach ($d in $Sandbox, $Relocated, $ProjectDir, $PromptDir, (Join-Path $Sandbox 'helpers')) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
foreach ($target in $Sandbox, $Relocated) {
  Get-ChildItem -LiteralPath $ToolkitRoot -File | Where-Object { $_.Name -notmatch '^(DONE|BLOCKED).*\.txt$' -and $_.Extension -in '.ps1', '.json', '.txt', '.py', '.html' } |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $target $_.Name) -Force }
  Copy-Item -LiteralPath (Join-Path $ToolkitRoot 'briefs') -Destination (Join-Path $target 'briefs') -Recurse -Force
}
Get-ChildItem -LiteralPath $HelpersDir -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $Sandbox "helpers\$($_.Name)") -Force }
$FixtureScript = Join-Path $Sandbox 'helpers\fixture-agent.ps1'
$TreeScript = Join-Path $Sandbox 'helpers\tree-agent.ps1'
$WorkerScript = Join-Path $Sandbox 'helpers\meta-worker.ps1'
$SandboxLib = Join-Path $Sandbox 'agentops-lib.ps1'
$SandboxRuns = Join-Path $Sandbox 'runs'
$RealPolicyRaw = [System.IO.File]::ReadAllText((Join-Path $ToolkitRoot 'policies.json'), $Utf8)
$RegistryRaw = [System.IO.File]::ReadAllBytes((Join-Path $Sandbox 'tool-registry.json'))
Write-Host "toolkit under test: $ToolkitRoot"
Write-Host "sandbox: $SandboxParent"
Write-Host "pwsh: $PwshExe ($($PSVersionTable.PSVersion))"

function New-Wrapper([string]$Script, [string[]]$Fixed, [string]$Transport = 'single-argument') {
  return [ordered]@{
    displayName = 'fixture (PowerShell -File wrapper)'; testOnly = $true; executable = 'pwsh'
    prefixArgs = @($WrapperHostArgs) + @($Script)
    fixedArgs = $Fixed; promptTransport = $Transport; model = $null; effort = $null; permissionProfile = 'local-test-only'
  }
}
function New-BasePolicy {
  $agents = [ordered]@{}
  $agents['t-arg'] = New-Wrapper $FixtureScript @('{{PROMPT}}')
  $agents['t-slow'] = New-Wrapper $FixtureScript @('-SleepMs', '25000', '{{PROMPT}}')
  $agents['t-exit7'] = New-Wrapper $FixtureScript @('-ExitCode', '7', '{{PROMPT}}')
  $agents['t-tree'] = New-Wrapper $TreeScript @('-Depth', '2', '-HoldMs', '60000', '-AgentHoldMs', '60000', '{{PROMPT}}')
  $agents['t-pipe'] = New-Wrapper $TreeScript @('-Depth', '1', '-HoldMs', '40000', '{{PROMPT}}')
  $agents['t-detached'] = New-Wrapper $TreeScript @('-Depth', '1', '-HoldMs', '40000', '-ShellExecute', '{{PROMPT}}')
  return [ordered]@{
    schemaVersion = 1
    approval = [ordered]@{ approvedBy = 'agentops-adoption-suite'; approvedAt = '2026-12-01T00:00:00+00:00'; scope = 'AgentOps adoption suite fixtures only (sandbox copy, test-only agents).' }
    agents = $agents
  }
}
function ConvertTo-PolicyJson($Policy) { return (ConvertTo-Json -InputObject $Policy -Depth 8) }
function Set-SandboxPolicy($Policy) { [System.IO.File]::WriteAllText((Join-Path $Sandbox 'policies.json'), (ConvertTo-PolicyJson $Policy), $Utf8) }
function Set-SandboxPolicyBytes([byte[]]$Bytes) { [System.IO.File]::WriteAllBytes((Join-Path $Sandbox 'policies.json'), $Bytes) }
function New-PromptFile([string]$Name, [string]$Text) {
  $path = Join-Path $PromptDir $Name
  [System.IO.File]::WriteAllBytes($path, $Utf8.GetBytes($Text))
  return $path
}
$BriefText = "# Adoption suite brief`r`nline with ""quotes"" and a trailing backslash \`r`n"
$Brief = New-PromptFile 'brief.md' $BriefText
$BriefSha = Get-Sha $Utf8.GetBytes($BriefText)

function Read-Meta([string]$RunDir) {
  for ($i = 0; $i -lt 20; $i++) {
    try { return ([System.IO.File]::ReadAllText((Join-Path $RunDir 'run.json')) | ConvertFrom-Json) } catch { Start-Sleep -Milliseconds 30 }
  }
  return $null
}
function Test-Terminal($Meta) { return ($Meta -and $Meta.status -notin 'created', 'starting', 'running') }
function Wait-Meta([string]$RunDir, [scriptblock]$Until, [int]$TimeoutSec = 30) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec); $m = $null
  while ((Get-Date) -lt $deadline) {
    $m = Read-Meta $RunDir
    if ($m -and (& $Until $m)) { return $m }
    Start-Sleep -Milliseconds 150
  }
  return $m
}
function Start-Run([string]$Agent, [string]$PromptPath = $Brief, [string]$Root = $Sandbox) {
  $r = Invoke-Ctl $Root @('launch', $Agent, $ProjectDir, $PromptPath)
  if ($r.exitCode -ne 0 -or -not $r.json -or -not $r.json.runDir) { throw "launch of $Agent failed: exit=$($r.exitCode) stdout=<$(Short $r.stdout)> stderr=<$(Short $r.stderr)>" }
  return $r.json
}
function Get-TreePids([string]$RunDir) {
  $file = Join-Path $RunDir 'tree-pids.txt'
  $rows = @()
  try { foreach ($line in [System.IO.File]::ReadAllLines($file)) { $p = $line.Split(' '); if ($p.Count -eq 3) { $rows += [pscustomobject]@{ role = $p[0]; pid = [int]$p[1]; ticks = [long]$p[2] } } } } catch { }
  return $rows
}
function Get-RunLeftovers([string]$RunDir) {
  return @(Get-ChildItem -LiteralPath $RunDir -File -Force | Where-Object { $_.Name -like 'run.json.tmp-*' -or $_.Name -eq 'run.lock' } | ForEach-Object Name)
}
function Stop-RunProcesses([string]$RunDir) {
  # Test cleanup only: ends what a run started, by command line (names this sandbox) or by the recorded identity.
  foreach ($row in (Get-TreePids $RunDir)) { Stop-Exact $row.pid $row.ticks }
  $m = Read-Meta $RunDir
  foreach ($id in @($m.processId, $m.runnerPid)) {
    if (-not $id) { continue }
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$id)" -ErrorAction SilentlyContinue
    if ($info -and $info.CommandLine -and $info.CommandLine.Contains($SandboxParent)) { try { (Get-Process -Id ([int]$id)).Kill() } catch { } }
  }
}
function Start-Decoy {
  # An unrelated live process standing in for "whatever now owns a process id that a run once recorded".
  $p = Start-Hidden (@($WrapperHostArgs) + @($TreeScript, '-Role', 'descendant', '-Depth', '0', '-HoldMs', '90000', '-PidFile', (Join-Path $SandboxParent 'decoys.txt')))
  $ticks = $p.StartTime.ToFileTimeUtc()
  return [pscustomobject]@{ pid = $p.Id; ticks = $ticks }
}
function New-CraftedRun([string]$Name, [System.Collections.IDictionary]$Fields) {
  $dir = Join-Path $SandboxRuns $Name
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $meta = [ordered]@{
    runId = $Name; agent = 't-arg'; displayName = 'crafted'; status = 'running'; createdAt = (Get-Date).AddMinutes(-5).ToString('o'); startedAt = (Get-Date).AddMinutes(-5).ToString('o'); completedAt = $null
    projectDir = $ProjectDir; promptFile = $Brief; promptCopy = $Brief; executable = $PwshExe; runDir = $dir
    stdoutPath = (Join-Path $dir 'stdout.log'); stderrPath = (Join-Path $dir 'stderr.log'); runnerPid = $null; processId = $null; exitCode = $null
    permissionProfile = 'local-test-only'; model = $null; effort = $null
  }
  foreach ($k in $Fields.Keys) { $meta[$k] = $Fields[$k] }
  [System.IO.File]::WriteAllText((Join-Path $dir 'run.json'), (ConvertTo-Json -InputObject $meta -Depth 6), $Utf8)
  return $dir
}

Set-SandboxPolicy (New-BasePolicy)
Test-Case 'fixture-policy-validates' {
  $r = Invoke-Ctl $Sandbox @('validate')
  Assert ($r.exitCode -eq 0 -and $r.json -and $r.json.ok -eq $true) "exit=$($r.exitCode) problems=<$(Short (@($r.json.problems) -join ' | ') 500)> stderr=<$(Short $r.stderr)>"
  "ok=true for $(@((New-BasePolicy).agents.Keys).Count) fixture agents"
}

# ============================================================================================== stop: terminal states
foreach ($pair in @(@('t-arg', 'completed'), @('t-exit7', 'failed'))) {
  Test-Case "stop-on-a-$($pair[1])-run-changes-nothing" {
    $run = Start-Run $pair[0]
    $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 40
    Assert ($m.status -eq $pair[1]) "setup: run ended as $($m.status), wanted $($pair[1])"
    $before = Get-FileSha (Join-Path $run.runDir 'run.json')
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    $after = Read-Meta $run.runDir
    Assert ($s.exitCode -eq 0) "stop exit code $($s.exitCode): <$(Short $s.stderr)>"
    Assert ($after.status -eq $pair[1]) "a $($pair[1]) run was rewritten as status=$($after.status)"
    Assert ((Get-FileSha (Join-Path $run.runDir 'run.json')) -eq $before) 'run.json bytes changed although the run was already finished'
    Assert ($s.json.stopped -eq $false -and $s.json.noop -eq $true) "stop output should say stopped=false noop=true: <$(Short $s.stdout)>"
    "status stays $($pair[1]) (exit code $($after.exitCode)), run.json byte-identical, stop reports noop"
  }
}
Test-Case 'stop-twice-second-call-is-a-noop' {
  $run = Start-Run 't-slow'
  try {
    $m = Wait-Meta $run.runDir { param($x) $x.status -eq 'running' -and $x.processId } 20
    Assert ($m.status -eq 'running') "setup: run never reached running (status=$($m.status))"
    $s1 = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    $m1 = Read-Meta $run.runDir
    Assert ($s1.exitCode -eq 0 -and $s1.json.stopped -eq $true -and $m1.status -eq 'stopped') "first stop: exit=$($s1.exitCode) status=$($m1.status) <$(Short $s1.stdout)>"
    $before = Get-FileSha (Join-Path $run.runDir 'run.json')
    $s2 = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    Assert ($s2.exitCode -eq 0 -and $s2.json.noop -eq $true -and $s2.json.stopped -eq $false) "second stop should be a noop: <$(Short $s2.stdout)>"
    Assert ((Get-FileSha (Join-Path $run.runDir 'run.json')) -eq $before) 'the second stop rewrote run.json'
    "first stop: stopped; second stop: noop, run.json byte-identical (completedAt $($m1.completedAt))"
  } finally { Stop-RunProcesses $run.runDir }
}

# ============================================================================================== stop: process identity
Test-Case 'stop-never-kills-a-process-that-reuses-a-recorded-pid' {
  $a = Start-Decoy; $b = Start-Decoy
  try {
    # run.json names two process ids that now belong to other processes (the recorded creation times differ).
    $dir = New-CraftedRun 'crafted-reused-pids' ([ordered]@{ runnerPid = $a.pid; runnerStartTicks = [string]($a.ticks - 600000000); processId = $b.pid; processStartTicks = [string]($b.ticks - 600000000); revision = 3 })
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', 'crafted-reused-pids')
    Start-Sleep -Milliseconds 500
    $aliveA = Test-LiveExact $a.pid $a.ticks; $aliveB = Test-LiveExact $b.pid $b.ticks
    Assert ($aliveA -and $aliveB) "stop killed a process that only shared a process id with the run (decoy runner alive=$aliveA, decoy agent alive=$aliveB)"
    $m = Read-Meta $dir
    Assert ($s.exitCode -eq 0 -and $s.json.stopped -eq $false) "stop should report that it stopped nothing: exit=$($s.exitCode) <$(Short $s.stdout)>"
    Assert ($m.status -eq 'runner-lost') "run.json should be reconciled to runner-lost (nothing of this run is alive); status=$($m.status)"
    "both decoys alive; stop stopped nothing; stale 'running' reconciled to runner-lost"
  } finally { Stop-Exact $a.pid $a.ticks; Stop-Exact $b.pid $b.ticks }
}
Test-Case 'stop-never-kills-a-reused-pid-recorded-by-an-older-controller' {
  $a = Start-Decoy; $b = Start-Decoy
  try {
    # Metadata as the pre-hardening controller wrote it: process ids only, no identity.
    $dir = New-CraftedRun 'crafted-legacy-pids' ([ordered]@{ runnerPid = $a.pid; processId = $b.pid })
    $before = Get-FileSha (Join-Path $dir 'run.json')
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', 'crafted-legacy-pids')
    Start-Sleep -Milliseconds 500
    $aliveA = Test-LiveExact $a.pid $a.ticks; $aliveB = Test-LiveExact $b.pid $b.ticks
    Assert ($aliveA -and $aliveB) "stop killed a process it could not identify (decoy runner alive=$aliveA, decoy agent alive=$aliveB)"
    Assert ($s.exitCode -eq 1 -and ($s.stderr + $s.stdout) -match 'verif') "stop should refuse with a message about verification: exit=$($s.exitCode) <$(Short ($s.stderr + ' ' + $s.stdout))>"
    Assert ((Get-FileSha (Join-Path $dir 'run.json')) -eq $before) 'run.json was changed although nothing could be verified'
    "both decoys alive; stop refused (exit 1): $(Short $s.stderr 150)"
  } finally { Stop-Exact $a.pid $a.ticks; Stop-Exact $b.pid $b.ticks }
}
Test-Case 'stop-refuses-when-a-recorded-process-cannot-be-inspected' {
  # Process id 4 (System) exists but its creation time cannot be read by a normal user: alive-or-not is unknowable.
  # Guard: a controller without identity checks would simply try to kill whatever id run.json names.
  Assert (Test-HasCommand 'Get-AgentOpsRunProcessState') 'agentops-lib.ps1 has no process identity check; stop acts on bare process ids (not exercised against a system process)'
  $dir = New-CraftedRun 'crafted-uninspectable' ([ordered]@{ runnerPid = 4; runnerStartTicks = '123'; revision = 2 })
  $before = Get-FileSha (Join-Path $dir 'run.json')
  $s = Invoke-Ctl $Sandbox @('stop', '-RunId', 'crafted-uninspectable')
  Assert ($s.exitCode -eq 1 -and ($s.stderr + $s.stdout) -match 'verif') "expected a refusal: exit=$($s.exitCode) <$(Short ($s.stderr + ' ' + $s.stdout))>"
  Assert ((Get-FileSha (Join-Path $dir 'run.json')) -eq $before) 'run.json was changed'
  $st = Invoke-Ctl $Sandbox @('status', '-RunId', 'crafted-uninspectable')
  Assert ($st.exitCode -eq 0 -and $st.json.status -eq 'running') "status must not write the run off: exit=$($st.exitCode) status=$($st.json.status)"
  "stop refused (exit 1) and status left the run as running"
}

# ============================================================================================== stop: whole tree
Test-Case 'stop-kills-the-whole-process-tree' {
  $run = Start-Run 't-tree'
  try {
    Assert (Wait-Until { @(Get-TreePids $run.runDir).Count -ge 3 } 25000) "setup: the agent's chain did not start (pids: $(@(Get-TreePids $run.runDir).Count))"
    $m = Wait-Meta $run.runDir { param($x) $x.status -eq 'running' -and $x.processId } 10
    $tree = @(Get-TreePids $run.runDir)
    Assert (@($tree | Where-Object { -not (Test-LiveExact $_.pid $_.ticks) }).Count -eq 0) 'setup: part of the chain is already gone'
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    [void](Wait-Until { @($tree | Where-Object { Test-LiveExact $_.pid $_.ticks }).Count -eq 0 } 6000)
    $alive = @($tree | Where-Object { Test-LiveExact $_.pid $_.ticks } | ForEach-Object { "$($_.role)#$($_.pid)" })
    $after = Read-Meta $run.runDir
    Assert ($s.exitCode -eq 0 -and $s.json.stopped -eq $true) "stop failed: exit=$($s.exitCode) <$(Short $s.stdout)> <$(Short $s.stderr)>"
    Assert ($alive.Count -eq 0) "still alive after stop: $($alive -join ', ') (the agent's descendants were not ended)"
    Assert (-not (Get-StartTicks ([int]$m.runnerPid))) 'the runner is still alive after stop'
    Assert ($after.status -eq 'stopped' -and $after.completedAt) "run.json status=$($after.status)"
    Assert (@(Get-RunLeftovers $run.runDir).Count -eq 0) "leftover files: $(@(Get-RunLeftovers $run.runDir) -join ', ')"
    "agent + child + grandchild + runner all ended (mechanism: $($s.json.mechanism), $(@($s.json.processesStopped).Count) processes); status=stopped"
  } finally { Stop-RunProcesses $run.runDir }
}
Test-Case 'stop-ends-an-agent-whose-runner-died' {
  $run = Start-Run 't-tree'
  try {
    Assert (Wait-Until { @(Get-TreePids $run.runDir).Count -ge 3 } 25000) 'setup: the chain did not start'
    $m = Wait-Meta $run.runDir { param($x) $x.status -eq 'running' -and $x.processId } 10
    $tree = @(Get-TreePids $run.runDir)
    $runnerTicks = Get-StartTicks ([int]$m.runnerPid)
    Stop-Exact $m.runnerPid $runnerTicks
    Assert (Wait-Until { -not (Get-StartTicks ([int]$m.runnerPid)) } 5000) 'setup: could not end the runner'
    $st = Invoke-Ctl $Sandbox @('status', '-RunId', $run.runId)
    Assert ($st.json.status -eq 'running' -and $st.json.runnerRunning -eq $false -and $st.json.childRunning -eq $true) "status with a dead runner and a live agent: status=$($st.json.status) runnerRunning=$($st.json.runnerRunning) childRunning=$($st.json.childRunning)"
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    [void](Wait-Until { @($tree | Where-Object { Test-LiveExact $_.pid $_.ticks }).Count -eq 0 } 6000)
    $alive = @($tree | Where-Object { Test-LiveExact $_.pid $_.ticks } | ForEach-Object { "$($_.role)#$($_.pid)" })
    $after = Read-Meta $run.runDir
    Assert ($s.exitCode -eq 0 -and $s.json.stopped -eq $true) "stop failed: exit=$($s.exitCode) <$(Short $s.stdout)> <$(Short $s.stderr)>"
    Assert ($alive.Count -eq 0) "still alive after stop: $($alive -join ', ')"
    Assert ($after.status -eq 'stopped') "run.json status=$($after.status)"
    "runner already dead: status said running/childRunning; stop ended agent + descendants by identity (mechanism: $($s.json.mechanism)); status=stopped"
  } finally { Stop-RunProcesses $run.runDir }
}

# ============================================================================================== pipes and survivors
Test-Case 'agent-exit-with-a-pipe-holding-descendant-does-not-hang-the-run' {
  $run = Start-Run 't-pipe'
  try {
    $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 13
    $tree = @(Get-TreePids $run.runDir)
    $desc = @($tree | Where-Object role -eq 'descendant')[0]
    Assert ($null -ne $desc) 'setup: the descendant did not start'
    Assert (Test-Terminal $m) "the agent exited but run.json still says status=$($m.status) after 13 s (the runner is waiting for the output pipe a descendant holds)"
    Assert ($m.status -eq 'completed' -and $m.exitCode -eq 0) "status=$($m.status) exitCode=$($m.exitCode)"
    Assert (Test-LiveExact $desc.pid $desc.ticks) 'the descendant was killed although the run completed normally'
    Assert ($m.outputDrain -eq 'abandoned') "run.json outputDrain=<$($m.outputDrain)>, expected abandoned"
    Assert (@($m.survivors | Where-Object { [int]$_.pid -eq $desc.pid }).Count -eq 1) "run.json survivors does not name the descendant $($desc.pid): <$(Short (ConvertTo-Json -InputObject @($m.survivors) -Compress))>"
    Assert (Wait-Until { -not (Get-StartTicks ([int]$m.runnerPid)) } 4000) 'the runner is still alive after recording the result'
    $jobNote = ''
    if (Test-HasCommand 'Initialize-AgentOpsNative') {
      Initialize-AgentOpsNative
      $h = [AgentOps.Native]::OpenRunJob([string]$m.ownership.jobName)
      $jobNote = "; job '$($m.ownership.jobName)' openable by name after the runner exited = $($h -ne [IntPtr]::Zero)"
      [AgentOps.Native]::CloseJob($h)
    }
    $before = Get-FileSha (Join-Path $run.runDir 'run.json')
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    Assert ($s.json.noop -eq $true -and (Test-LiveExact $desc.pid $desc.ticks)) "stop on the finished run must be a noop and must not kill the survivor: <$(Short $s.stdout)>"
    Assert (@($s.json.survivorsAlive).Count -eq 1) "stop output should list the live survivor: <$(Short $s.stdout)>"
    Assert ((Get-FileSha (Join-Path $run.runDir 'run.json')) -eq $before) 'run.json changed'
    "status=completed exit=0 recorded while the descendant still held the pipes; outputDrain=abandoned; survivor $($desc.pid) recorded and left alive; stop=noop$jobNote"
  } finally { Stop-RunProcesses $run.runDir }
}
Test-Case 'descendant-without-the-pipes-is-recorded-as-a-survivor' {
  $run = Start-Run 't-detached'
  try {
    $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 20
    $desc = @(Get-TreePids $run.runDir | Where-Object role -eq 'descendant')[0]
    Assert ($m.status -eq 'completed' -and $m.exitCode -eq 0) "status=$($m.status) exitCode=$($m.exitCode)"
    Assert ($null -ne $desc -and (Test-LiveExact $desc.pid $desc.ticks)) 'setup: the descendant is not alive'
    Assert ($m.outputDrain -eq 'complete') "outputDrain=<$($m.outputDrain)>, expected complete (this descendant holds no pipe)"
    Assert (@($m.survivors | Where-Object { [int]$_.pid -eq $desc.pid }).Count -eq 1) "run.json survivors does not name the descendant: <$(Short (ConvertTo-Json -InputObject @($m.survivors) -Compress))>"
    $st = Invoke-Ctl $Sandbox @('status', '-RunId', $run.runId)
    Assert (@($st.json.survivorsAlive).Count -eq 1) "status should list the live survivor: <$(Short $st.stdout 300)>"
    "status=completed, outputDrain=complete, survivor $($desc.pid) recorded and reported by status"
  } finally { Stop-RunProcesses $run.runDir }
}

# ============================================================================================== stale metadata
Test-Case 'stale-running-metadata-is-reconciled' {
  $run = Start-Run 't-slow'
  try {
    $m = Wait-Meta $run.runDir { param($x) $x.status -eq 'running' -and $x.processId } 20
    Assert ($m.status -eq 'running') "setup: status=$($m.status)"
    $rt = Get-StartTicks ([int]$m.runnerPid); $ct = Get-StartTicks ([int]$m.processId)
    Stop-Exact $m.runnerPid $rt; Stop-Exact $m.processId $ct
    Assert (Wait-Until { -not (Get-StartTicks ([int]$m.runnerPid)) -and -not (Get-StartTicks ([int]$m.processId)) } 5000) 'setup: could not end runner and agent'
    $st = Invoke-Ctl $Sandbox @('status', '-RunId', $run.runId)
    $after = Read-Meta $run.runDir
    Assert ($st.exitCode -eq 0 -and $st.json.status -eq 'runner-lost') "status reported <$($st.json.status)> for a run whose runner and agent are both gone"
    Assert ($after.status -eq 'runner-lost' -and $after.completedAt -and $after.error) "run.json status=$($after.status) completedAt=$($after.completedAt) error=<$($after.error)>"
    $before = Get-FileSha (Join-Path $run.runDir 'run.json')
    $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
    Assert ($s.json.noop -eq $true -and (Get-FileSha (Join-Path $run.runDir 'run.json')) -eq $before) 'stop after the reconcile should be a noop'
    "status found runner and agent gone and recorded runner-lost (error: $(Short $after.error 90)); later stop is a noop"
  } finally { Stop-RunProcesses $run.runDir }
}
Test-Case 'stop-racing-a-finishing-run-keeps-a-consistent-result' {
  $seen = @()
  foreach ($delay in 0, 250, 500, 800, 1200) {
    $run = Start-Run 't-arg'
    try {
      Start-Sleep -Milliseconds $delay
      $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)
      $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 30
      Assert ($s.exitCode -eq 0) "stop exit=$($s.exitCode) <$(Short $s.stderr)>"
      $consistent = (($m.status -eq 'completed' -and $m.exitCode -eq 0) -or ($m.status -eq 'stopped' -and $null -eq $m.exitCode))
      Assert $consistent "delay ${delay}ms: inconsistent result status=$($m.status) exitCode=$($m.exitCode) (stop said stopped=$($s.json.stopped))"
      Assert (($m.status -eq 'stopped') -eq ($s.json.stopped -eq $true)) "delay ${delay}ms: stop said stopped=$($s.json.stopped) but run.json says $($m.status)"
      Assert (@(Get-RunLeftovers $run.runDir).Count -eq 0) "leftover files: $(@(Get-RunLeftovers $run.runDir) -join ', ')"
      $seen += "$delay ms -> $($m.status)"
    } finally { Stop-RunProcesses $run.runDir }
  }
  $seen -join '; '
}

# ============================================================================================== run.json protocol
function New-MetaDir([string]$Name) {
  $dir = Join-Path $SandboxParent "meta\$Name"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $dir 'run.json'), '{ "runId": "meta", "status": "running", "shared": 0, "revision": 1 }', $Utf8)
  return $dir
}
function Start-Worker([string]$Mode, [string]$RunDir, [string[]]$Extra) {
  return (@($WrapperHostArgs) + @($WorkerScript, '-Mode', $Mode, '-LibPath', $SandboxLib, '-RunDir', $RunDir) + @($Extra))
}
Test-Case 'concurrent-writers-lose-no-update-and-readers-see-no-torn-file' {
  $dir = New-MetaDir 'stress'
  $writers = 6; $count = 40
  $jobs = @()
  $jobs += Start-ThreadJob -ArgumentList $PwshExe, (Start-Worker 'reader' $dir @('-Ms', '9000')) -ScriptBlock { param($exe, $a) & $exe @a 2>&1 | Out-String }
  foreach ($w in 1..$writers) { $jobs += Start-ThreadJob -ArgumentList $PwshExe, (Start-Worker 'writer' $dir @('-Id', "$w", '-Count', "$count")) -ScriptBlock { param($exe, $a) & $exe @a 2>&1 | Out-String } }
  $outs = @($jobs | ForEach-Object { Receive-Job $_ -Wait -AutoRemoveJob })
  $results = @($outs | ForEach-Object { Get-ResultLine $_ } | Where-Object { $_ })
  $reader = @($results | Where-Object mode -eq 'reader')[0]
  $w = @($results | Where-Object mode -eq 'writer')
  Assert ($w.Count -eq $writers -and $null -ne $reader) "workers did not report: $(Short ($outs -join ' | ') 400)"
  $final = [System.IO.File]::ReadAllText((Join-Path $dir 'run.json')) | ConvertFrom-Json
  $lostOwn = @(1..$writers | Where-Object { [int]$final."w_$_" -ne $count })
  $errors = ($w | Measure-Object errors -Sum).Sum
  Assert ($errors -eq 0) "$errors writer errors (last: $(@($w | Where-Object errors -gt 0)[0].lastError))"
  Assert ([int]$final.shared -eq $writers * $count) "lost updates: the shared counter is $($final.shared) after $($writers * $count) increments"
  Assert ($lostOwn.Count -eq 0) "writers whose last update was overwritten: $($lostOwn -join ', ')"
  Assert ($reader.torn -eq 0) "the reader saw $($reader.torn) torn (incomplete) files out of $($reader.complete + $reader.torn) (e.g. $($reader.tornSample))"
  Assert (@(Get-RunLeftovers $dir).Count -eq 0) "leftover files: $(@(Get-RunLeftovers $dir) -join ', ')"
  "$writers processes x $count updates: shared counter = $($final.shared), revision = $($final.revision), 0 lost; reader: $($reader.complete) complete reads, 0 torn, $($reader.unopenable) momentarily unopenable"
}
Test-Case 'a-writer-killed-mid-update-leaves-run-json-usable' {
  Assert (Test-HasCommand 'Enter-AgentOpsRunLock') 'there is no run-metadata lock protocol in agentops-lib.ps1'
  $dir = New-MetaDir 'crash'
  $marker = Join-Path $dir 'ready.txt'
  $holder = Start-Hidden (Start-Worker 'crash-holder' $dir @('-Marker', $marker))
  try {
    Assert (Wait-Until { Test-Path -LiteralPath $marker } 15000) 'setup: the lock holder did not start'
    Assert (@(Get-ChildItem -LiteralPath $dir -Filter 'run.json.tmp-*').Count -eq 1) 'setup: no half-written temp file'
    $blocked = Invoke-Capped $PwshExe (Start-Worker 'writer' $dir @('-Id', 'early', '-Count', '1')) 4000
    Assert $blocked.timedOut 'a second writer got in while the first still held the lock'
    $holder.Kill(); [void]$holder.WaitForExit(5000)
    $w = Get-ResultLine (Invoke-Capped $PwshExe (Start-Worker 'writer' $dir @('-Id', 'after', '-Count', '1')) 30000).stdout
    Assert ($null -ne $w -and $w.ok -eq 1) "the next writer failed: $($w.lastError)"
    $final = [System.IO.File]::ReadAllText((Join-Path $dir 'run.json')) | ConvertFrom-Json
    Assert ($final.status -eq 'running' -and [int]$final.shared -eq 1 -and [int]$final.revision -eq 2) "run.json after recovery: status=$($final.status) shared=$($final.shared) revision=$($final.revision)"
    Assert (@(Get-RunLeftovers $dir).Count -eq 0) "leftover files: $(@(Get-RunLeftovers $dir) -join ', ')"
    "while the holder lived a second writer waited (4 s, then given up by the test); after the holder was killed the lock was free, the half-written temp file was removed and the next update applied (revision 2)"
  } finally { try { if (-not $holder.HasExited) { $holder.Kill() } } catch { } }
}
Test-Case 'a-reader-that-blocks-replacement-delays-an-update-but-does-not-break-it' {
  Assert (Test-HasCommand 'Update-AgentOpsRunMeta') 'there is no run-metadata update protocol in agentops-lib.ps1'
  $dir = New-MetaDir 'blocked'
  $marker = Join-Path $dir 'ready.txt'
  $blocker = Start-Hidden (Start-Worker 'blocker' $dir @('-Ms', '1500', '-Marker', $marker))
  try {
    Assert (Wait-Until { Test-Path -LiteralPath $marker } 15000) 'setup: the blocking reader did not start'
    $w = Get-ResultLine (Invoke-Capped $PwshExe (Start-Worker 'writer' $dir @('-Id', 'x', '-Count', '1')) 30000).stdout
    Assert ($null -ne $w -and $w.ok -eq 1 -and $w.errors -eq 0) "the update failed: $($w.lastError)"
    Assert ($w.elapsedMs -ge 300) "the update took only $($w.elapsedMs) ms; it cannot have waited for the reader"
    "update applied after waiting $($w.elapsedMs) ms for a reader that held run.json open without delete sharing"
  } finally { try { if (-not $blocker.HasExited) { $blocker.Kill() } } catch { } }
}
Test-Case 'an-update-that-cannot-replace-run-json-fails-cleanly' {
  Assert (Test-HasCommand 'Update-AgentOpsRunMeta') 'there is no run-metadata update protocol in agentops-lib.ps1'
  $dir = New-MetaDir 'refused'
  $path = Join-Path $dir 'run.json'
  $before = Get-FileSha $path
  $fs = [System.IO.FileStream]::new($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  $message = ''
  try { [void](Update-AgentOpsRunMeta -RunDir $dir -Actor 'test' -Set @{ shared = 5 } -TimeoutMs 700) } catch { $message = $_.Exception.Message } finally { $fs.Dispose() }
  Assert ($message -match 'run\.json') "expected a clear error naming run.json, got: <$message>"
  Assert ((Get-FileSha $path) -eq $before) 'run.json changed although the update failed'
  Assert (@(Get-RunLeftovers $dir).Count -eq 0) "leftover files: $(@(Get-RunLeftovers $dir) -join ', ')"
  $r = Update-AgentOpsRunMeta -RunDir $dir -Actor 'test' -Set @{ shared = 6 }
  Assert ($r.applied -and [long]$r.meta['shared'] -eq 6 -and [long]$r.meta['revision'] -eq 2) 'the next update did not apply (lock not released?)'
  "blocked update threw: $(Short $message 150); run.json untouched, no temp file, lock released, next update applied"
}
Test-Case 'unit-terminal-status-is-final-and-status-never-goes-back' {
  Assert (Test-HasCommand 'Update-AgentOpsRunMeta') 'there is no run-metadata update protocol in agentops-lib.ps1'
  $dir = New-MetaDir 'states'
  $r = Update-AgentOpsRunMeta -RunDir $dir -Actor 'controller:launch' -Set @{ status = 'starting'; runnerPid = 1 }
  Assert (-not $r.applied -and $r.reason -match 'running') "running -> starting was applied (reason: $($r.reason))"
  $r = Update-AgentOpsRunMeta -RunDir $dir -Actor 'runner' -RequireStatus @('created', 'starting') -Set @{ status = 'running' }
  Assert (-not $r.applied) 'a second transition into running was applied although the run is already running'
  $r = Update-AgentOpsRunMeta -RunDir $dir -Actor 'runner' -Set @{ status = 'completed'; exitCode = 0 }
  Assert ($r.applied -and $r.meta['status'] -ceq 'completed' -and [long]$r.meta['revision'] -eq 2 -and $r.meta['updatedBy'] -ceq 'runner') "completed not applied: $($r.reason)"
  $sha = Get-FileSha (Join-Path $dir 'run.json')
  foreach ($patch in @{ status = 'stopped' }, @{ status = 'running' }, @{ exitCode = 9 }) {
    $r = Update-AgentOpsRunMeta -RunDir $dir -Actor 'controller:stop' -Set $patch
    Assert (-not $r.applied -and $r.reason -match 'completed') "a patch was applied to a completed run: $(ConvertTo-Json -InputObject $patch -Compress)"
  }
  Assert ((Get-FileSha (Join-Path $dir 'run.json')) -eq $sha) 'run.json changed after the run was completed'
  'running->starting refused; second entry into running refused; completed applied (revision 2, updatedBy runner); every later patch refused, file byte-identical'
}
Test-Case 'a-second-runner-for-the-same-run-does-not-start-a-second-agent' {
  $run = Start-Run 't-slow'
  try {
    $m = Wait-Meta $run.runDir { param($x) $x.status -eq 'running' -and $x.processId } 20
    Assert ($m.status -eq 'running') "setup: status=$($m.status)"
    Start-Sleep -Milliseconds 800
    $logBefore = (Get-Item -LiteralPath (Join-Path $run.runDir 'stdout.log')).Length
    $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @((Join-Path $Sandbox 'agent-runner.ps1'), '-RunDir', $run.runDir)) 12000
    $after = Read-Meta $run.runDir
    Assert (-not $r.timedOut -and $r.exitCode -ne 0) "the second runner did not refuse (timedOut=$($r.timedOut) exit=$($r.exitCode)); it started another agent"
    Assert ($after.processId -eq $m.processId -and $after.runnerPid -eq $m.runnerPid -and $after.status -eq 'running') "run.json was taken over: processId $($m.processId) -> $($after.processId), status $($after.status)"
    Assert ((Get-Item -LiteralPath (Join-Path $run.runDir 'stdout.log')).Length -ge $logBefore -and $logBefore -gt 0) 'stdout.log was truncated by the second runner'
    "second runner exited with code $($r.exitCode) without touching the run (processId and log unchanged)"
  } finally { [void](Invoke-Ctl $Sandbox @('stop', '-RunId', $run.runId)); Stop-RunProcesses $run.runDir }
}
Test-Case 'rapid-launches-all-finish-with-complete-metadata' {
  $runs = @(1..8 | ForEach-Object { Start-Run 't-arg' })
  $bad = @()
  foreach ($run in $runs) {
    $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 60
    $why = @()
    if ($m.status -ne 'completed' -or $m.exitCode -ne 0) { $why += "status=$($m.status) exit=$($m.exitCode)" }
    foreach ($field in 'runnerPid', 'processId', 'startedAt', 'completedAt', 'runnerStartTicks', 'processStartTicks') { if (-not $m.$field) { $why += "no $field" } }
    if ([int]$m.revision -lt 3) { $why += "revision=$($m.revision)" }
    if (@(Get-RunLeftovers $run.runDir).Count) { $why += "leftovers: $(@(Get-RunLeftovers $run.runDir) -join ',')" }
    if ($why.Count) { $bad += "$($run.runId): $($why -join ', ')" }
  }
  Assert ($bad.Count -eq 0) "$($bad.Count) of $($runs.Count) runs incomplete: $(Short ($bad -join ' | ') 500)"
  "$($runs.Count) back-to-back launches: all completed with runner and agent identity recorded, revision >= 3, no lock or temp file left"
}

# ============================================================================================== relocation
Test-Case 'policy-names-the-test-agent-relative-to-the-toolkit-folder' {
  $p = $RealPolicyRaw | ConvertFrom-Json
  $argv = @($p.agents.'agentops-test'.prefixArgs) + @($p.agents.'agentops-test'.fixedArgs)
  $scriptArg = @($argv | Where-Object { $_ -match 'test-agent\.ps1$' })
  Assert ($scriptArg.Count -eq 1) "expected exactly one test-agent.ps1 argument, found $($scriptArg.Count)"
  Assert ($scriptArg[0] -ceq '{{AGENTOPS_ROOT}}\test-agent.ps1') "the test agent script is given as <$($scriptArg[0])>, not relative to the toolkit folder"
  Assert (-not ($RealPolicyRaw -match '[A-Za-z]:\\\\[^"]*\\\\test-agent\.ps1')) 'policies.json still contains an absolute path to test-agent.ps1'
  "agentops-test runs $($scriptArg[0])"
}
Test-Case 'relocated-toolkit-validates-and-runs-its-own-test-agent' {
  $v = Invoke-Ctl $Relocated @('validate')
  Assert ($v.exitCode -eq 0 -and $v.json.ok -eq $true) "validate in the relocated copy: exit=$($v.exitCode) problems=<$(Short (@($v.json.problems) -join ' | ') 500)>"
  $brief = Join-Path $Relocated 'briefs\local-runner-test.md'
  $run = Start-Run 'agentops-test' $brief $Relocated
  $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 40
  Assert ($m.status -eq 'completed' -and $m.exitCode -eq 0) "status=$($m.status) exitCode=$($m.exitCode) error=$($m.error)"
  Assert ($run.runDir.StartsWith($Relocated)) "the run directory is not inside the relocated copy: $($run.runDir)"
  $argv = [System.IO.File]::ReadAllText((Join-Path $run.runDir 'args.json')) | ConvertFrom-Json
  $want = Join-Path $Relocated 'test-agent.ps1'
  Assert (@($argv) -contains $want) "the launch did not use the relocated copy's test-agent.ps1; argv script = <$(@($argv | Where-Object { $_ -match 'test-agent' }) -join ', ')>"
  $out = [System.IO.File]::ReadAllText((Join-Path $run.runDir 'stdout.log'), $Utf8)
  Assert ($out.Contains("prompt sha256: $($m.promptSha256)")) "stdout.log does not carry the brief's sha256 from the relocated test agent: <$(Short $out)>"
  "validate ok at $Relocated; launch ran $want and it reported the brief's sha256"
}
Test-Case 'root-token-resolves-to-the-toolkit-folder' {
  $p = New-BasePolicy
  $p.agents['t-root'] = New-Wrapper '{{AGENTOPS_ROOT}}\helpers\fixture-agent.ps1' @('{{PROMPT}}')
  Set-SandboxPolicy $p
  try {
    $d = Invoke-Ctl $Sandbox @('dry-run', 't-root', $ProjectDir, $Brief)
    Assert ($d.exitCode -eq 0 -and $d.json) "dry-run failed: <$(Short ($d.stderr + ' ' + $d.stdout))>"
    Assert (@($d.json.args)[4] -ceq $FixtureScript) "argv[4] is <$(@($d.json.args)[4])>, expected $FixtureScript"
    $run = Start-Run 't-root'
    $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 40
    $facts = Get-FactsFromText ([System.IO.File]::ReadAllText((Join-Path $run.runDir 'stdout.log'), $Utf8))
    Assert ($m.status -eq 'completed' -and $null -ne $facts -and @($facts.args)[0].sha256 -eq $BriefSha) "status=$($m.status); prompt sha match=$(@($facts.args)[0].sha256 -eq $BriefSha)"
    "{{AGENTOPS_ROOT}}\helpers\fixture-agent.ps1 -> $FixtureScript; launch completed, prompt intact"
  } finally { Set-SandboxPolicy (New-BasePolicy) }
}
Test-Case 'wrapper-script-given-in-fixedargs-is-accepted-and-validated' {
  $p = New-BasePolicy
  $p.agents['t-split'] = [ordered]@{ displayName = 'fixture (-File in fixedArgs)'; testOnly = $true; executable = 'pwsh'; prefixArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass'); fixedArgs = @('-File', $FixtureScript, '{{PROMPT}}'); promptTransport = 'single-argument'; model = $null; effort = $null; permissionProfile = 'local-test-only' }
  Set-SandboxPolicy $p
  try {
    $v = Invoke-Ctl $Sandbox @('validate')
    Assert ($v.exitCode -eq 0 -and $v.json.ok -eq $true) "validate rejected the split wrapper form: <$(Short (@($v.json.problems) -join ' | ') 400)>"
    $run = Start-Run 't-split'
    $m = Wait-Meta $run.runDir { param($x) Test-Terminal $x } 40
    $facts = Get-FactsFromText ([System.IO.File]::ReadAllText((Join-Path $run.runDir 'stdout.log'), $Utf8))
    Assert ($m.status -eq 'completed' -and $m.wrapper -eq 'powershell-file' -and $null -ne $facts -and $facts.argc -eq 1 -and @($facts.args)[0].sha256 -eq $BriefSha) "status=$($m.status) wrapper=$($m.wrapper) argc=$($facts.argc)"
    'prefixArgs [-NoProfile -ExecutionPolicy Bypass] + fixedArgs [-File <script> {{PROMPT}}]: valid, launched, prompt intact'
  } finally { Set-SandboxPolicy (New-BasePolicy) }
}
$splitPrefix = @('-NoProfile', '-ExecutionPolicy', 'Bypass')
$relocationNegatives = [ordered]@{
  'wrapper-script-in-fixedargs-missing' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = $splitPrefix; $p.agents['t-arg'].fixedArgs = @('-File', (Join-Path $Sandbox 'helpers\missing.ps1'), '{{PROMPT}}') }; expect = 'wrapper script not found' }
  'wrapper-script-in-fixedargs-not-absolute' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = $splitPrefix; $p.agents['t-arg'].fixedArgs = @('-File', 'helpers\fixture-agent.ps1', '{{PROMPT}}') }; expect = 'wrapper script path is not an absolute path' }
  'wrapper-script-in-fixedargs-not-ps1' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = $splitPrefix; $p.agents['t-arg'].fixedArgs = @('-File', (Join-Path $Sandbox 'policies.json'), '{{PROMPT}}') }; expect = 'wrapper script must be a \.ps1' }
  'wrapper-command-in-fixedargs' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @('-NoProfile'); $p.agents['t-arg'].fixedArgs = @('-Command', '{{PROMPT}}') }; expect = 'wrapper must use' }
  'wrapper-prompt-in-the-script-position' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = $WrapperHostArgs; $p.agents['t-arg'].fixedArgs = @('{{PROMPT}}') }; expect = 'wrapper script path must not contain a prompt placeholder' }
  'root-token-leaves-the-toolkit-folder' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @($WrapperHostArgs) + @('{{AGENTOPS_ROOT}}\..\outside.ps1') }; expect = '\{\{AGENTOPS_ROOT\}\}.*\.\.' }
  'root-token-not-at-the-start' = @{ mutate = { param($p) $p.agents['t-arg'].fixedArgs = @('--config={{AGENTOPS_ROOT}}\x.json', '{{PROMPT}}') }; expect = '\{\{AGENTOPS_ROOT\}\} must be the start' }
  'root-token-script-missing' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @($WrapperHostArgs) + @('{{AGENTOPS_ROOT}}\helpers\nope.ps1') }; expect = 'wrapper script not found' }
  'unknown-placeholder-in-prefixargs' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @($WrapperHostArgs) + @('{{HOME}}\x.ps1') }; expect = 'unknown placeholder \{\{HOME\}\}' }
}
function Test-ValidateRejects([string]$Expect) {
  $r = Invoke-Ctl $Sandbox @('validate')
  Assert ($r.exitCode -eq 1) "validate exit code was $($r.exitCode), expected 1; stdout=<$(Short $r.stdout 300)> stderr=<$(Short $r.stderr 200)>"
  Assert ($null -ne $r.json -and $r.json.ok -eq $false) "validate did not print a JSON result with ok=false; stdout=<$(Short $r.stdout 300)>"
  $problems = (@($r.json.problems) -join "`n")
  Assert ($problems -match $Expect) "no problem matches /$Expect/; problems=<$(Short $problems 400)>"
  return (Short (@($r.json.problems | Where-Object { $_ -match $Expect }) | Select-Object -First 1) 200)
}
foreach ($name in $relocationNegatives.Keys) {
  $case = $relocationNegatives[$name]
  Test-Case "validate-rejects-$name" {
    $p = New-BasePolicy; & $case.mutate $p; Set-SandboxPolicy $p
    try { Test-ValidateRejects $case.expect } finally { Set-SandboxPolicy (New-BasePolicy) }
  }
}
Test-Case 'check-live-syntax-checks-its-own-folder' {
  $script = Join-Path $Relocated 'check-live-syntax.ps1'
  if (-not (Test-Path -LiteralPath $script -PathType Leaf)) { Skip 'standalone live dashboard (check-live-syntax.ps1) is not shipped in the embedded Jarvis toolkit' }
  $text = [System.IO.File]::ReadAllText($script)
  # Not run while it still changes directory to a fixed path: that would compile and write inside another checkout.
  Assert ($text -notmatch "(?im)^\s*Set-Location\s+'[A-Za-z]:\\") 'check-live-syntax.ps1 changes directory to a hard-coded absolute path, so a relocated copy checks (and writes into) the original folder'
  if (-not (Get-Command python -ErrorAction SilentlyContinue) -or -not (Get-Command node -ErrorAction SilentlyContinue)) { Skip 'python or node is not on PATH' }
  $ok = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($script)) 60000 $ProjectDir
  Assert ($ok.exitCode -eq 0 -and $ok.stdout.Contains('LIVE_DASHBOARD_SYNTAX_OK')) "intact relocated copy: exit=$($ok.exitCode) <$(Short ($ok.stdout + ' ' + $ok.stderr))>"
  $html = Join-Path $Relocated 'live.html'
  $original = [System.IO.File]::ReadAllText($html, $Utf8)
  [System.IO.File]::WriteAllText($html, $original.Replace('<script>', "<script>`nfunction ( {"), $Utf8)
  try {
    $bad = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($script)) 60000 $ProjectDir
    Assert ($bad.exitCode -ne 0 -and -not $bad.stdout.Contains('LIVE_DASHBOARD_SYNTAX_OK')) 'a syntax error planted in the relocated live.html was not noticed: the script is checking some other folder'
  } finally { [System.IO.File]::WriteAllText($html, $original, $Utf8) }
  Assert (-not (Test-Path -LiteralPath (Join-Path $Relocated 'live-check.js'))) 'live-check.js was left behind'
  Assert (-not (Test-Path -LiteralPath (Join-Path $ProjectDir 'live-check.js'))) 'live-check.js was written into the caller''s directory'
  "run from another working directory: intact copy -> OK; syntax error planted in the copy's live.html -> exit $($bad.exitCode); no temp file left"
}
Test-Case 'help-examples-name-this-toolkit-folder' {
  $r = Invoke-Ctl $Sandbox @('help')
  $mine = Join-Path $Sandbox 'agentctl.ps1'
  Assert ($r.exitCode -eq 0 -and $r.stdout.Contains($mine)) "help does not show this copy's own path ($mine)"
  $foreign = @([regex]::Matches($r.stdout, '[A-Za-z]:\\[^\r\n"]*?agentctl\.ps1') | ForEach-Object Value | Where-Object { $_ -cne $mine } | Select-Object -Unique)
  Assert ($foreign.Count -eq 0) "help shows another folder's agentctl.ps1: $($foreign -join ', ')"
  "every agentctl.ps1 path in the help text is $mine"
}

# ============================================================================================== strict validation
$baseJson = ConvertTo-PolicyJson (New-BasePolicy)
$rawNegatives = [ordered]@{
  'schema-version-as-string' = @{ text = $baseJson.Replace('"schemaVersion": 1,', '"schemaVersion": "1",'); expect = 'schemaVersion must be the integer 1' }
  'schema-version-as-decimal' = @{ text = $baseJson.Replace('"schemaVersion": 1,', '"schemaVersion": 1.0,'); expect = 'schemaVersion must be the integer 1' }
  'schema-version-as-boolean' = @{ text = $baseJson.Replace('"schemaVersion": 1,', '"schemaVersion": true,'); expect = 'schemaVersion must be the integer 1' }
  'schema-version-missing' = @{ text = $baseJson.Replace('"schemaVersion": 1,', ''); expect = 'missing schemaVersion' }
  'approval-as-string' = @{ mutate = { param($p) $p.approval = 'approved by me' }; expect = 'approval must be an object' }
  'approval-without-approvedby' = @{ mutate = { param($p) $p.approval.Remove('approvedBy') }; expect = 'approval\.approvedBy' }
  'approval-approvedat-not-a-timestamp' = @{ mutate = { param($p) $p.approval.approvedAt = 'yesterday' }; expect = 'approval\.approvedAt' }
  'approval-approvedat-without-offset' = @{ mutate = { param($p) $p.approval.approvedAt = '2026-12-01T00:00:00' }; expect = 'approval\.approvedAt' }
  'approval-approvedat-in-the-future' = @{ mutate = { param($p) $p.approval.approvedAt = '2099-01-01T00:00:00+00:00' }; expect = 'approval\.approvedAt.*future' }
  'approval-scope-too-short' = @{ mutate = { param($p) $p.approval.scope = 'ok' }; expect = 'approval\.scope' }
  'approval-unknown-key' = @{ mutate = { param($p) $p.approval['aprovedBy'] = 'x' }; expect = "approval has unknown key 'aprovedBy'" }
  'permission-profile-not-in-the-list' = @{ mutate = { param($p) $p.agents['t-arg'].permissionProfile = 'root' }; expect = "permissionProfile 'root'" }
  'test-only-agent-with-a-full-control-profile' = @{ mutate = { param($p) $p.agents['t-arg'].permissionProfile = 'operator-approved-full-control' }; expect = 'testOnly.*local-test-only' }
  'local-test-profile-on-a-real-agent' = @{ mutate = { param($p) $p.agents['t-arg'].testOnly = $false }; expect = 'local-test-only.*testOnly' }
}
foreach ($name in $rawNegatives.Keys) {
  $case = $rawNegatives[$name]
  Test-Case "validate-rejects-$name" {
    if ($case.text) { Set-SandboxPolicyBytes $Utf8.GetBytes($case.text) } else { $p = New-BasePolicy; & $case.mutate $p; Set-SandboxPolicy $p }
    try { Test-ValidateRejects $case.expect } finally { Set-SandboxPolicy (New-BasePolicy) }
  }
}
$validBytes = $Utf8.GetBytes($baseJson)
$badUtf8 = $Utf8.GetBytes($baseJson.Replace('agentops-adoption-suite', 'agentops-adoption-suite X'))
$badUtf8[[Array]::IndexOf($badUtf8, [byte][char]'X', [System.Text.Encoding]::ASCII.GetBytes('"approvedBy"').Length)] = 0xC3
$byteNegatives = [ordered]@{
  'policies-with-invalid-utf8-bytes' = @{ bytes = $badUtf8; expect = 'policies\.json.*not valid UTF-8' }
  'policies-with-a-utf8-byte-order-mark' = @{ bytes = ([byte[]](0xEF, 0xBB, 0xBF) + $validBytes); expect = 'policies\.json.*byte-order mark' }
  'policies-in-utf16' = @{ bytes = ([System.Text.UnicodeEncoding]::new($false, $true).GetPreamble() + [System.Text.UnicodeEncoding]::new($false, $true).GetBytes($baseJson)); expect = 'policies\.json.*byte-order mark' }
}
foreach ($name in $byteNegatives.Keys) {
  $case = $byteNegatives[$name]
  Test-Case "validate-rejects-$name" {
    Set-SandboxPolicyBytes $case.bytes
    try { Test-ValidateRejects $case.expect } finally { Set-SandboxPolicy (New-BasePolicy) }
  }
}
Test-Case 'launch-refuses-a-policy-file-with-invalid-utf8' {
  Set-SandboxPolicyBytes $badUtf8
  try {
    $before = @(Get-ChildItem -LiteralPath $SandboxRuns -Directory -ErrorAction SilentlyContinue).Count
    $r = Invoke-Ctl $Sandbox @('launch', 't-arg', $ProjectDir, $Brief)
    $created = @(Get-ChildItem -LiteralPath $SandboxRuns -Directory -ErrorAction SilentlyContinue).Count - $before
    if ($created -gt 0) { Start-Sleep -Seconds 3 }
    Assert ($r.exitCode -ne 0 -and $created -eq 0) "launch was not refused (exit=$($r.exitCode), run directories created=$created)"
    Assert (($r.stderr + $r.stdout) -match 'UTF-8') "refusal does not mention UTF-8: <$(Short $r.stderr)>"
    "refused, exit=$($r.exitCode): $(Short $r.stderr 150)"
  } finally { Set-SandboxPolicy (New-BasePolicy) }
}
# ---- limits shared with the file's other reader
# policies.json is also read by the Jarvis importer (agentpolicy.mjs: validatePolicyInput, parseAgentOpsRegistry). It
# turns an agent away when a field is too long, has too many items or contains characters it does not allow. validate
# applies the same limits, so a policy that passes here is not rejected there for the size or shape of a field. The
# numbers below are the importer's; the importer-* cases further down check them against the importer itself.
function New-Text([string]$Unit, [int]$Length) { return ($Unit * $Length).Substring(0, $Length) }
$Del = [string][char]0x7F
$Soh = [string][char]0x01
$limitNegatives = [ordered]@{
  'notes-longer-than-400-characters' = @{ mutate = { param($p) $p.agents['t-arg']['notes'] = (New-Text 'n' 401) }; expect = 't-arg notes has 401 characters; at most 400' }
  'notes-with-a-control-character' = @{ mutate = { param($p) $p.agents['t-arg']['notes'] = "a note$Soh" }; expect = 't-arg notes contains a control character' }
  'display-name-longer-than-100-characters' = @{ mutate = { param($p) $p.agents['t-arg']['displayName'] = (New-Text 'd' 101) }; expect = 't-arg displayName has 101 characters; at most 100' }
  'display-name-on-two-lines' = @{ mutate = { param($p) $p.agents['t-arg']['displayName'] = "fixture`nsecond line" }; expect = 't-arg displayName must be a single line' }
  'model-longer-than-120-characters' = @{ mutate = { param($p) $m = New-Text 'm' 121; $p.agents['t-arg']['model'] = $m; $p.agents['t-arg']['fixedArgs'] = @('--model', $m, '{{PROMPT}}') }; expect = 't-arg model has 121 characters; at most 120' }
  'model-as-an-empty-string' = @{ mutate = { param($p) $p.agents['t-arg']['model'] = '' }; expect = 't-arg model must be null or a non-empty' }
  'effort-that-is-not-one-plain-word' = @{ mutate = { param($p) $p.agents['t-arg']['effort'] = 'very high' }; expect = "t-arg effort 'very high'" }
  'effort-longer-than-32-characters' = @{ mutate = { param($p) $p.agents['t-arg']['effort'] = (New-Text 'e' 33) }; expect = 't-arg effort ' }
  'scope-note-shorter-than-10-characters' = @{ mutate = { param($p) $p.agents['t-arg']['scopeNote'] = 'too short' }; expect = 't-arg scopeNote has 9 characters; between 10 and 400' }
  'scope-note-longer-than-400-characters' = @{ mutate = { param($p) $p.agents['t-arg']['scopeNote'] = (New-Text 's' 401) }; expect = 't-arg scopeNote has 401 characters; between 10 and 400' }
  'approval-scope-longer-than-400-characters' = @{ mutate = { param($p) $p.approval['scope'] = (New-Text 'a' 401) }; expect = 'approval\.scope has 401 characters; at most 400' }
  'more-than-40-fixed-arguments' = @{ mutate = { param($p) $p.agents['t-arg']['fixedArgs'] = @(1..40 | ForEach-Object { '-x' }) + @('{{PROMPT}}') }; expect = 't-arg fixedArgs has 41 items; at most 40' }
  'more-than-20-prefix-arguments' = @{ mutate = { param($p) $p.agents['t-arg']['prefixArgs'] = @($WrapperHostArgs) + @($FixtureScript) + @(1..16 | ForEach-Object { '-x' }) }; expect = 't-arg prefixArgs has 21 items; at most 20' }
  'an-argument-longer-than-500-characters' = @{ mutate = { param($p) $p.agents['t-arg']['fixedArgs'] = @(('--long=' + (New-Text 'x' 494)), '{{PROMPT}}') }; expect = 't-arg fixedArgs\[0\] has 501 characters; at most 500' }
  'an-argument-with-a-delete-character' = @{ mutate = { param($p) $p.agents['t-arg']['fixedArgs'] = @("--flag$Del", '{{PROMPT}}') }; expect = 't-arg fixedArgs\[0\] contains a control character' }
  'an-executable-path-longer-than-500-characters' = @{ mutate = { param($p) $p.agents['t-arg']['executable'] = ('C:\' + (New-Text 'a' 494) + '.exe'); $p.agents['t-arg'].Remove('prefixArgs') }; expect = 't-arg executable has 501 characters; at most 500' }
}
foreach ($name in $limitNegatives.Keys) {
  $case = $limitNegatives[$name]
  Test-Case "validate-rejects-$name" {
    $p = New-BasePolicy; & $case.mutate $p; Set-SandboxPolicy $p
    try { Test-ValidateRejects $case.expect } finally { Set-SandboxPolicy (New-BasePolicy) }
  }
}
Test-Case 'validate-accepts-values-exactly-at-the-shared-limits' {
  # The limits must not bite one step early: every field at its largest allowed size, in one policy.
  $p = New-BasePolicy
  $a = $p.agents['t-arg']
  $m = New-Text 'm' 120
  $f = New-Text 'f' 120
  $a['displayName'] = New-Text 'd' 100
  $a['notes'] = ("first line`n`tsecond line " + (New-Text 'n' 400)).Substring(0, 400)
  $a['scopeNote'] = New-Text 's' 400
  $a['effort'] = New-Text 'e' 32
  $a['model'] = $m
  $a['fallbackModel'] = $f
  $a['prefixArgs'] = @($WrapperHostArgs) + @($FixtureScript) + @(1..15 | ForEach-Object { '-x' })
  $a['fixedArgs'] = @('--model', $m, '--fallback-model', $f, ('--long=' + (New-Text 'x' 493))) + @(1..34 | ForEach-Object { '-x' }) + @('{{PROMPT}}')
  $p.approval['scope'] = New-Text 'a' 400
  Assert (@($a['prefixArgs']).Count -eq 20 -and @($a['fixedArgs']).Count -eq 40 -and $a['fixedArgs'][4].Length -eq 500 -and $a['notes'].Length -eq 400) 'the fixture is not at the limits'
  Set-SandboxPolicy $p
  try {
    $r = Invoke-Ctl $Sandbox @('validate')
    Assert ($r.exitCode -eq 0 -and $r.json.ok -eq $true) "rejected at the limit: <$(Short (@($r.json.problems) -join ' | ') 500)>"
  } finally { Set-SandboxPolicy (New-BasePolicy) }
  'accepted: displayName 100, notes 400 (with a tab and a line break), scopeNote 400, approval.scope 400, effort 32, model and fallbackModel 120, 20 prefixArgs, 40 fixedArgs, one argument of 500 characters'
}
$registryPath = Join-Path $Sandbox 'tool-registry.json'
$registryText = $Utf8.GetString($RegistryRaw)
foreach ($pair in @(@('registry-schema-version-as-string', { $Utf8.GetBytes($registryText.Replace('"schemaVersion": 2,', '"schemaVersion": "2",')) }, 'tool-registry\.json schemaVersion must be the integer 2'),
    @('registry-with-invalid-utf8-bytes', { $b = [byte[]]$RegistryRaw.Clone(); $b[[Array]::IndexOf($b, [byte][char]'M', 40)] = 0xFF; , $b }, 'tool-registry\.json.*not valid UTF-8'))) {
  Test-Case "validate-rejects-$($pair[0])" {
    [System.IO.File]::WriteAllBytes($registryPath, [byte[]](& $pair[1]))
    try { Test-ValidateRejects $pair[2] } finally { [System.IO.File]::WriteAllBytes($registryPath, $RegistryRaw) }
  }
}
Test-Case 'validate-reports-the-host-it-checked' {
  $r = Invoke-Ctl $Sandbox @('validate')
  Assert ($r.exitCode -eq 0 -and $r.json.ok -eq $true) "validate failed: <$(Short (@($r.json.problems) -join ' | ') 300)>"
  Assert ($r.json.host -and $r.json.host.platform -eq 'Win32NT' -and $r.json.host.hostPath -eq $PwshExe -and $r.json.host.psVersion -eq $PSVersionTable.PSVersion.ToString()) "host block missing or wrong: <$(Short (ConvertTo-Json -InputObject $r.json.host -Compress))>"
  Assert ($r.json.host.processOwnership -eq 'job-object') "host.processOwnership=<$($r.json.host.processOwnership)>"
  "host: $($r.json.host.platform) $($r.json.host.osVersion), PowerShell $($r.json.host.psVersion), $($r.json.host.hostPath); process ownership: $($r.json.host.processOwnership)"
}
Test-Case 'unit-host-checks-reject-unsupported-hosts' {
  Assert (Test-HasCommand 'Test-AgentOpsHostFacts') 'there is no host check in agentops-lib.ps1'
  $good = Get-AgentOpsHostFacts $PwshExe
  Assert (@(Test-AgentOpsHostFacts $good).Count -eq 0) "this host was rejected: $(@(Test-AgentOpsHostFacts $good) -join '; ')"
  $cases = [ordered]@{
    'platform' = @('Unix', 'Windows'); 'psVersion' = @('5.1.26100.1', 'PowerShell 7'); 'osVersion' = @('6.1.7601.0', 'Windows 10')
    'hostPath' = @('C:\Program Files\dotnet\dotnet.exe', 'pwsh\.exe'); 'psEdition' = @('Desktop', 'PowerShell 7')
  }
  foreach ($key in $cases.Keys) {
    $facts = [ordered]@{}; foreach ($k in $good.Keys) { $facts[$k] = $good[$k] }
    $facts[$key] = $cases[$key][0]
    $problems = @(Test-AgentOpsHostFacts $facts)
    Assert ($problems.Count -ge 1 -and ($problems -join ' ') -match $cases[$key][1]) "$key=$($cases[$key][0]) was not rejected with a message about $($cases[$key][1]): <$($problems -join '; ')>"
  }
  "this host passes; rejected: platform Unix, PowerShell 5.1 / Desktop edition, Windows 6.1, host executable dotnet.exe"
}

# ============================================================================================== measured facts
Fact-Case 'fact-windows-refuses-to-replace-a-file-a-reader-has-open' {
  $dir = Join-Path $SandboxParent 'meta\replace'; New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $target = Join-Path $dir 'run.json'
  $out = @()
  foreach ($share in 'ReadWrite, Delete', 'ReadWrite', 'Read') {
    [System.IO.File]::WriteAllText($target, '{"v":"old"}'); $tmp = "$target.tmp"; [System.IO.File]::WriteAllText($tmp, '{"v":"new"}')
    $reader = [System.IO.FileStream]::new($target, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]$share)
    $result = 'replaced'
    try { [System.IO.File]::Move($tmp, $target, $true) } catch { $result = 'refused (' + $_.Exception.GetBaseException().GetType().Name + ')' } finally { $reader.Dispose() }
    [System.IO.File]::Move($tmp, $target, $true)
    $out += "reader opened with FileShare [$share] -> $result; after the reader closed -> replaced"
  }
  $out -join '; '
}

# ============================================================================================== the real toolkit
Test-Case 'real-validate' {
  $r = Invoke-Ctl $ToolkitRoot @('validate')
  Assert ($r.exitCode -eq 0 -and $r.json -and $r.json.ok -eq $true) "exit=$($r.exitCode) problems=<$(Short (@($r.json.problems) -join ' | ') 600)> stderr=<$(Short $r.stderr)>"
  Assert ($null -ne $r.json.host) 'validate printed no host block'
  "ok=true, problems=0, agentsChecked=$($r.json.agentsChecked), host $($r.json.host.psVersion)"
}
$realPolicies = $RealPolicyRaw | ConvertFrom-Json
$realRegistry = $Utf8.GetString($RegistryRaw) | ConvertFrom-Json
foreach ($agentName in @($realPolicies.agents.PSObject.Properties | Where-Object { -not $_.Value.testOnly } | ForEach-Object Name)) {
  Test-Case "real-cli-version-through-the-runner-$agentName" {
    # The real CLI, started by the real runner (same ownership, pipes and environment as a launch), asked only for
    # its version. No prompt, no model call.
    $spec = $realPolicies.agents.$agentName
    $dir = New-CraftedRun "crafted-version-$agentName" ([ordered]@{ status = 'starting'; agent = $agentName; executable = [string]$spec.executable; stdin = 'inherited' })
    [System.IO.File]::WriteAllText((Join-Path $dir 'args.json'), (ConvertTo-Json -InputObject @(@($spec.prefixArgs | Where-Object { $_ }) + @('--version'))), $Utf8)
    $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @((Join-Path $Sandbox 'agent-runner.ps1'), '-RunDir', $dir)) 90000
    $m = Read-Meta $dir
    $out = ([System.IO.File]::ReadAllText((Join-Path $dir 'stdout.log'), $Utf8)).Trim()
    Assert ($m.status -eq 'completed' -and $m.exitCode -eq 0) "status=$($m.status) exitCode=$($m.exitCode) error=<$($m.error)> runner stderr=<$(Short $r.stderr 200)>"
    Assert ($out -ceq [string]$realRegistry.tools.$agentName.version.output) "stdout.log=<$(Short $out 120)>, registry expects <$($realRegistry.tools.$agentName.version.output)>"
    Assert ($m.ownership.mechanism -eq 'job-object') "ownership=<$(Short (ConvertTo-Json -InputObject $m.ownership -Compress))>; the CLI was not started inside the run's job object"
    Assert (@($m.survivors).Count -eq 0) "survivors after --version: $(Short (ConvertTo-Json -InputObject @($m.survivors) -Compress))"
    "$out printed inside job '$($m.ownership.jobName)'; status=completed, no survivors"
  }
}
Test-Case 'real-policy-starts-the-measured-native-executable-directly' {
  # Where the registry records a measured native executable for a tool, the policy starts exactly that file and puts
  # nothing in front of the agent's own arguments: no interpreter, no launcher script, no version manager. The process
  # a run records is then the agent itself.
  $checked = @()
  foreach ($tool in @($realRegistry.tools.PSObject.Properties)) {
    $native = $tool.Value.nativeExecutable
    if (-not $native -or -not $native.path) { continue }
    $id = $tool.Name
    $spec = $realPolicies.agents.$id
    Assert ($null -ne $spec) "registry tool $id records a native executable but has no policy entry"
    Assert ([string]$spec.executable -ceq [string]$native.path) "${id}: the policy starts <$($spec.executable)>; the measured native executable is <$($native.path)>"
    $lead = @($spec.prefixArgs | Where-Object { $_ })
    Assert ($lead.Count -eq 0) "${id}: the policy puts $($lead.Count) argument(s) in front of the agent's own: <$(Short ($lead -join ' | '))>"
    $head = [byte[]]::new(2)
    $fs = [System.IO.File]::Open([string]$native.path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try { [void]$fs.Read($head, 0, 2) } finally { $fs.Dispose() }
    Assert ($head[0] -eq 0x4D -and $head[1] -eq 0x5A) "${id}: $($native.path) is not a Windows executable image"
    $d = Invoke-Ctl $ToolkitRoot @('dry-run', $id, $ProjectDir, $Brief)
    Assert ($d.exitCode -eq 0 -and $d.json) "${id}: dry-run failed: exit=$($d.exitCode) stderr=<$(Short $d.stderr)>"
    Assert ([string]$d.json.executable -ceq [string]$native.path) "${id}: dry-run would start <$($d.json.executable)>"
    Assert (@($d.json.args).Count -eq @($spec.fixedArgs).Count) "${id}: dry-run argv has $(@($d.json.args).Count) elements, fixedArgs has $(@($spec.fixedArgs).Count)"
    $checked += "$id -> $(Split-Path -Leaf ([string]$native.path)) [$(Short (@($d.json.args) -join ' | ') 120)]"
  }
  if (-not $checked.Count) { Skip 'the registry records no measured native executable' }
  "started directly, nothing in front of its own arguments: $($checked -join '; ')"
}
Test-Case 'real-policy-pins-where-the-agent-work-runs' {
  # A CLI that can hand its work to a shared background daemon is told by the policy itself where to run it: the
  # process tree a run owns must not depend on a user setting or on the CLI's default. Flag and value are one
  # argument (flag=value); as two arguments the value can be read as something else (registry processModel.measured).
  $checked = @()
  foreach ($tool in @($realRegistry.tools.PSObject.Properties)) {
    $pm = $tool.Value.processModel
    if (-not $pm -or -not $pm.flag) { continue }
    $id = $tool.Name
    $flag = [string]$pm.flag
    $spec = $realPolicies.agents.$id
    Assert ($null -ne $spec) "registry tool $id records a process-model choice but has no policy entry"
    $want = $pm.policyPasses
    Assert ($want -is [string] -and $want -cin @($pm.values)) "${id}: the registry does not record which process model the policy passes (processModel.policyPasses=<$want>; possible: $(@($pm.values) -join ', '))"
    Assert ($want -cnotin @($pm.sharedDaemonValues)) "${id}: the policy passes <$want>, which the registry lists as a shared-daemon mode"
    $all = @(@($spec.prefixArgs) + @($spec.fixedArgs) | Where-Object { $_ })
    $bare = @($all | Where-Object { [string]$_ -ceq $flag })
    Assert ($bare.Count -eq 0) "${id}: $flag is passed as an argument of its own; it must be one argument with its value"
    $pins = @($all | Where-Object { ([string]$_).StartsWith("$flag=", [System.StringComparison]::Ordinal) })
    Assert ($pins.Count -eq 1 -and [string]$pins[0] -ceq "$flag=$want") "${id}: expected exactly one argument <$flag=$want> in the policy, found <$($pins -join ' | ')>"
    $d = Invoke-Ctl $ToolkitRoot @('dry-run', $id, $ProjectDir, $Brief)
    Assert ($d.exitCode -eq 0 -and $d.json) "${id}: dry-run failed: exit=$($d.exitCode) stderr=<$(Short $d.stderr)>"
    $inArgv = @(@($d.json.args) | Where-Object { [string]$_ -ceq "$flag=$want" })
    Assert ($inArgv.Count -eq 1) "${id}: the dry-run argv carries <$flag=$want> $($inArgv.Count) time(s)"
    $checked += "$id $flag=$want"
  }
  if (-not $checked.Count) { Skip 'the registry records no CLI with a process-model choice' }
  "one argument in the policy and in the launch argv: $($checked -join ', ')"
}
Test-Case 'registry-rebaseline-records-say-what-was-carried-over' {
  # When a CLI updates itself, its record may be moved to the new version without a paid run. The record must then
  # say which facts were measured again on the new version and which are carried over from the old one, and every
  # carried-over entry must point at something that exists in the record.
  $checked = @()
  foreach ($tool in @($realRegistry.tools.PSObject.Properties)) {
    $rb = $tool.Value.version.rebaseline
    if (-not $rb) { continue }
    $id = $tool.Name
    Assert ([string]$rb.to -ceq [string]$tool.Value.version.measured) "${id}: rebaseline.to=<$($rb.to)> but version.measured=<$($tool.Value.version.measured)>"
    Assert ($rb.from -is [string] -and $rb.from.Length -gt 0 -and [string]$rb.from -cne [string]$rb.to) "${id}: rebaseline.from=<$($rb.from)> does not name an earlier version"
    Assert (@($rb.reMeasured | Where-Object { $_ -is [string] -and $_.Trim() }).Count -ge 1) "${id}: rebaseline.reMeasured lists nothing"
    Assert ($rb.notMeasured -is [string] -and $rb.notMeasured.Trim().Length -gt 0) "${id}: rebaseline.notMeasured is empty"
    $carried = @($rb.carriedOver)
    Assert ($carried.Count -ge 1) "${id}: rebaseline.carriedOver lists nothing"
    foreach ($c in $carried) {
      Assert ([string]$c.measuredOn -ceq [string]$rb.from) "${id}: carried-over '$($c.path)' says measuredOn=<$($c.measuredOn)>, not the version it is carried over from (<$($rb.from)>)"
      Assert ($c.what -is [string] -and $c.what.Trim().Length -gt 0) "${id}: carried-over '$($c.path)' does not say what was measured"
      $node = $tool.Value
      foreach ($part in ([string]$c.path -split '\.')) { $node = if ($null -ne $node -and $node.PSObject.Properties[$part]) { $node.PSObject.Properties[$part].Value } else { $null } }
      Assert ($null -ne $node) "${id}: carried-over path '$($c.path)' does not exist in the record"
    }
    $checked += "$id $($rb.from) -> $($rb.to): $(@($rb.reMeasured).Count) facts measured again, $($carried.Count) carried over"
  }
  if (-not $checked.Count) { Skip 'the registry records no re-baseline' }
  $checked -join '; '
}

# ---- the Jarvis importer itself (only with -JarvisImporter)
$ImporterHelper = Join-Path $HelpersDir 'importer-verdicts.mjs'
function Get-ImporterVerdicts([string]$Dir) {
  # One node process: the importer's parseAgentOpsRegistry on every *.json in $Dir, in memory. Keyed by file name.
  if (-not (Test-Path -LiteralPath $JarvisImporter -PathType Leaf)) { throw "the importer was not found: $JarvisImporter" }
  $node = @(Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1)
  if (-not $node.Count) { Skip 'node is not on PATH' }
  $files = @(Get-ChildItem -LiteralPath $Dir -Filter '*.json' -File | Sort-Object Name | ForEach-Object FullName)
  $r = Invoke-Capped $node[0].Source (@($ImporterHelper, $JarvisImporter) + $files) 120000
  $res = Get-ResultLine $r.stdout
  if ($r.exitCode -ne 0 -or $null -eq $res) { throw "the importer helper failed: exit=$($r.exitCode) <$(Short ($r.stderr + ' ' + $r.stdout) 300)>" }
  return $res
}
Test-Case 'importer-and-validate-agree-at-every-shared-limit' {
  # For each limit: a policy exactly at it and one a single step past it, built from the real policies.json. Both
  # readers must accept the first and reject the second. This is the check that the numbers in agentops-lib.ps1 are
  # the importer's numbers, made against the importer instead of against a reading of its source.
  if (-not $JarvisImporter) { Skip 'pass -JarvisImporter <path to agentpolicy.mjs> to compare with the importer itself' }
  $realPath = Join-Path $ToolkitRoot 'policies.json'
  $base = Read-AgentOpsJson $realPath -Strict
  $target = $null
  foreach ($e in $base['agents'].GetEnumerator()) {
    # The subject's model and effort are varied below, so it must be an agent whose canon family (canon.json) leaves
    # both free: for an agent with a fixed model the controller refuses every other value, whatever its length.
    $family = Get-AgentOpsCanonFamily ([string]$e.Key)
    if ($family -and ($family['model'] -is [string] -or $family['effort'] -is [string])) { continue }
    if ($e.Value['testOnly'] -ne $true -and [string]$e.Value['executable'] -cne 'pwsh' -and $e.Value['model'] -is [string] -and $e.Value['model'].Length -gt 0) { $target = [string]$e.Key; break }
  }
  Assert ($null -ne $target) 'the real policy has no agent with a declared model that the canon leaves free, to use as the subject'
  $setModel = { param($a, $value) $old = [string]$a['model']; $a['fixedArgs'] = @($a['fixedArgs'] | ForEach-Object { if ([string]$_ -ceq $old) { $value } else { $_ } }); $a['model'] = $value }
  $pad = { param($a, $key, $count) $a[$key] = @(@($a[$key]) + @(1..40 | ForEach-Object { '-x' }) | Where-Object { $null -ne $_ } | Select-Object -First $count) }
  $cases = [ordered]@{
    'notes-400' = @{ accept = $true; mutate = { param($p, $a) $a['notes'] = New-Text 'n' 400 } }
    'notes-401' = @{ accept = $false; mutate = { param($p, $a) $a['notes'] = New-Text 'n' 401 } }
    'notes-with-tab-and-line-break' = @{ accept = $true; mutate = { param($p, $a) $a['notes'] = "line one`n`tline two" } }
    'notes-with-control-character' = @{ accept = $false; mutate = { param($p, $a) $a['notes'] = "a note$Soh" } }
    'notes-with-delete-character' = @{ accept = $false; mutate = { param($p, $a) $a['notes'] = "a note$Del" } }
    'displayname-100' = @{ accept = $true; mutate = { param($p, $a) $a['displayName'] = New-Text 'd' 100 } }
    'displayname-101' = @{ accept = $false; mutate = { param($p, $a) $a['displayName'] = New-Text 'd' 101 } }
    'displayname-two-lines' = @{ accept = $false; mutate = { param($p, $a) $a['displayName'] = "one`ntwo" } }
    'displayname-with-tab' = @{ accept = $false; mutate = { param($p, $a) $a['displayName'] = "one`ttwo" } }
    'model-120' = @{ accept = $true; mutate = { param($p, $a) & $setModel $a (New-Text 'm' 120) } }
    'model-121' = @{ accept = $false; mutate = { param($p, $a) & $setModel $a (New-Text 'm' 121) } }
    'model-empty' = @{ accept = $false; mutate = { param($p, $a) $a['model'] = '' } }
    'model-blank' = @{ accept = $false; mutate = { param($p, $a) $a['model'] = '   ' } }
    'fallbackmodel-120' = @{ accept = $true; mutate = { param($p, $a) $f = New-Text 'f' 120; $a['fallbackModel'] = $f; $a['fixedArgs'] = @($a['fixedArgs']) + @('--fallback-model', $f) } }
    'fallbackmodel-121' = @{ accept = $false; mutate = { param($p, $a) $f = New-Text 'f' 121; $a['fallbackModel'] = $f; $a['fixedArgs'] = @($a['fixedArgs']) + @('--fallback-model', $f) } }
    'effort-32' = @{ accept = $true; mutate = { param($p, $a) $a['effort'] = New-Text 'e' 32 } }
    'effort-33' = @{ accept = $false; mutate = { param($p, $a) $a['effort'] = New-Text 'e' 33 } }
    'effort-mixed-case-word' = @{ accept = $true; mutate = { param($p, $a) $a['effort'] = 'High_1-x' } }
    'effort-two-words' = @{ accept = $false; mutate = { param($p, $a) $a['effort'] = 'very high' } }
    'effort-starting-with-a-dash' = @{ accept = $false; mutate = { param($p, $a) $a['effort'] = '-high' } }
    'scopenote-10' = @{ accept = $true; mutate = { param($p, $a) $a['scopeNote'] = New-Text 's' 10 } }
    'scopenote-9' = @{ accept = $false; mutate = { param($p, $a) $a['scopeNote'] = New-Text 's' 9 } }
    'scopenote-400' = @{ accept = $true; mutate = { param($p, $a) $a['scopeNote'] = New-Text 's' 400 } }
    'scopenote-401' = @{ accept = $false; mutate = { param($p, $a) $a['scopeNote'] = New-Text 's' 401 } }
    'scopenote-blank-falls-back-to-the-approval-scope' = @{ accept = $true; mutate = { param($p, $a) $a['scopeNote'] = '  ' } }
    'scopenote-with-control-character' = @{ accept = $false; mutate = { param($p, $a) $a['scopeNote'] = "scope of use$Soh" } }
    'approval-scope-400' = @{ accept = $true; mutate = { param($p, $a) $p['approval']['scope'] = New-Text 'a' 400 } }
    'approval-scope-401' = @{ accept = $false; mutate = { param($p, $a) $p['approval']['scope'] = New-Text 'a' 401 } }
    'approval-scope-with-control-character' = @{ accept = $false; mutate = { param($p, $a) $p['approval']['scope'] = "scope of use$Soh" } }
    'fixedargs-40' = @{ accept = $true; mutate = { param($p, $a) & $pad $a 'fixedArgs' 40 } }
    'fixedargs-41' = @{ accept = $false; mutate = { param($p, $a) & $pad $a 'fixedArgs' 41 } }
    'prefixargs-20' = @{ accept = $true; mutate = { param($p, $a) & $pad $a 'prefixArgs' 20 } }
    'prefixargs-21' = @{ accept = $false; mutate = { param($p, $a) & $pad $a 'prefixArgs' 21 } }
    'fixed-argument-500' = @{ accept = $true; mutate = { param($p, $a) $a['fixedArgs'] = @($a['fixedArgs']) + @(New-Text 'x' 500) } }
    'fixed-argument-501' = @{ accept = $false; mutate = { param($p, $a) $a['fixedArgs'] = @($a['fixedArgs']) + @(New-Text 'x' 501) } }
    'prefix-argument-500' = @{ accept = $true; mutate = { param($p, $a) $a['prefixArgs'] = @(New-Text 'x' 500) } }
    'prefix-argument-501' = @{ accept = $false; mutate = { param($p, $a) $a['prefixArgs'] = @(New-Text 'x' 501) } }
    'argument-with-delete-character' = @{ accept = $false; mutate = { param($p, $a) $a['fixedArgs'] = @($a['fixedArgs']) + @("--flag$Del") } }
    'executable-501' = @{ accept = $false; mutate = { param($p, $a) $a['executable'] = ('C:\' + (New-Text 'a' 494) + '.exe') } }
  }
  $dir = Join-Path $SandboxParent 'importer\limits'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $dir 'unchanged.json'), (ConvertTo-Json -InputObject $base -Depth 8), $Utf8)
  $mine = @{ 'unchanged' = (@(Test-AgentOpsPolicies $base $ToolkitRoot).Count -eq 0) }
  foreach ($name in $cases.Keys) {
    $p = Read-AgentOpsJson $realPath -Strict
    & $cases[$name].mutate $p $p['agents'][$target]
    $mine[$name] = (@(Test-AgentOpsPolicies $p $ToolkitRoot).Count -eq 0)
    [System.IO.File]::WriteAllText((Join-Path $dir "$name.json"), (ConvertTo-Json -InputObject $p -Depth 8), $Utf8)
  }
  $theirs = Get-ImporterVerdicts $dir
  $accepts = { param($name) $v = $theirs.PSObject.Properties[$name].Value; return [bool]($v -and $v.ok -and (@($v.accepted) -ccontains $target)) }
  Assert ($mine['unchanged'] -and (& $accepts 'unchanged')) "the unchanged real policy is not accepted by both readers for agent '$target' (validate: $($mine['unchanged']), importer: $(& $accepts 'unchanged')); the cases below would prove nothing"
  $wrong = @()
  foreach ($name in $cases.Keys) {
    $want = [bool]$cases[$name].accept
    $word = if ($want) { 'accept' } else { 'reject' }
    if ($mine[$name] -ne $want) { $wrong += "${name}: validate should $word and does not" }
    if ((& $accepts $name) -ne $want) { $wrong += "${name}: the importer was expected to $word and does not" }
  }
  Assert ($wrong.Count -eq 0) "$($wrong.Count) disagreement(s) over $($cases.Count) cases on agent '$target': $($wrong -join '; ')"
  $at = @($cases.Keys | Where-Object { $cases[$_].accept }).Count
  "$($cases.Count) cases on agent '$target': both readers accept the $at at or inside a limit and reject the $($cases.Count - $at) past one"
}
Test-Case 'importer-accepts-every-real-agent-that-validate-accepts' {
  # The limits above are not everything the importer checks (it also screens for secrets, blocked programs and
  # protected locations). So the real policy file is put to the importer as it is.
  if (-not $JarvisImporter) { Skip 'pass -JarvisImporter <path to agentpolicy.mjs> to ask the importer itself' }
  $dir = Join-Path $SandboxParent 'importer\real'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Copy-Item -LiteralPath (Join-Path $ToolkitRoot 'policies.json') -Destination (Join-Path $dir 'real.json') -Force
  $v = (Get-ImporterVerdicts $dir).real
  Assert ([bool]$v.ok) "the importer rejects the whole file: $($v.error)"
  $real = Read-AgentOpsJson (Join-Path $ToolkitRoot 'policies.json') -Strict
  Assert (@(Test-AgentOpsPolicies $real $ToolkitRoot).Count -eq 0) 'validate does not accept the real policy; see real-validate'
  $gap = @(); $bad = @()
  foreach ($e in $real['agents'].GetEnumerator()) {
    $id = [string]$e.Key
    if (@($v.accepted) -ccontains $id) { continue }
    $all = @(@($e.Value['prefixArgs']) + @($e.Value['fixedArgs']) | Where-Object { $null -ne $_ })
    if (@($all | Where-Object { ([string]$_).Contains('{{AGENTOPS_ROOT}}') }).Count) { $gap += $id; continue }
    $bad += "${id}: $(@($v.invalid.PSObject.Properties[$id].Value) -join ' / ')"
  }
  Assert ($bad.Count -eq 0) "validate accepts these agents and the importer does not: $($bad -join ' ; ')"
  "accepted by the importer: $(@($v.accepted) -join ', '); not importable until the importer resolves {{AGENTOPS_ROOT}}: $(if ($gap.Count) { $gap -join ', ' } else { 'none' })"
}

# ============================================================================================== hygiene + summary
$left = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($SandboxParent) })
if ($left.Count) {
  foreach ($l in $left) { try { (Get-Process -Id $l.ProcessId).Kill($true) } catch { } }
  Start-Sleep -Milliseconds 500
  Add-Result 'no-sandbox-process-left-running' 'FAIL' "killed leftover process(es): $(@($left | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')"
} else { Add-Result 'no-sandbox-process-left-running' 'PASS' 'no process references the sandbox' }
if (-not $KeepSandbox) { try { Remove-Item -LiteralPath $SandboxParent -Recurse -Force } catch { Write-Host "note: could not remove sandbox: $($_.Exception.Message)" } }

$counts = [ordered]@{}
foreach ($o in 'PASS', 'FAIL', 'SKIP', 'FACT') { $counts[$o] = @($script:Results | Where-Object outcome -eq $o).Count }
Write-Host ''
Write-Host ("SUMMARY pass={0} fail={1} skip={2} facts={3} toolkit={4}" -f $counts.PASS, $counts.FAIL, $counts.SKIP, $counts.FACT, $ToolkitRoot)
if ($counts.FAIL -gt 0) { Write-Host ('FAILED: ' + (@($script:Results | Where-Object outcome -eq 'FAIL' | ForEach-Object id) -join ', ')); exit 1 }
exit 0
