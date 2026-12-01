# AgentOps regression suite. Spends no model quota: it uses local fixtures, a sandbox copy of the toolkit with
# fixture policies, and (for the real toolkit) only validate / dry-run / --version / --help.
#
#   pwsh -NoProfile -ExecutionPolicy Bypass -File tests\Test-AgentOps.ps1
#     -RealLaunch         also launch the real `agentops-test` agent once (creates one run under runs\)
#     -ToolkitRoot <dir>  test another copy of the toolkit (default: the parent of this folder)
#     -PlainSandboxPath   build the sandbox in a path without spaces (default: the path contains spaces on purpose)
#     -KeepSandbox        leave tests\.tmp\<sandbox> in place for inspection
#     -Only <regex>       run only the cases whose id matches (for work on one case; a full run takes no -Only)
#
# Outcomes: PASS / FAIL / SKIP, plus FACT lines (measurements that back statements in tool-registry.json).
# Exit code 1 when any case FAILs.
param(
  [string]$ToolkitRoot,
  [switch]$RealLaunch,
  [switch]$PlainSandboxPath,
  [switch]$KeepSandbox,
  [string]$Only
)
$ErrorActionPreference = 'Stop'
$TestsDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ToolkitRoot) { $ToolkitRoot = Split-Path -Parent $TestsDir }
$ToolkitRoot = (Resolve-Path -LiteralPath $ToolkitRoot).Path
$HelpersDir = Join-Path $TestsDir 'helpers'
$Utf8 = [System.Text.UTF8Encoding]::new($false)
$PwshExe = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$Ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$NodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$NodeExe = if ($NodeCmd) { [System.IO.Path]::GetFullPath($NodeCmd.Source) } else { $null }
$LibPath = Join-Path $ToolkitRoot 'agentops-lib.ps1'
$HasLib = Test-Path -LiteralPath $LibPath -PathType Leaf
if ($HasLib) { . $LibPath }
$WrapperHostArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File')

# ---------------------------------------------------------------------------------------------- harness
$script:Results = [System.Collections.Generic.List[object]]::new()
function Add-Result([string]$Id, [string]$Outcome, [string]$Detail) {
  $script:Results.Add([pscustomobject]@{ id = $Id; outcome = $Outcome; detail = $Detail })
  Write-Host ('{0,-4} {1} :: {2}' -f $Outcome, $Id, $Detail)
}
function Test-Case([string]$Id, [scriptblock]$Body) {
  if ($Only -and $Id -notmatch $Only) { return }
  try {
    $detail = & $Body
    Add-Result $Id 'PASS' ([string](@($detail) | Select-Object -Last 1))
  } catch {
    $msg = ($_.Exception.Message -replace '\s+', ' ')
    if ($msg -like 'SKIP:*') { Add-Result $Id 'SKIP' $msg.Substring(5).Trim() } else { Add-Result $Id 'FAIL' $msg }
  }
}
function Fact-Case([string]$Id, [scriptblock]$Body) {
  if ($Only -and $Id -notmatch $Only) { return }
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
function Get-TextSha([string]$Text) { return (Get-Sha $Utf8.GetBytes($Text)) }

function Invoke-Capped {
  param([string]$Exe, [string[]]$ArgList, [int]$TimeoutMs = 60000, [AllowNull()][byte[]]$StdinBytes = $null, [string]$Cwd = $TestsDir)
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $Exe; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.WorkingDirectory = $Cwd
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
  $psi.StandardOutputEncoding = $Utf8; $psi.StandardErrorEncoding = $Utf8
  foreach ($a in $ArgList) { [void]$psi.ArgumentList.Add($a) }
  $p = [System.Diagnostics.Process]::new(); $p.StartInfo = $psi
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try { [void]$p.Start() }
  catch {
    $p.Dispose()
    return [pscustomobject]@{ started = $false; exitCode = $null; timedOut = $false; ms = $sw.ElapsedMilliseconds; stdout = ''; stderr = ''; error = $_.Exception.GetBaseException().Message }
  }
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  try {
    if ($null -ne $StdinBytes -and $StdinBytes.Length -gt 0) { $p.StandardInput.BaseStream.Write($StdinBytes, 0, $StdinBytes.Length); $p.StandardInput.BaseStream.Flush() }
    $p.StandardInput.Close()
  } catch { }
  $timedOut = -not $p.WaitForExit($TimeoutMs)
  if ($timedOut) { try { $p.Kill($true) } catch { }; [void]$p.WaitForExit(5000) } else { $p.WaitForExit() }
  $r = [pscustomobject]@{
    started = $true; exitCode = $p.ExitCode; timedOut = $timedOut; ms = $sw.ElapsedMilliseconds; error = $null
    stdout = $(if ($o.Wait(5000)) { $o.Result } else { '' }); stderr = $(if ($e.Wait(5000)) { $e.Result } else { '' })
  }
  $p.Dispose()
  return $r
}
function Invoke-Ctl([string]$Root, [string[]]$CtlArgs, [int]$TimeoutMs = 60000, [string]$HostExe = $PwshExe) {
  $r = Invoke-Capped $HostExe (@($WrapperHostArgs) + @((Join-Path $Root 'agentctl.ps1')) + @($CtlArgs)) $TimeoutMs
  $json = $null
  try { if ($r.stdout -and $r.stdout.Trim()) { $json = $r.stdout | ConvertFrom-Json } } catch { $json = $null }
  $r | Add-Member -NotePropertyName json -NotePropertyValue $json
  return $r
}
function Get-FactsFromText([string]$Text) {
  foreach ($line in ($Text -split "`r?`n")) { if ($line.StartsWith('FACTS ')) { return ($line.Substring(6) | ConvertFrom-Json) } }
  return $null
}

# ---------------------------------------------------------------------------------------------- sandbox
$rand = [System.IO.Path]::GetRandomFileName().Replace('.', '').Substring(0, 6)
$SandboxParent = Join-Path (Join-Path $TestsDir '.tmp') $(if ($PlainSandboxPath) { "sb-$rand" } else { "sb $rand" })
$Sandbox = Join-Path $SandboxParent $(if ($PlainSandboxPath) { 'agentops' } else { 'agent ops' })
$ProjectDir = Join-Path $Sandbox 'project dir'
$PromptDir = Join-Path $Sandbox 'prompts'
foreach ($d in $Sandbox, (Join-Path $Sandbox 'briefs'), (Join-Path $Sandbox 'helpers'), $ProjectDir, $PromptDir) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
foreach ($f in 'agentctl.ps1', 'agent-runner.ps1', 'agentops-lib.ps1', 'register-lane.ps1', 'test-agent.ps1', 'tool-registry.json', 'canon.json', 'seed-policies.json') {
  $src = Join-Path $ToolkitRoot $f
  if (Test-Path -LiteralPath $src -PathType Leaf) { Copy-Item -LiteralPath $src -Destination (Join-Path $Sandbox $f) -Force }
}
Get-ChildItem -LiteralPath $ToolkitRoot -Filter '*-help.txt' -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $Sandbox $_.Name) -Force }
if (Test-Path -LiteralPath (Join-Path $ToolkitRoot 'captures') -PathType Container) { Copy-Item -LiteralPath (Join-Path $ToolkitRoot 'captures') -Destination (Join-Path $Sandbox 'captures') -Recurse -Force }
Copy-Item -LiteralPath (Join-Path $ToolkitRoot 'briefs\TEMPLATE.md') -Destination (Join-Path $Sandbox 'briefs\TEMPLATE.md') -Force
foreach ($f in 'fixture-agent.ps1', 'echo-agent.cjs', 'npm-shim-analog.ps1') { Copy-Item -LiteralPath (Join-Path $HelpersDir $f) -Destination (Join-Path $Sandbox "helpers\$f") -Force }
$FixtureScript = Join-Path $Sandbox 'helpers\fixture-agent.ps1'
$EchoJs = Join-Path $Sandbox 'helpers\echo-agent.cjs'
$ShimAnalog = Join-Path $Sandbox 'helpers\npm-shim-analog.ps1'
$SandboxRuns = Join-Path $Sandbox 'runs'
Write-Host "toolkit under test: $ToolkitRoot (shared lib present: $HasLib)"
Write-Host "sandbox: $Sandbox"
Write-Host "pwsh: $PwshExe ($($PSVersionTable.PSVersion)); node: $NodeExe"

function New-WrapperAgent([string[]]$Fixed, [string]$Transport) {
  return [ordered]@{
    displayName = 'fixture (PowerShell -File wrapper)'; testOnly = $true; executable = 'pwsh'
    prefixArgs = @($WrapperHostArgs) + @($FixtureScript)
    fixedArgs = $Fixed; promptTransport = $Transport; model = $null; effort = $null; permissionProfile = 'local-test-only'
  }
}
function New-NodeAgent([string[]]$Fixed, [string]$Transport) {
  return [ordered]@{
    displayName = 'fixture (direct native exe)'; testOnly = $true; executable = $NodeExe
    prefixArgs = @($EchoJs)
    fixedArgs = $Fixed; promptTransport = $Transport; model = $null; effort = $null; permissionProfile = 'local-test-only'
  }
}
function New-StandardPolicy {
  $agents = [ordered]@{}
  $agents['t-file'] = New-WrapperAgent @('-EmitStderr', '-PromptFile', '{{PROMPT_FILE}}') 'prompt-file'
  $agents['t-arg'] = New-WrapperAgent @('{{PROMPT}}') 'single-argument'
  $agents['t-slow'] = New-WrapperAgent @('-SleepMs', '5000', '{{PROMPT}}') 'single-argument'
  $agents['t-exit7'] = New-WrapperAgent @('-ExitCode', '7', '{{PROMPT}}') 'single-argument'
  if ($NodeExe) {
    $agents['t-node-arg'] = New-NodeAgent @('--print={{PROMPT}}') 'single-argument'
    $agents['t-node-stdin'] = New-NodeAgent @('--read-stdin') 'stdin'
  }
  return [ordered]@{
    schemaVersion = 1
    approval = [ordered]@{ approvedBy = 'agentops-regression-suite'; approvedAt = '2026-12-01T00:00:00+00:00'; scope = 'AgentOps regression suite fixtures only (sandbox copy, test-only agents).' }
    agents = $agents
  }
}
function Set-SandboxPolicy($Policy) {
  [System.IO.File]::WriteAllText((Join-Path $Sandbox 'policies.json'), (ConvertTo-Json -InputObject $Policy -Depth 8), $Utf8)
}
function New-PromptFile([string]$Name, [string]$Text) {
  $path = Join-Path $PromptDir $Name
  [System.IO.File]::WriteAllBytes($path, $Utf8.GetBytes($Text))
  return $path
}
function Get-RunDirs { if (Test-Path -LiteralPath $SandboxRuns) { return @(Get-ChildItem -LiteralPath $SandboxRuns -Directory | ForEach-Object FullName) }; return @() }
function Read-RunMeta([string]$RunDir) {
  try { return ([System.IO.File]::ReadAllText((Join-Path $RunDir 'run.json')) | ConvertFrom-Json) } catch { return $null }
}
function Test-Alive($ProcId) { if (-not $ProcId) { return $false }; try { return [bool](Get-Process -Id ([int]$ProcId) -ErrorAction Stop) } catch { return $false } }
function Stop-SandboxProcess($ProcId) {
  # Only ever kills a process whose command line names this sandbox (guards against PID reuse).
  if (-not $ProcId) { return }
  $info = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$ProcId)" -ErrorAction SilentlyContinue
  if ($info -and $info.CommandLine -and $info.CommandLine.Contains($SandboxParent)) { try { (Get-Process -Id ([int]$ProcId)).Kill($true) } catch { } }
}
function Stop-SandboxRun([string]$RunDir) {
  $m = Read-RunMeta $RunDir
  if ($m) { Stop-SandboxProcess $m.runnerPid; Stop-SandboxProcess $m.processId }
}
function Wait-SandboxRun([string]$RunDir, [int]$TimeoutSec = 45) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $deadPolls = 0
  $m = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
    $m = Read-RunMeta $RunDir
    if (-not $m) { continue }
    if ($m.status -notin 'created', 'starting', 'running') { return $m }
    if (-not (Test-Alive $m.runnerPid) -and -not (Test-Alive $m.processId)) { $deadPolls++ } else { $deadPolls = 0 }
    if ($deadPolls -ge 8) { throw "runner is gone but run.json still says status=$($m.status) (exitCode=$($m.exitCode))" }
  }
  Stop-SandboxRun $RunDir
  throw "run did not finish within ${TimeoutSec}s (status=$(if ($m) { $m.status } else { 'unreadable' })); its processes were stopped"
}
function Invoke-SandboxLaunch([string]$Agent, [string]$PromptPath, [int]$WaitSec = 45) {
  $r = Invoke-Ctl $Sandbox @('launch', $Agent, $ProjectDir, $PromptPath)
  if ($r.exitCode -ne 0 -or -not $r.json -or -not $r.json.runDir) { throw "launch failed: exit=$($r.exitCode) stdout=<$(Short $r.stdout)> stderr=<$(Short $r.stderr)>" }
  $meta = Wait-SandboxRun $r.json.runDir $WaitSec
  $log = Join-Path $r.json.runDir 'stdout.log'
  $facts = if (Test-Path -LiteralPath $log) { Get-FactsFromText ([System.IO.File]::ReadAllText($log, $Utf8)) } else { $null }
  return [pscustomobject]@{ launch = $r.json; runDir = [string]$r.json.runDir; meta = $meta; facts = $facts }
}
function Assert-Refused([string]$Agent, [string]$Project, [string]$PromptPath, [string]$ExpectPattern) {
  # A refused launch exits non-zero with a matching message and leaves no run directory behind.
  $before = Get-RunDirs
  $r = Invoke-Ctl $Sandbox @('launch', $Agent, $Project, $PromptPath)
  $new = @(Get-RunDirs | Where-Object { $before -notcontains $_ })
  foreach ($d in $new) { Start-Sleep -Milliseconds 1500; Stop-SandboxRun $d }
  $created = if ($new.Count) { Split-Path -Leaf $new[0] } else { '' }
  Assert ($new.Count -eq 0) "launch was NOT refused: a run directory was created ($created); exit=$($r.exitCode)"
  Assert ($r.exitCode -ne 0) "launch exit code was 0; stdout=<$(Short $r.stdout)>"
  $text = $r.stdout + "`n" + $r.stderr
  Assert ($text -match $ExpectPattern) "refusal message does not match /$ExpectPattern/: <$(Short $text)>"
  return "refused, exit=$($r.exitCode): $(Short $r.stderr 160)"
}

# ---------------------------------------------------------------------------------------------- fixture prompts
$uni = 'unicode: ' + [char]0x2014 + ' ' + [char]0x2728 + ' ' + (-join ([char[]](0x417, 0x434, 0x440, 0x430, 0x432, 0x435, 0x439))) + ' ' + (-join ([char[]](0x65E5, 0x672C)))
$Nasty = @(
  '# Fixture brief',
  'quotes "dq" ''sq'' `bt` $env:USERPROFILE $(calc) %PATH% ^caret & | ; < > ( ) { } [ ] ! * ? ~ @args @{a=1}',
  'trailing backslash \',
  'quote runs "" and \" and \\" and \\\" end\\',
  $uni,
  "tab`there",
  'placeholders: {{PROMPT_FILE}} {{PROMPT}} --% stop-parsing; -Leading: colon later; --double',
  '2026-12-01T03:48:16+02:00',
  ''
) -join "`r`n"
$Nasty += "last line`n"
$NastyPath = New-PromptFile 'nasty.md' $Nasty
$NastySha = Get-TextSha $Nasty
$script:CompletedRunId = $null

# ============================================================================================== sandbox: validation
Set-SandboxPolicy (New-StandardPolicy)
Test-Case 'validate-fixture-policy-ok' {
  $r = Invoke-Ctl $Sandbox @('validate')
  Assert ($r.exitCode -eq 0 -and $r.json -and $r.json.ok -eq $true) "exit=$($r.exitCode) stdout=<$(Short $r.stdout 400)> stderr=<$(Short $r.stderr)>"
  "ok=true for $(@((New-StandardPolicy).agents.Keys).Count) fixture agents"
}

$missingExe = 'C:\AgentOpsNoSuchDir\nope.exe'
$cmdShim = Join-Path $Sandbox 'helpers\shim.cmd'
[System.IO.File]::WriteAllText($cmdShim, "@echo off`r`necho shim %*`r`n", $Utf8)
$negatives = [ordered]@{
  'malformed-json' = @{ raw = '{ "schemaVersion": 1, "agents": { '; expect = 'JSON' }
  'schema-version-unknown' = @{ mutate = { param($p) $p.schemaVersion = 7 }; expect = 'schemaVersion' }
  'agent-id-malformed' = @{ mutate = { param($p) $p.agents['Bad Agent!'] = $p.agents['t-arg'] }; expect = 'agent id' }
  'unknown-key-typo' = @{ mutate = { param($p) $p.agents['t-arg']['promptTransprot'] = 'single-argument' }; expect = 'unknown key' }
  'transport-missing' = @{ mutate = { param($p) $p.agents['t-arg'].Remove('promptTransport') }; expect = 'missing promptTransport' }
  'transport-unsupported' = @{ mutate = { param($p) $p.agents['t-arg'].promptTransport = 'argv' }; expect = 'unsupported promptTransport' }
  'single-argument-without-placeholder' = @{ mutate = { param($p) $p.agents['t-arg'].fixedArgs = @('--print') }; expect = 'exactly one \{\{PROMPT\}\}' }
  'single-argument-placeholder-twice' = @{ mutate = { param($p) $p.agents['t-arg'].fixedArgs = @('{{PROMPT}}', '{{PROMPT}}') }; expect = 'exactly one \{\{PROMPT\}\}' }
  'prompt-file-with-text-placeholder' = @{ mutate = { param($p) $p.agents['t-file'].fixedArgs = @('-PromptFile', '{{PROMPT}}') }; expect = 'exactly one \{\{PROMPT_FILE\}\}' }
  'stdin-with-placeholder' = @{ needsNode = $true; mutate = { param($p) $p.agents['t-node-stdin'].fixedArgs = @('--read-stdin', '{{PROMPT}}') }; expect = 'stdin must not contain' }
  'stdin-behind-powershell-wrapper' = @{ mutate = { param($p) $p.agents['t-arg'].fixedArgs = @('-EmitStderr'); $p.agents['t-arg'].promptTransport = 'stdin' }; expect = 'stdin is not allowed behind the PowerShell wrapper' }
  'wrapper-inline-command' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @('-NoProfile', '-Command'); $p.agents['t-arg'].fixedArgs = @('{{PROMPT}}') }; expect = 'wrapper must use prefixArgs exactly' }
  'wrapper-script-missing' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @($WrapperHostArgs) + @((Join-Path $Sandbox 'helpers\missing.ps1')) }; expect = 'wrapper script not found' }
  'wrapper-script-not-absolute' = @{ mutate = { param($p) $p.agents['t-arg'].prefixArgs = @($WrapperHostArgs) + @('helpers\fixture-agent.ps1') }; expect = 'not an absolute path' }
  'wrapper-dash-colon-argument' = @{ mutate = { param($p) $p.agents['t-arg'].fixedArgs = @('-Mode:fast', '{{PROMPT}}') }; expect = 'pwsh -File splits' }
  'wrapper-prompt-embedded-in-option' = @{ mutate = { param($p) $p.agents['t-arg'].fixedArgs = @('--print={{PROMPT}}') }; expect = 'pwsh -File splits' }
  'windows-powershell-as-host' = @{ mutate = { param($p) $p.agents['t-arg'].executable = $Ps51 }; expect = 'shell host' }
  'cmd-as-host' = @{ mutate = { param($p) $p.agents['t-arg'].executable = (Join-Path $env:SystemRoot 'System32\cmd.exe'); $p.agents['t-arg'].prefixArgs = @('/c', 'echo') }; expect = 'shell host' }
  'executable-missing' = @{ mutate = { param($p) $p.agents['t-arg'].executable = $missingExe; $p.agents['t-arg'].Remove('prefixArgs') }; expect = 'executable not found' }
  'executable-bare-name' = @{ mutate = { param($p) $p.agents['t-arg'].executable = 'where'; $p.agents['t-arg'].Remove('prefixArgs') }; expect = 'not an absolute path' }
  'executable-shell-metacharacters' = @{ mutate = { param($p) $p.agents['t-arg'].executable = 'C:\Windows\System32\where.exe & calc.exe'; $p.agents['t-arg'].Remove('prefixArgs') }; expect = 'metacharacter' }
  'executable-cmd-shim' = @{ mutate = { param($p) $p.agents['t-arg'].executable = $cmdShim; $p.agents['t-arg'].Remove('prefixArgs') }; expect = 'native \.exe' }
  'interpreter-inline-code' = @{ needsNode = $true; mutate = { param($p) $p.agents['t-node-arg'].prefixArgs = @('-e'); $p.agents['t-node-arg'].fixedArgs = @('console.log(1)', '{{PROMPT}}') }; expect = 'script file as its first argument' }
  'model-declared-but-not-passed' = @{ mutate = { param($p) $p.agents['t-arg'].model = 'some-model-id' }; expect = "model 'some-model-id'" }
}
foreach ($name in $negatives.Keys) {
  $case = $negatives[$name]
  Test-Case "validate-rejects-$name" {
    if ($case.needsNode -and -not $NodeExe) { Skip 'node is not installed' }
    if ($case.raw) { [System.IO.File]::WriteAllText((Join-Path $Sandbox 'policies.json'), $case.raw, $Utf8) }
    else { $p = New-StandardPolicy; & $case.mutate $p; Set-SandboxPolicy $p }
    $r = Invoke-Ctl $Sandbox @('validate')
    Assert ($r.exitCode -eq 1) "validate exit code was $($r.exitCode), expected 1; stdout=<$(Short $r.stdout 300)> stderr=<$(Short $r.stderr 200)>"
    Assert ($null -ne $r.json -and $r.json.ok -eq $false) "validate did not print a JSON result with ok=false; stdout=<$(Short $r.stdout 300)>"
    $problems = (@($r.json.problems) -join "`n")
    Assert ($problems -match $case.expect) "no problem matches /$($case.expect)/; problems=<$(Short $problems 400)>"
    Short (@($r.json.problems | Where-Object { $_ -match $case.expect }) | Select-Object -First 1) 200
  }
}
Test-Case 'launch-refuses-invalid-policy' {
  $p = New-StandardPolicy
  $p.agents['t-arg'].prefixArgs = @('-NoProfile', '-Command'); $p.agents['t-arg'].fixedArgs = @('{{PROMPT}}')
  Set-SandboxPolicy $p
  Assert-Refused 't-arg' $ProjectDir $NastyPath 'wrapper must use prefixArgs exactly'
}
Set-SandboxPolicy (New-StandardPolicy)

# ============================================================================================== sandbox: launches
Test-Case 'e2e-prompt-file-transport' {
  $x = Invoke-SandboxLaunch 't-file' $NastyPath
  Assert ($x.meta.status -eq 'completed' -and $x.meta.exitCode -eq 0) "status=$($x.meta.status) exitCode=$($x.meta.exitCode) error=$($x.meta.error)"
  Assert ($null -ne $x.facts) 'stdout.log has no FACTS line'
  Assert ($x.facts.argc -eq 0) "the prompt must not be in argv for prompt-file transport (argc=$($x.facts.argc))"
  Assert ($x.facts.promptFile.sha256 -eq $NastySha) "prompt file bytes differ (got $($x.facts.promptFile.bytes) bytes)"
  Assert ($x.facts.env.runDir -eq $x.runDir -and $x.facts.env.runId -eq $x.launch.runId) "AGENTOPS_RUN_DIR/AGENTOPS_RUN_ID not delivered: $($x.facts.env.runDir) / $($x.facts.env.runId)"
  $err = [System.IO.File]::ReadAllText((Join-Path $x.runDir 'stderr.log'), $Utf8)
  Assert ($err.Contains('fixture stderr line')) "stderr.log did not capture the child's stderr: <$(Short $err)>"
  Assert ($x.meta.promptTransport -eq 'prompt-file') "run.json promptTransport=<$($x.meta.promptTransport)>"
  Assert ($x.meta.promptSha256 -eq $NastySha) "run.json promptSha256=<$($x.meta.promptSha256)>"
  Assert ($x.meta.processId -and $x.meta.runnerPid -and $x.meta.startedAt -and $x.meta.completedAt) 'run.json is missing processId/runnerPid/startedAt/completedAt'
  $script:CompletedRunId = $x.launch.runId
  "run=$($x.launch.runId) status=completed exit=0 file sha256 matches ($($x.facts.promptFile.bytes) bytes), stderr captured, env delivered"
}
Test-Case 'e2e-single-argument-through-wrapper' {
  $x = Invoke-SandboxLaunch 't-arg' $NastyPath
  Assert ($x.meta.status -eq 'completed' -and $x.meta.exitCode -eq 0) "status=$($x.meta.status) exitCode=$($x.meta.exitCode) error=$($x.meta.error)"
  Assert ($null -ne $x.facts -and $x.facts.argc -eq 1) "expected exactly one prompt argument, got argc=$($x.facts.argc)"
  Assert (@($x.facts.args)[0].sha256 -eq $NastySha) "prompt argument differs: sent $($Nasty.Length) chars, got $(@($x.facts.args)[0].chars)"
  Assert ($x.meta.promptTransport -eq 'single-argument' -and $x.meta.commandLineChars -eq $x.facts.commandLineChars) "run.json promptTransport=<$($x.meta.promptTransport)> commandLineChars=<$($x.meta.commandLineChars)> child saw $($x.facts.commandLineChars)"
  if (-not $script:CompletedRunId) { $script:CompletedRunId = $x.launch.runId }
  "run=$($x.launch.runId) one argument, $($Nasty.Length) chars, sha256 matches; predicted command line = child's ($($x.facts.commandLineChars) chars)"
}
Test-Case 'e2e-argument-that-looks-like-a-date' {
  $text = '2026-12-01T03:48:16+02:00'
  $x = Invoke-SandboxLaunch 't-arg' (New-PromptFile 'date.txt' $text)
  Assert ($x.meta.status -eq 'completed') "status=$($x.meta.status)"
  Assert ($null -ne $x.facts -and $x.facts.argc -eq 1 -and @($x.facts.args)[0].chars -eq $text.Length -and @($x.facts.args)[0].sha256 -eq (Get-TextSha $text)) "sent $($text.Length) chars, child received $(@($x.facts.args)[0].chars) chars (argv was altered)"
  "sent 25 chars, received 25 chars, sha256 matches"
}
Test-Case 'e2e-argument-ending-in-backslash-and-quote' {
  $text = 'path C:\dir\ and "q" end\"' + "`n" + 'tail\\'
  $x = Invoke-SandboxLaunch 't-arg' (New-PromptFile 'backslash.txt' $text)
  Assert ($x.meta.status -eq 'completed') "status=$($x.meta.status)"
  Assert ($null -ne $x.facts -and $x.facts.argc -eq 1 -and @($x.facts.args)[0].sha256 -eq (Get-TextSha $text)) "argument differs: sent $($text.Length) chars, got argc=$($x.facts.argc) chars=$(@($x.facts.args)[0].chars)"
  "sha256 matches ($($text.Length) chars)"
}
Test-Case 'e2e-long-argument-30000-chars' {
  $text = '# long brief ' + ('abcdefghi ' * 2999)
  $x = Invoke-SandboxLaunch 't-arg' (New-PromptFile 'long.txt' $text)
  Assert ($x.meta.status -eq 'completed') "status=$($x.meta.status) error=$($x.meta.error)"
  Assert ($null -ne $x.facts -and @($x.facts.args)[0].sha256 -eq (Get-TextSha $text)) 'argument differs'
  "delivered intact: $($text.Length) chars (command line $($x.facts.commandLineChars) chars)"
}
Test-Case 'e2e-direct-exe-embedded-argument' {
  if (-not $NodeExe) { Skip 'node is not installed' }
  $x = Invoke-SandboxLaunch 't-node-arg' $NastyPath
  Assert ($x.meta.status -eq 'completed' -and $x.meta.exitCode -eq 0) "status=$($x.meta.status) exitCode=$($x.meta.exitCode) error=$($x.meta.error)"
  Assert ($null -ne $x.facts -and $x.facts.argc -eq 1 -and @($x.facts.args)[0].sha256 -eq (Get-TextSha ('--print=' + $Nasty))) "embedded argument differs (argc=$($x.facts.argc))"
  "run=$($x.launch.runId) --print=<prompt> arrived as one argument, sha256 matches"
}
Test-Case 'e2e-stdin-transport' {
  if (-not $NodeExe) { Skip 'node is not installed' }
  $x = Invoke-SandboxLaunch 't-node-stdin' $NastyPath 25
  Assert ($x.meta.status -eq 'completed' -and $x.meta.exitCode -eq 0) "status=$($x.meta.status) exitCode=$($x.meta.exitCode) error=$($x.meta.error)"
  Assert ($null -ne $x.facts -and $null -ne $x.facts.stdin) 'child reported no stdin'
  Assert ($x.facts.stdin.sha256 -eq $NastySha -and $x.facts.stdin.bytes -eq $Utf8.GetByteCount($Nasty)) "stdin differs: sent $($Utf8.GetByteCount($Nasty)) bytes, child read $($x.facts.stdin.bytes)"
  Assert ($x.facts.argc -eq 1) "prompt must not be in argv for stdin transport (argc=$($x.facts.argc))"
  Assert ($x.meta.stdin -eq 'prompt' -and $x.meta.promptTransport -eq 'stdin') "run.json stdin=<$($x.meta.stdin)> promptTransport=<$($x.meta.promptTransport)>"
  "run=$($x.launch.runId) stdin byte-exact ($($x.facts.stdin.bytes) bytes, sha256 matches), nothing in argv"
}
Test-Case 'e2e-exit-code-propagates' {
  $x = Invoke-SandboxLaunch 't-exit7' $NastyPath
  Assert ($x.meta.status -eq 'failed' -and $x.meta.exitCode -eq 7) "status=$($x.meta.status) exitCode=$($x.meta.exitCode)"
  "status=failed exitCode=7"
}
Test-Case 'e2e-log-is-written-while-the-agent-runs' {
  $r = Invoke-Ctl $Sandbox @('launch', 't-slow', $ProjectDir, $NastyPath)
  Assert ($r.exitCode -eq 0 -and $r.json.runDir) "launch failed: <$(Short $r.stdout)> <$(Short $r.stderr)>"
  $log = Join-Path $r.json.runDir 'stdout.log'
  $seenWhileRunning = $false
  $deadline = (Get-Date).AddSeconds(4)
  while ((Get-Date) -lt $deadline -and -not $seenWhileRunning) {
    Start-Sleep -Milliseconds 200
    $m = Read-RunMeta $r.json.runDir
    if ($m -and $m.status -eq 'running' -and (Test-Path -LiteralPath $log)) {
      $fs = [System.IO.FileStream]::new($log, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
      try { $buf = [byte[]]::new(4096); $n = $fs.Read($buf, 0, $buf.Length); if ($Utf8.GetString($buf, 0, $n).Contains('fixture line one')) { $seenWhileRunning = $true } } finally { $fs.Dispose() }
    }
  }
  $final = Wait-SandboxRun $r.json.runDir 45
  Assert ($final.status -eq 'completed') "status=$($final.status)"
  Assert $seenWhileRunning 'stdout.log stayed empty while the agent was running; the first line only appeared after exit'
  "first output line was readable in stdout.log while status=running"
}
Test-Case 'e2e-utf16-prompt-is-normalized' {
  $text = "# UTF-16 brief`r`n" + $uni + "`r`n"
  $path = Join-Path $PromptDir 'utf16.md'
  [System.IO.File]::WriteAllText($path, $text, [System.Text.UnicodeEncoding]::new($false, $true))
  $x = Invoke-SandboxLaunch 't-file' $path
  Assert ($x.meta.status -eq 'completed') "status=$($x.meta.status) error=$($x.meta.error)"
  Assert ($null -ne $x.facts -and $x.facts.promptFile.sha256 -eq (Get-TextSha $text)) "the agent's prompt file is not the UTF-8 form of the brief (got $($x.facts.promptFile.bytes) bytes, want $($Utf8.GetByteCount($text)))"
  "UTF-16 source -> run copy is UTF-8 without BOM ($($x.facts.promptFile.bytes) bytes, sha256 matches)"
}
Test-Case 'launch-refuses-prompt-starting-with-dash' { Assert-Refused 't-arg' $ProjectDir (New-PromptFile 'dash.md' "--help me: please`n") "starts with" }
Test-Case 'launch-refuses-prompt-starting-with-em-dash' { Assert-Refused 't-arg' $ProjectDir (New-PromptFile 'emdash.md' ([char]0x2014 + "note: do it`n")) "starts with" }
Test-Case 'launch-refuses-overlong-argument' { Assert-Refused 't-arg' $ProjectDir (New-PromptFile 'overlong.md' ('# big ' + ('x' * 40000))) '32766' }
Test-Case 'launch-refuses-empty-prompt' { Assert-Refused 't-arg' $ProjectDir (New-PromptFile 'empty.md' '') 'empty' }
Test-Case 'launch-refuses-whitespace-only-prompt' { Assert-Refused 't-file' $ProjectDir (New-PromptFile 'blank.md' "  `r`n`t`n") 'empty' }
Test-Case 'launch-refuses-invalid-utf8-prompt' {
  $path = Join-Path $PromptDir 'bad-utf8.md'
  [System.IO.File]::WriteAllBytes($path, [byte[]](0x23, 0x20, 0xC3, 0x28, 0x0A))
  Assert-Refused 't-file' $ProjectDir $path 'not valid UTF-8'
}
Test-Case 'launch-refuses-nul-character' { Assert-Refused 't-file' $ProjectDir (New-PromptFile 'nul.md' ("# a" + [char]0 + "b`n")) 'NUL' }
Test-Case 'launch-refuses-missing-prompt-file' { Assert-Refused 't-arg' $ProjectDir (Join-Path $PromptDir 'does-not-exist.md') 'Prompt file not found' }
Test-Case 'launch-refuses-missing-project-dir' { Assert-Refused 't-arg' (Join-Path $Sandbox 'no-such-project') $NastyPath 'Project directory not found' }
Test-Case 'launch-refuses-unknown-agent' { Assert-Refused 't-nope' $ProjectDir $NastyPath 'Unknown agent' }

Test-Case 'dry-run-creates-nothing-and-reports-transport' {
  $before = Get-RunDirs
  $r = Invoke-Ctl $Sandbox @('dry-run', 't-file', $ProjectDir, $NastyPath)
  Assert ($r.exitCode -eq 0 -and $r.json) "exit=$($r.exitCode) <$(Short $r.stdout)> <$(Short $r.stderr)>"
  Assert (@(Get-RunDirs).Count -eq @($before).Count) 'dry-run created a run directory'
  Assert ($r.json.promptTransport -eq 'prompt-file' -and $r.json.prompt.sha256 -eq $NastySha) "promptTransport=<$($r.json.promptTransport)> prompt.sha256=<$($r.json.prompt.sha256)>"
  "promptTransport=prompt-file, prompt sha256 reported, no run directory created"
}

# ============================================================================================== sibling commands
Test-Case 'status-and-tail-report-a-finished-run' {
  if (-not $script:CompletedRunId) { throw 'no completed sandbox run to query' }
  $r = Invoke-Ctl $Sandbox @('status', '-RunId', $script:CompletedRunId)
  Assert ($r.exitCode -eq 0 -and $r.json) "status failed: <$(Short $r.stdout)> <$(Short $r.stderr)>"
  Assert ($r.stdout -cmatch '^[\x00-\x7F]*$') 'status stdout is not pure ASCII'
  Assert ($r.json.status -eq 'completed' -and $r.json.exitCode -eq 0 -and $r.json.childRunning -eq $false -and $r.json.runnerRunning -eq $false) "status=$($r.json.status) exitCode=$($r.json.exitCode) childRunning=$($r.json.childRunning) runnerRunning=$($r.json.runnerRunning)"
  Assert ((@($r.json.stdoutTail) -join "`n").Contains('fixture line one')) "stdoutTail=<$(Short (@($r.json.stdoutTail) -join ' | '))>"
  $t = Invoke-Ctl $Sandbox @('tail', '-RunId', $script:CompletedRunId, '-Tail', '5')
  Assert ($t.exitCode -eq 0 -and $t.stdout.Contains('=== stdout') -and $t.stdout.Contains('FACTS ') -and $t.stdout.Contains('=== stderr') -and $t.stdout.Contains('fixture stderr line')) "tail output: <$(Short $t.stdout)>"
  "status: completed, exit 0, nothing running, log tail included; tail prints both logs"
}
Test-Case 'stop-ends-a-running-agent' {
  $r = Invoke-Ctl $Sandbox @('launch', 't-slow', $ProjectDir, $NastyPath)
  Assert ($r.exitCode -eq 0 -and $r.json.runDir) "launch failed: <$(Short $r.stdout)> <$(Short $r.stderr)>"
  $deadline = (Get-Date).AddSeconds(4); $m = $null
  do { Start-Sleep -Milliseconds 150; $m = Read-RunMeta $r.json.runDir } while ((-not $m -or $m.status -ne 'running' -or -not $m.processId) -and (Get-Date) -lt $deadline)
  if (-not $m -or $m.status -ne 'running' -or -not $m.processId) { Stop-SandboxRun $r.json.runDir; throw "run never reached status=running with a process id (status=$($m.status))" }
  $s = Invoke-Ctl $Sandbox @('stop', '-RunId', $r.json.runId)
  Start-Sleep -Milliseconds 600
  $after = Read-RunMeta $r.json.runDir
  $stillAlive = (Test-Alive $m.processId) -or (Test-Alive $m.runnerPid)
  if ($stillAlive) { Stop-SandboxRun $r.json.runDir }
  Assert ($s.exitCode -eq 0 -and $s.json.stopped -eq $true) "stop failed: <$(Short $s.stdout)> <$(Short $s.stderr)>"
  Assert (-not $stillAlive) 'the agent or its runner was still alive after stop'
  Assert ($after.status -eq 'stopped' -and $after.completedAt) "run.json status=$($after.status) completedAt=$($after.completedAt)"
  "agent $($m.processId) and runner $($m.runnerPid) ended; run.json status=stopped"
}
Test-Case 'agents-lists-prompt-transports' {
  $r = Invoke-Ctl $Sandbox @('agents')
  Assert ($r.exitCode -eq 0 -and $r.json) "agents failed: <$(Short $r.stdout)> <$(Short $r.stderr)>"
  $rows = @($r.json)
  $want = @((New-StandardPolicy).agents.Keys).Count
  Assert ($rows.Count -eq $want) "listed $($rows.Count) agents, the policy has $want"
  $bad = @($rows | Where-Object { $_.promptTransport -notin 'prompt-file', 'single-argument', 'stdin' })
  Assert ($bad.Count -eq 0) "agents without a promptTransport: $(@($bad | ForEach-Object id) -join ', ')"
  "$($rows.Count) agents, each with its promptTransport"
}
Test-Case 'unknown-command-is-a-clear-error' {
  $r = Invoke-Ctl $Sandbox @('frobnicate')
  Assert ($r.exitCode -eq 1 -and $r.json -and $r.json.ok -eq $false -and $r.json.error -match 'Unknown command') "exit=$($r.exitCode) stdout=<$(Short $r.stdout)>"
  "exit=1, JSON error: $(Short $r.json.error 80)"
}

# ============================================================================================== runner failure path
Test-Case 'runner-records-a-start-failure' {
  $dir = Join-Path $Sandbox 'crafted\cannot-start'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $meta = [ordered]@{
    runId = 'crafted-cannot-start'; agent = 't-arg'; displayName = 'crafted'; status = 'starting'; createdAt = (Get-Date).ToString('o'); startedAt = $null; completedAt = $null
    projectDir = $ProjectDir; promptFile = $NastyPath; promptCopy = $NastyPath; executable = $missingExe; runDir = $dir
    stdoutPath = (Join-Path $dir 'stdout.log'); stderrPath = (Join-Path $dir 'stderr.log'); runnerPid = $null; processId = $null; exitCode = $null
    permissionProfile = 'local-test-only'; model = $null; effort = $null
  }
  [System.IO.File]::WriteAllText((Join-Path $dir 'run.json'), (ConvertTo-Json -InputObject $meta -Depth 6), $Utf8)
  [System.IO.File]::WriteAllText((Join-Path $dir 'args.json'), '["x"]', $Utf8)
  $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @((Join-Path $Sandbox 'agent-runner.ps1'), '-RunDir', $dir)) 30000
  $after = Read-RunMeta $dir
  Assert ($after.status -eq 'runner-error') "run.json status=<$($after.status)> after the executable failed to start (runner exit=$($r.exitCode), stderr=<$(Short $r.stderr 160)>)"
  Assert ($after.error -and $after.completedAt) "run.json error=<$($after.error)> completedAt=<$($after.completedAt)>"
  $errLog = [System.IO.File]::ReadAllText((Join-Path $dir 'stderr.log'), $Utf8)
  Assert ($errLog.Contains('RUNNER ERROR')) "stderr.log has no RUNNER ERROR line: <$(Short $errLog)>"
  Assert ($r.exitCode -eq 2) "runner exit code $($r.exitCode), expected 2"
  "status=runner-error, error recorded (<$(Short $after.error 90)>), completedAt set, runner exit=2"
}

# ============================================================================================== canon, forms, records
# The routing canon as data (canon.json), the launch-form self-test, the environment an agent is started with,
# endings that say why, and run records that every reader can read. Sandbox only: no real agent CLI is ever started
# here (a canon refusal is checked with validate and dry-run, which build a launch exactly as a launch does).
Set-SandboxPolicy (New-StandardPolicy)
$LanePath = Join-Path $Sandbox 'register-lane.ps1'
function Test-NodeReads([string]$Path) {
  # The way Jarvis reads a run record: the file as UTF-8 text, handed to JSON.parse as it is.
  $r = Invoke-Capped $NodeExe @('-e', 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))', $Path) 20000
  return ($r.started -and $r.exitCode -eq 0)
}
function Get-SeedPolicy {
  # A fresh copy of the shipped launch forms (seed-policies.json), for a case to change.
  if (-not $HasLib) { throw 'agentops-lib.ps1 is missing' }
  return (Read-AgentOpsJson (Join-Path $Sandbox 'seed-policies.json') -Strict)
}
function Wait-RunState([string]$RunDir, [scriptblock]$Until, [int]$TimeoutSec = 10) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $m = $null
  do { Start-Sleep -Milliseconds 150; $m = Read-RunMeta $RunDir } while ((-not $m -or -not (& $Until $m)) -and (Get-Date) -lt $deadline)
  return $m
}

Test-Case 'forms-self-test-renders-every-shipped-launch-form' {
  $r = Invoke-Ctl $Sandbox @('forms')
  Assert ($r.exitCode -eq 0 -and $r.json -and $r.json.ok -eq $true) "exit=$($r.exitCode) problems=<$(Short (@($r.json.problems) -join ' | ') 500)> stderr=<$(Short $r.stderr)>"
  $seed = @{}
  foreach ($f in @($r.json.forms)) { if ($f.source -eq 'seed') { $seed[[string]$f.agent] = $f } }
  foreach ($name in 'agy', 'devin', 'claude') { Assert ($seed.ContainsKey($name) -and $seed[$name].ok -eq $true) "no rendered form for the shipped '$name' agent" }
  $metered = @(@($r.json.forms) | Where-Object { $_.provider -eq 'anthropic' -and $_.route -eq 'api' })
  Assert ($metered.Count -eq 0) "a form is routed through the metered API: $(@($metered | ForEach-Object agent) -join ', ')"
  # The operator's routing canon, as the delegation briefs of 2026-12-01 state it. canon.json holds it as data; this
  # case is the second entry that a change of the canon has to be made in on purpose.
  $agy = $seed['agy']; $agyArgs = @($agy.args | ForEach-Object { [string]$_ })
  Assert ($agy.provider -eq 'google' -and $agy.route -eq 'agy-cli' -and $agy.model -eq 'gemini-4-neon-xhigh' -and $agy.effort -eq 'xhigh') "agy form: $($agy.provider)/$($agy.route) model=$($agy.model) effort=$($agy.effort)"
  Assert ($agyArgs -ccontains '--dangerously-skip-permissions' -and $agyArgs -cnotcontains '--print' -and @($agyArgs | Where-Object { $_.StartsWith('--print=<PROMPT') }).Count -eq 1) "agy argv: $(Short ($agyArgs -join ' | ') 300)"
  Assert (([string]$agy.commandLine).Contains('--model gemini-4-neon-xhigh --effort xhigh')) "agy command line: $(Short $agy.commandLine 300)"
  $devin = $seed['devin']
  Assert ($devin.provider -eq 'devin' -and $devin.route -eq 'devin-cli' -and $devin.model -eq 'swe-2-1-max' -and ([string]$devin.commandLine).Contains('--model swe-2-1-max')) "devin form: $($devin.provider)/$($devin.route) model=$($devin.model) <$(Short $devin.commandLine 200)>"
  $claude = $seed['claude']
  $gone = @($claude.environmentRemoved | ForEach-Object { [string]$_ })
  Assert ($claude.provider -eq 'anthropic' -and $claude.route -eq 'claude-cli') "claude form is routed $($claude.provider)/$($claude.route)"
  Assert ($gone -ccontains 'ANTHROPIC_API_KEY' -and $gone -ccontains 'ANTHROPIC_BASE_URL') "the claude form keeps the API variables; removed: $($gone -join ', ')"
  "ok=true, $(@($r.json.forms).Count) forms rendered; agy $($agy.model) $($agy.effort), devin $($devin.model), claude via $($claude.route) without $($gone.Count) variables"
}

$canonRefusals = [ordered]@{
  'agy-form-with-a-bare-print' = @{
    agent = 'agy'; expect = "must pass the prompt as the one argument '--print=\{\{PROMPT\}\}'"
    mutate = { param($a) $a['fixedArgs'] = @(@($a['fixedArgs']) | ForEach-Object { if ($_ -ceq '--print={{PROMPT}}') { '--print'; '{{PROMPT}}' } else { $_ } }) }
  }
  'agy-with-another-model' = @{
    agent = 'agy'; expect = "canon requires model 'gemini-4-neon-xhigh'"
    mutate = { param($a) $was = [string]$a['model']; $a['fixedArgs'] = @(@($a['fixedArgs']) | ForEach-Object { if ($_ -ceq $was) { 'gemini-some-other' } else { $_ } }); $a['model'] = 'gemini-some-other' }
  }
  'devin-with-another-model' = @{
    agent = 'devin'; expect = "canon requires model 'swe-2-1-max'"
    mutate = { param($a) $was = [string]$a['model']; $a['fixedArgs'] = @(@($a['fixedArgs']) | ForEach-Object { if ($_ -ceq $was) { 'swe-some-other' } else { $_ } }); $a['model'] = 'swe-some-other' }
  }
  'claude-on-the-metered-api' = @{
    agent = 'claude'; expect = 'Metered Anthropic API route .* is forbidden'
    mutate = { param($a) $a['provider'] = 'anthropic'; $a['route'] = 'api' }
  }
}
foreach ($name in $canonRefusals.Keys) {
  $refusal = $canonRefusals[$name]
  Test-Case "canon-refuses-$name" {
    $policy = Get-SeedPolicy
    & $refusal.mutate $policy['agents'][$refusal.agent]
    Set-SandboxPolicy $policy
    try {
      $before = @(Get-RunDirs).Count
      $v = Invoke-Ctl $Sandbox @('validate')
      $problems = @($v.json.problems) -join ' | '
      Assert ($v.exitCode -ne 0 -and $v.json -and $v.json.ok -eq $false) "validate accepted the policy (exit=$($v.exitCode))"
      Assert ($problems -match $refusal.expect) "validate does not name the canon rule /$($refusal.expect)/: <$(Short $problems 500)>"
      $d = Invoke-Ctl $Sandbox @('dry-run', $refusal.agent, $ProjectDir, $NastyPath)
      Assert ($d.exitCode -ne 0) "dry-run built the launch (exit 0): <$(Short $d.stdout 200)>"
      Assert (($d.stdout + "`n" + $d.stderr) -match $refusal.expect) "dry-run does not name the canon rule: <$(Short ($d.stdout + ' ' + $d.stderr) 400)>"
      Assert (@(Get-RunDirs).Count -eq $before) 'a run directory was created'
      "validate and dry-run refuse it: $(Short ([regex]::Match($problems, $refusal.expect).Value) 150)"
    } finally { Set-SandboxPolicy (New-StandardPolicy) }
  }
}

Test-Case 'failed-run-records-why-it-failed' {
  $x = Invoke-SandboxLaunch 't-exit7' $NastyPath
  Assert ($x.meta.status -eq 'failed' -and $x.meta.exitCode -eq 7) "status=$($x.meta.status) exitCode=$($x.meta.exitCode)"
  Assert ($x.meta.failureKind -eq 'exit-code' -and ([string]$x.meta.error) -match '\bexit code 7\b') "failureKind=<$($x.meta.failureKind)> error=<$($x.meta.error)>"
  $s = Invoke-Ctl $Sandbox @('status', '-RunId', $x.launch.runId)
  Assert ($s.exitCode -eq 0 -and $s.json.failureKind -eq 'exit-code' -and $s.json.error -eq $x.meta.error) "status says failureKind=<$($s.json.failureKind)> error=<$($s.json.error)>"
  Assert ($s.json.launchForm -eq 'policies.json' -and $x.meta.launchForm -eq 'policies.json') "launchForm: status=<$($s.json.launchForm)> run.json=<$($x.meta.launchForm)>"
  "status=failed exitCode=7 failureKind=exit-code error=<$(Short $x.meta.error 110)>; status says the same and names the launch form"
}

# Fixture agents that report their environment: one whose id puts it in the canon's claude family and one outside it
# (which variables they have), and Windows' own where.exe started as an agent, which prints where each tool of the
# canon is found on the PATH it was started with.
# (A fixture cannot simply print its PATH. Measured on this machine: a Store-installed pwsh and the node of nvm are
# both started through a launcher that puts a directory of its own in front of PATH, and a shell is never launched.)
$apiVariables = @()
$canonTools = [ordered]@{}
if ($HasLib) {
  $sandboxCanon = Read-AgentOpsJson (Join-Path $Sandbox 'canon.json') -Strict
  $claudeFamily = @($sandboxCanon['routing']['families'] | Where-Object { $_['id'] -ceq 'claude' })
  if ($claudeFamily.Count) { $apiVariables = @($claudeFamily[0]['removeEnvironment'] | ForEach-Object { [string]$_ }) }
  # The tools of the canon that are installed here: name -> canonical file.
  foreach ($tool in $sandboxCanon['path']['tools'].GetEnumerator()) {
    $file = [System.Environment]::ExpandEnvironmentVariables([string]$tool.Value)
    if (Test-Path -LiteralPath $file -PathType Leaf) { $canonTools[[string]$tool.Key] = $file }
  }
}
$environmentPolicy = New-StandardPolicy
$reportNames = if ($apiVariables.Count) { $apiVariables -join ',' } else { 'AGENTOPS_SUITE_NO_VARIABLE' }
foreach ($fixtureId in 'claude-fixture', 't-env') {
  $environmentPolicy.agents[$fixtureId] = New-WrapperAgent @('-ReportEnvironment', $reportNames, '{{PROMPT}}') 'single-argument'
}
$WhereExe = Join-Path $env:SystemRoot 'System32\where.exe'
if ($canonTools.Count -and (Test-Path -LiteralPath $WhereExe -PathType Leaf)) {
  # where.exe <tool> <tool> ...: every file of that name on its PATH, in PATH order. It never reads the brief.
  $environmentPolicy.agents['t-where'] = [ordered]@{
    displayName = 'fixture (where.exe, prints where the canon tools are found)'; testOnly = $true; executable = $WhereExe
    fixedArgs = @($canonTools.Keys); promptTransport = 'stdin'
    model = $null; effort = $null; permissionProfile = 'local-test-only'
  }
}
Set-SandboxPolicy $environmentPolicy
Test-Case 'claude-family-agent-starts-without-the-api-variables' {
  Assert ($apiVariables -ccontains 'ANTHROPIC_API_KEY' -and $apiVariables -ccontains 'ANTHROPIC_BASE_URL') "canon.json does not list the API variables for the claude family: $($apiVariables -join ', ')"
  # Placeholder values, set for this suite's own process tree only and put back afterwards.
  $marker = 'agentops-suite-placeholder-' + [guid]::NewGuid().ToString('N')
  $saved = @{}
  foreach ($n in $apiVariables) { $saved[$n] = [Environment]::GetEnvironmentVariable($n); [Environment]::SetEnvironmentVariable($n, $marker) }
  try {
    $inFamily = Invoke-SandboxLaunch 'claude-fixture' $NastyPath
    $outside = Invoke-SandboxLaunch 't-env' $NastyPath
  } finally { foreach ($n in $apiVariables) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) } }
  Assert ($inFamily.meta.status -eq 'completed' -and $outside.meta.status -eq 'completed') "status: claude-fixture=$($inFamily.meta.status) t-env=$($outside.meta.status)"
  Assert ($null -ne $inFamily.facts.environmentSet -and $null -ne $outside.facts.environmentSet) 'the fixture did not report its environment'
  $inherited = @($apiVariables | Where-Object { $outside.facts.environmentSet.$_ -eq $true })
  Assert ($inherited.Count -eq $apiVariables.Count) "premise: an agent outside the family inherits the launcher's variables, but it had only: $($inherited -join ', ')"
  $kept = @($apiVariables | Where-Object { $inFamily.facts.environmentSet.$_ -ne $false })
  Assert ($kept.Count -eq 0) "the claude-family agent was started with: $($kept -join ', ')"
  $recorded = @($inFamily.meta.environment.removed | ForEach-Object { [string]$_ })
  Assert (@($apiVariables | Where-Object { $recorded -cnotcontains $_ }).Count -eq 0) "run.json environment.removed=<$($recorded -join ', ')>"
  Assert ($inFamily.meta.provider -eq 'anthropic' -and $inFamily.meta.route -eq 'claude-cli') "recorded route: $($inFamily.meta.provider)/$($inFamily.meta.route)"
  foreach ($dir in $inFamily.runDir, $outside.runDir) {
    Assert (-not [System.IO.File]::ReadAllText((Join-Path $dir 'run.json')).Contains($marker)) "run.json in $dir contains the value of a variable"
  }
  "launcher had $($apiVariables.Count) set; agent outside the family: $($inherited.Count) set; claude-family agent: 0 set; run.json names them ($($recorded -join ', ')) and holds no value"
}
Test-Case 'agent-finds-the-canon-tools-in-their-canonical-place' {
  if (-not $environmentPolicy.agents.Contains('t-where')) { Skip 'no tool of canon.json path.tools is installed here, or where.exe is missing' }
  $x = Invoke-SandboxLaunch 't-where' $NastyPath
  Assert ($x.meta.status -eq 'completed') "status=$($x.meta.status) exitCode=$($x.meta.exitCode) error=<$($x.meta.error)>"
  Assert (@($x.meta.environment.pathPrepended).Count -gt 0) 'run.json records no canonical directory put in front of PATH'
  $found = @([System.IO.File]::ReadAllLines((Join-Path $x.runDir 'stdout.log')) | Where-Object { $_ -match '^[A-Za-z]:\\' })
  $elsewhere = @()
  foreach ($tool in $canonTools.Keys) {
    # The first file named <tool>.<anything> that where.exe printed is the one a bare <tool> starts.
    $first = @($found | Where-Object { [System.IO.Path]::GetFileNameWithoutExtension($_) -ieq $tool }) | Select-Object -First 1
    $wantDir = Split-Path -Parent $canonTools[$tool]
    if (-not $first -or (Split-Path -Parent $first) -ine $wantDir) { $elsewhere += "$tool -> $(if ($first) { $first } else { 'not found' }) (canon: $($canonTools[$tool]))" }
  }
  Assert ($elsewhere.Count -eq 0) "inside an agent these resolve outside their canonical directory: $($elsewhere -join '; ')"
  "inside an agent, each of the $($canonTools.Count) installed canon tools ($(@($canonTools.Keys) -join ', ')) is found first in its canonical directory"
}
Set-SandboxPolicy (New-StandardPolicy)

Test-Case 'reconcile-records-a-run-whose-processes-are-gone' {
  $r = Invoke-Ctl $Sandbox @('launch', 't-slow', $ProjectDir, $NastyPath)
  Assert ($r.exitCode -eq 0 -and $r.json.runDir) "launch failed: <$(Short $r.stdout)> <$(Short $r.stderr)>"
  $m = Wait-RunState $r.json.runDir { param($x) $x.status -eq 'running' -and $x.processId } 8
  if (-not $m -or $m.status -ne 'running' -or -not $m.processId) { Stop-SandboxRun $r.json.runDir; throw "run never reached status=running with a process id (status=$($m.status))" }
  Stop-SandboxProcess $m.runnerPid; Stop-SandboxProcess $m.processId
  $deadline = (Get-Date).AddSeconds(8)
  while (((Test-Alive $m.runnerPid) -or (Test-Alive $m.processId)) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 150 }
  Assert (-not (Test-Alive $m.runnerPid) -and -not (Test-Alive $m.processId)) 'could not end the runner and the agent'
  $stale = Read-RunMeta $r.json.runDir
  Assert ($stale.status -eq 'running') "premise: with its runner killed the record should still say running; it says $($stale.status)"
  $rec = Invoke-Ctl $Sandbox @('reconcile')
  Assert ($rec.exitCode -eq 0 -and $rec.json.ok -eq $true -and @($rec.json.reconciled) -contains $r.json.runId) "reconcile: exit=$($rec.exitCode) reconciled=<$(@($rec.json.reconciled) -join ', ')> stderr=<$(Short $rec.stderr)>"
  $after = Read-RunMeta $r.json.runDir
  Assert ($after.status -eq 'runner-lost' -and $after.failureKind -eq 'runner-lost' -and $after.error -and $after.completedAt) "run.json status=$($after.status) failureKind=$($after.failureKind) error=<$($after.error)>"
  $again = Invoke-Ctl $Sandbox @('reconcile')
  Assert ($again.exitCode -eq 0 -and @($again.json.reconciled).Count -eq 0) "a second reconcile recorded something again: <$(@($again.json.reconciled) -join ', ')>"
  "record said running with nothing behind it; reconcile recorded runner-lost (<$(Short $after.error 90)>); a second reconcile changes nothing"
}

foreach ($marking in 'utf-8-byte-order-mark', 'utf-16') {
  Test-Case "reconcile-rewrites-a-run-record-written-as-$marking" {
    if (-not $NodeExe) { Skip 'node is not installed: the reader this is for cannot be run' }
    $x = Invoke-SandboxLaunch 't-arg' $NastyPath
    $path = Join-Path $x.runDir 'run.json'
    $original = [System.IO.File]::ReadAllBytes($path)
    $marked = if ($marking -eq 'utf-16') { [byte[]]@(0xFF, 0xFE) + [System.Text.UnicodeEncoding]::new($false, $false).GetBytes($Utf8.GetString($original)) } else { [byte[]]@(0xEF, 0xBB, 0xBF) + $original }
    [System.IO.File]::WriteAllBytes($path, [byte[]]$marked)
    Assert (-not (Test-NodeReads $path)) 'premise: JSON.parse should not be able to read the marked record'
    $rec = Invoke-Ctl $Sandbox @('reconcile')
    Assert ($rec.exitCode -eq 0 -and @($rec.json.repaired) -contains $x.launch.runId) "reconcile did not report the repair: exit=$($rec.exitCode) stdout=<$(Short $rec.stdout 300)> stderr=<$(Short $rec.stderr)>"
    $now = [System.IO.File]::ReadAllBytes($path)
    Assert ((Get-Sha $now) -eq (Get-Sha $original)) "the rewritten record is not the runner's text as plain UTF-8 ($($now.Length) bytes; the runner wrote $($original.Length))"
    Assert (Test-NodeReads $path) 'JSON.parse still cannot read the record after reconcile'
    $again = Invoke-Ctl $Sandbox @('reconcile')
    Assert (@($again.json.repaired).Count -eq 0) 'a second reconcile rewrote it again'
    "JSON.parse failed on the marked record ($($marked.Length) bytes) and reads it after reconcile; it is byte for byte what the runner wrote ($($now.Length) bytes)"
  }
}
Test-Case 'status-rewrites-a-marked-run-record-it-is-asked-about' {
  if (-not $NodeExe) { Skip 'node is not installed: the reader this is for cannot be run' }
  $x = Invoke-SandboxLaunch 't-arg' $NastyPath
  $path = Join-Path $x.runDir 'run.json'
  $original = [System.IO.File]::ReadAllBytes($path)
  [System.IO.File]::WriteAllBytes($path, [byte[]]([byte[]]@(0xFF, 0xFE) + [System.Text.UnicodeEncoding]::new($false, $false).GetBytes($Utf8.GetString($original))))
  $s = Invoke-Ctl $Sandbox @('status', '-RunId', $x.launch.runId)
  Assert ($s.exitCode -eq 0 -and $s.json.status -eq 'completed') "status could not read the record: exit=$($s.exitCode) stderr=<$(Short $s.stderr)>"
  Assert ((Test-NodeReads $path) -and (Get-Sha ([System.IO.File]::ReadAllBytes($path))) -eq (Get-Sha $original)) 'after status the record is still not what the runner wrote'
  "status answered (completed) and left the record as plain UTF-8, byte for byte what the runner wrote"
}
Test-Case 'reconcile-names-a-run-record-it-cannot-read' {
  $id = 'crafted-unreadable-record'
  $dir = Join-Path $SandboxRuns $id
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $junk = $Utf8.GetBytes('{ "runId": "crafted-unreadable-record", "status": ')
  [System.IO.File]::WriteAllBytes((Join-Path $dir 'run.json'), $junk)
  try {
    $rec = Invoke-Ctl $Sandbox @('reconcile')
    $named = @(@($rec.json.unreadable) | Where-Object { $_.runId -eq $id })
    Assert ($rec.exitCode -eq 1 -and $rec.json -and $rec.json.ok -eq $false) "exit=$($rec.exitCode) ok=$($rec.json.ok): a record nobody can read must not pass as ok"
    Assert ($named.Count -eq 1 -and $named[0].error) "unreadable=<$(Short (ConvertTo-Json -InputObject @($rec.json.unreadable) -Compress -Depth 4) 300)>"
    Assert ((Get-Sha ([System.IO.File]::ReadAllBytes((Join-Path $dir 'run.json')))) -eq (Get-Sha $junk)) 'the unreadable record was changed'
    $l = Invoke-Ctl $Sandbox @('launch', 't-arg', $ProjectDir, $NastyPath)
    Assert ($l.exitCode -eq 0 -and $l.json.runDir) "a launch was refused because of another run's record: <$(Short $l.stderr)>"
    $final = Wait-SandboxRun $l.json.runDir 45
    Assert ($final.status -eq 'completed') "status=$($final.status)"
    Assert ((@($l.json.warnings) -join ' ') -match [regex]::Escape($id)) "the launch did not warn about the unreadable record: <$(Short (@($l.json.warnings) -join ' | ') 300)>"
    "reconcile: exit=1, ok=false, names the run (<$(Short $named[0].error 110)>), leaves its file alone; a launch still works and warns"
  } finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
}

Test-Case 'register-lane-records-arguments-of-the-callers-own-as-such' {
  Assert (Test-Path -LiteralPath $LanePath -PathType Leaf) 'register-lane.ps1 is missing from the toolkit'
  $argsFile = Join-Path $PromptDir 'lane-args.json'
  [System.IO.File]::WriteAllText($argsFile, (ConvertTo-Json -InputObject @(@($WrapperHostArgs) + @($FixtureScript, 'hello lane')) -Compress), $Utf8)
  $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($LanePath, '-Agent', 'agy', '-DisplayName', 'suite lane', '-ProjectDir', $ProjectDir, '-Executable', $PwshExe, '-ArgsJson', $argsFile, '-RunsRoot', $SandboxRuns, '-Detached')) 60000
  $j = $null
  try { $j = $r.stdout | ConvertFrom-Json } catch { }
  Assert ($r.exitCode -eq 0 -and $j -and $j.launched -eq $true -and $j.runDir) "register-lane failed: exit=$($r.exitCode) stdout=<$(Short $r.stdout)> stderr=<$(Short $r.stderr)>"
  $m = Wait-SandboxRun $j.runDir 45
  Assert ($m.status -eq 'completed' -and $m.exitCode -eq 0) "status=$($m.status) exitCode=$($m.exitCode) error=<$($m.error)>"
  Assert ($m.provider -eq 'google' -and $m.route -eq 'agy-cli') "recorded route: $($m.provider)/$($m.route)"
  Assert ($m.launchForm -eq 'caller-arguments' -and ([string]$m.canonNote) -match 'supplied by the caller' -and ([string]$m.canonNote).Contains([string]$m.model)) "launchForm=<$($m.launchForm)> canonNote=<$($m.canonNote)>"
  "completed, exit 0, google/agy-cli; launchForm=caller-arguments and the record says so: <$(Short $m.canonNote 150)>"
}
Test-Case 'register-lane-attach-records-the-real-exit-code' {
  Assert (Test-Path -LiteralPath $LanePath -PathType Leaf) 'register-lane.ps1 is missing from the toolkit'
  # A process started the way a person starts a CLI by hand; it ends with exit code 3 some seconds from now.
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $PwshExe; $psi.UseShellExecute = $true; $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden; $psi.WorkingDirectory = $ProjectDir
  foreach ($a in (@($WrapperHostArgs) + @($FixtureScript, '-SleepMs', '8000', '-ExitCode', '3', 'by hand'))) { [void]$psi.ArgumentList.Add($a) }
  $p = [System.Diagnostics.Process]::Start($psi)
  try {
    $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($LanePath, '-AttachPid', "$($p.Id)", '-Agent', 't-attach', '-ProjectDir', $ProjectDir, '-RunsRoot', $SandboxRuns)) 60000
    $j = $null
    try { $j = $r.stdout | ConvertFrom-Json } catch { }
    Assert ($r.exitCode -eq 0 -and $j -and $j.registered -eq $true -and $j.runDir) "register-lane failed: exit=$($r.exitCode) stdout=<$(Short $r.stdout)> stderr=<$(Short $r.stderr)>"
    $born = Read-RunMeta $j.runDir
    Assert ($born -and $born.processId -eq $p.Id -and $born.processStartTicks) "the record at birth: processId=<$($born.processId)> processStartTicks=<$($born.processStartTicks)>"
    $m = Wait-SandboxRun $j.runDir 45
    Assert ($m.status -eq 'failed' -and $m.exitCode -eq 3 -and $m.failureKind -eq 'exit-code') "status=$($m.status) exitCode=<$($m.exitCode)> failureKind=<$($m.failureKind)> error=<$($m.error)>"
    "attached to process $($p.Id) while it ran; when it ended the record says failed, exit code 3 (<$(Short $m.error 90)>)"
  } finally {
    try { if (-not $p.HasExited) { $p.Kill($true) } } catch { }
    $p.Dispose()
  }
}

# ============================================================================================== host gate
foreach ($cmd in 'status', 'validate') {
  Test-Case "windows-powershell-5.1-fails-fast-on-$cmd" {
    if (-not (Test-Path -LiteralPath $Ps51 -PathType Leaf)) { Skip 'Windows PowerShell 5.1 is not installed' }
    $ctlArgs = if ($cmd -eq 'status') { if (-not $script:CompletedRunId) { Skip 'no completed sandbox run to query' }; @('status', '-RunId', $script:CompletedRunId) } else { @('validate') }
    $r = Invoke-Ctl $Sandbox $ctlArgs 20000 $Ps51
    Assert (-not $r.timedOut) "agentctl $cmd under Windows PowerShell 5.1 did not return within 20 s (killed)"
    Assert ($r.exitCode -ne 0) "exit code 0 under an unsupported host; stdout=<$(Short $r.stdout 120)>"
    Assert ($r.stderr -match 'pwsh') "no clear message naming pwsh: stderr=<$(Short $r.stderr)>"
    "returned in $($r.ms) ms with exit=$($r.exitCode): $(Short $r.stderr 150)"
  }
}

# ============================================================================================== shared library units
Test-Case 'unit-command-line-prediction-matches-child' {
  if (-not $HasLib) { throw 'agentops-lib.ps1 is missing: launch construction has no command-line length model' }
  $cases = @(
    @('plain'),
    @('two words', 'C:\dir with space\', 'say "hi" now'),
    @('tail\\', 'a\"b', '', 'quote runs "" and \\" end\\'),
    @($Nasty)
  )
  foreach ($payload in $cases) {
    $argv = @($WrapperHostArgs) + @($FixtureScript) + @($payload)
    $predicted = Get-AgentOpsCommandLine $PwshExe $argv
    $r = Invoke-Capped $PwshExe $argv 30000
    $facts = Get-FactsFromText $r.stdout
    Assert ($null -ne $facts) "no FACTS from fixture: <$(Short $r.stderr)>"
    Assert ($facts.commandLineChars -eq $predicted.Length -and $facts.commandLineSha256 -eq (Get-TextSha $predicted)) "predicted $($predicted.Length) chars, child saw $($facts.commandLineChars)"
  }
  "predicted command line equals the child's GetCommandLine for $($cases.Count) argument sets (length and sha256)"
}
Test-Case 'unit-command-line-limit-boundary' {
  if (-not $HasLib) { throw 'agentops-lib.ps1 is missing: no measured command-line limit is enforced' }
  $limit = $script:AgentOpsMaxCommandLineChars
  $base = (Get-AgentOpsCommandLine $PwshExe (@($WrapperHostArgs) + @($FixtureScript, 'a'))).Length
  $n = 1 + ($limit - $base)
  $atLimit = @($WrapperHostArgs) + @($FixtureScript, ('a' * $n))
  Assert ((Get-AgentOpsCommandLine $PwshExe $atLimit).Length -eq $limit) 'test arithmetic is off'
  $ok = Invoke-Capped $PwshExe $atLimit 30000
  $facts = Get-FactsFromText $ok.stdout
  Assert ($ok.started -and $null -ne $facts -and $facts.commandLineChars -eq $limit -and @($facts.args)[0].chars -eq $n) "a $limit-char command line did not start intact: started=$($ok.started) error=<$($ok.error)>"
  $over = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($FixtureScript, ('a' * ($n + 1)))) 30000
  Assert (-not $over.started) "a $($limit + 1)-char command line started; the limit constant is wrong"
  "$limit chars starts and arrives intact; $($limit + 1) chars is refused by Windows: <$(Short $over.error 110)>"
}
Test-Case 'unit-json-reader-keeps-strings-exact' {
  if (-not $HasLib) { throw 'agentops-lib.ps1 is missing: no exact JSON reader' }
  $path = Join-Path $PromptDir 'exact.json'
  [System.IO.File]::WriteAllText($path, '{ "when": "2026-12-01T03:48:16+02:00", "n": 5, "list": ["2026-12-01", "007", "x"], "empty": [], "none": null }', $Utf8)
  $j = Read-AgentOpsJson $path
  Assert ($j['when'] -is [string] -and $j['when'] -ceq '2026-12-01T03:48:16+02:00') "date-like string was converted to $($j['when'].GetType().Name)"
  Assert ($j['list'] -is [array] -and $j['list'].Count -eq 3 -and $j['list'][0] -ceq '2026-12-01' -and $j['empty'] -is [array] -and $j['empty'].Count -eq 0 -and $null -eq $j['none']) 'arrays/null not preserved'
  [System.IO.File]::WriteAllText($path, '["2026-12-01T03:48:16+02:00", "b"]', $Utf8)
  $a = Read-AgentOpsStringArray $path
  Assert ($a.Count -eq 2 -and $a[0] -ceq '2026-12-01T03:48:16+02:00') 'string array not exact'
  [System.IO.File]::WriteAllText($path, '["a", 5]', $Utf8)
  $threw = $false; try { [void](Read-AgentOpsStringArray $path) } catch { $threw = $true }
  Assert $threw 'a non-string argv element was accepted'
  [System.IO.File]::WriteAllText($path, '{ "a": 1, "a": 2 }', $Utf8)
  $threw = $false; try { [void](Read-AgentOpsJson $path) } catch { $threw = $true }
  Assert $threw 'a duplicate JSON key was accepted'
  'date-like strings stay strings; arrays and null preserved; non-string argv and duplicate keys rejected'
}

# ============================================================================================== measured facts
Fact-Case 'fact-pwsh-file-splits-dash-colon-arguments' {
  if (-not $NodeCmd) { Skip 'node is not on PATH' }
  $out = @()
  foreach ($sent in @('--print=a: b', '-c:value', ([char]0x2014 + 'x: y'), '- [ ] task: one', 'plain: colon')) {
    $r = Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($ShimAnalog, $sent)) 30000
    $f = Get-FactsFromText $r.stdout
    $shown = $sent.Replace([string][char]0x2014, '<U+2014>')
    $out += "<$shown> sent as 1 argument -> received $($f.argc)"
  }
  $out -join '; '
}
Fact-Case 'fact-stdin-through-a-powershell-shim-is-not-byte-exact' {
  if (-not $NodeCmd) { Skip 'node is not on PATH' }
  $out = @()
  $cases = [ordered]@{ 'ASCII, LF lines' = "line one`nline two`n"; 'ASCII, no final newline' = 'single line'; 'non-ASCII' = ($uni + "`n") }
  foreach ($k in $cases.Keys) {
    $bytes = $Utf8.GetBytes($cases[$k])
    $viaShim = Get-FactsFromText (Invoke-Capped $PwshExe (@($WrapperHostArgs) + @($ShimAnalog, '--read-stdin')) 30000 $bytes).stdout
    $direct = Get-FactsFromText (Invoke-Capped $NodeExe @($EchoJs, '--read-stdin') 30000 $bytes).stdout
    $out += "$k`: sent $($bytes.Length) bytes -> direct node.exe $($direct.stdin.bytes) (exact=$($direct.stdin.sha256 -eq (Get-Sha $bytes))), via pwsh -File shim $($viaShim.stdin.bytes) (exact=$($viaShim.stdin.sha256 -eq (Get-Sha $bytes)))"
  }
  $out -join '; '
}
Fact-Case 'fact-start-process-argumentlist-does-not-quote' {
  if ($PlainSandboxPath) { Skip 'needs a sandbox path that contains spaces' }
  $p = Start-Process -FilePath $PwshExe -ArgumentList (@($WrapperHostArgs) + @($FixtureScript)) -WindowStyle Hidden -PassThru
  if (-not $p.WaitForExit(30000)) { try { $p.Kill($true) } catch { } }
  $code = $p.ExitCode; $p.Dispose()
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $PwshExe; $psi.UseShellExecute = $true; $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  foreach ($a in (@($WrapperHostArgs) + @($FixtureScript))) { [void]$psi.ArgumentList.Add($a) }
  $q = [System.Diagnostics.Process]::Start($psi)
  if (-not $q.WaitForExit(30000)) { try { $q.Kill($true) } catch { } }
  $code2 = $q.ExitCode; $q.Dispose()
  "script path with spaces: Start-Process -ArgumentList <array> -> pwsh exit $code (path split); ProcessStartInfo.ArgumentList with UseShellExecute -> exit $code2"
}

# ============================================================================================== the real toolkit
Test-Case 'real-validate' {
  $r = Invoke-Ctl $ToolkitRoot @('validate')
  Assert ($r.exitCode -eq 0 -and $r.json -and $r.json.ok -eq $true) "exit=$($r.exitCode) problems=<$(Short (@($r.json.problems) -join ' | ') 600)> stderr=<$(Short $r.stderr)>"
  "ok=true, problems=$(@($r.json.problems).Count)"
}
$realPolicies = $null
try { $realPolicies = [System.IO.File]::ReadAllText((Join-Path $ToolkitRoot 'policies.json')) | ConvertFrom-Json } catch { }
$realAgents = @()
if ($realPolicies) { $realAgents = @($realPolicies.agents.PSObject.Properties | Where-Object { -not $_.Value.testOnly } | ForEach-Object Name) }
foreach ($agentName in $realAgents) {
  Test-Case "real-dry-run-$agentName" {
    $before = @(Get-ChildItem -LiteralPath (Join-Path $ToolkitRoot 'runs') -Directory -ErrorAction SilentlyContinue).Count
    $r = Invoke-Ctl $ToolkitRoot @('dry-run', $agentName, $ProjectDir, $NastyPath)
    Assert ($r.exitCode -eq 0) "exit=$($r.exitCode) stderr=<$(Short $r.stderr 300)>"
    Assert ($r.stdout -cmatch '^[\x00-\x7F]*$') 'dry-run stdout is not pure ASCII (non-ASCII text depends on the console code page)'
    $j = $r.json
    Assert ($null -ne $j) "dry-run stdout is not JSON: <$(Short $r.stdout)>"
    Assert (@(Get-ChildItem -LiteralPath (Join-Path $ToolkitRoot 'runs') -Directory -ErrorAction SilentlyContinue).Count -eq $before) 'dry-run created a run directory'
    Assert ($j.executable -and [System.IO.Path]::IsPathRooted([string]$j.executable) -and (Test-Path -LiteralPath $j.executable -PathType Leaf)) "executable is not an existing absolute path: <$($j.executable)>"
    $t = [string]$j.promptTransport
    Assert ($t -in 'prompt-file', 'single-argument', 'stdin') "dry-run does not state a supported promptTransport (got <$t>)"
    $argv = @($j.args)
    $leaks = @($argv | Where-Object { ([string]$_).Contains('Fixture brief') })
    Assert ($leaks.Count -eq 0) 'the prompt text itself is printed inside the dry-run argv'
    switch ($t) {
      'prompt-file' {
        $fileArgs = @($argv | Where-Object { ([string]$_) -match '\\prompt\.txt$' })
        Assert ($fileArgs.Count -eq 1 -and [System.IO.Path]::IsPathRooted([string]$fileArgs[0])) "expected exactly one absolute ...\prompt.txt argument, found $($fileArgs.Count)"
        Assert ($j.stdin -eq 'inherited') "stdin=<$($j.stdin)>"
      }
      'single-argument' {
        Assert ($j.promptArgIndex -ge 0 -and $j.promptArgIndex -lt $argv.Count -and ([string]$argv[$j.promptArgIndex]).Contains('<PROMPT')) "promptArgIndex=$($j.promptArgIndex) does not point at the prompt argument"
        Assert ($j.commandLine.chars -gt 0 -and $j.commandLine.chars -le $j.commandLine.limit) "commandLine chars=$($j.commandLine.chars) limit=$($j.commandLine.limit)"
        Assert ($j.stdin -eq 'inherited') "stdin=<$($j.stdin)>"
      }
      'stdin' {
        Assert ($j.stdin -eq 'prompt' -and $j.promptArgIndex -eq -1) "stdin=<$($j.stdin)> promptArgIndex=$($j.promptArgIndex)"
      }
    }
    if ($j.wrapper -eq 'powershell-file') {
      Assert ((@($argv[0..3]) -join ' ') -ceq ($WrapperHostArgs -join ' ') -and ([string]$argv[4]) -match '^[A-Za-z]:\\.+\.ps1$') "wrapper argv does not start with $($WrapperHostArgs -join ' ') <absolute .ps1>"
    }
    Assert ($j.prompt.sha256 -eq $NastySha -and $j.prompt.chars -eq $Nasty.Length) "prompt facts wrong: chars=$($j.prompt.chars) sha256=$($j.prompt.sha256)"
    "transport=$t stdin=$($j.stdin) exe=$(Split-Path -Leaf $j.executable) argv=[$(Short ($argv -join ' | ') 330)]"
  }
}
Test-Case 'real-dry-run-warns-beyond-proven-argument-size' {
  # Structural: for every real agent that takes the brief as an argument and has a proven size on record, a brief one
  # character longer must still be accepted (it fits Windows) and must carry a warning that says it is unproven.
  $registry = [System.IO.File]::ReadAllText((Join-Path $ToolkitRoot 'tool-registry.json')) | ConvertFrom-Json
  $checked = @()
  foreach ($agentName in $realAgents) {
    if ($realPolicies.agents.$agentName.promptTransport -ne 'single-argument') { continue }
    $proven = $registry.tools.$agentName.prompt.largestPromptProvenEndToEnd
    if (-not $proven -or -not $proven.chars) { continue }
    $r = Invoke-Ctl $ToolkitRoot @('dry-run', $agentName, $ProjectDir, (New-PromptFile "beyond-$agentName.md" ('# b ' + ('x' * ([int]$proven.chars - 3)))))
    Assert ($r.exitCode -eq 0 -and $r.json) "$agentName dry-run failed: <$(Short $r.stderr)>"
    Assert ((@($r.json.warnings) -join ' ') -match 'not measured for this CLI') "$agentName`: no warning for a $([int]$proven.chars + 1)-char brief (proven: $($proven.chars)); warnings=<$(@($r.json.warnings) -join ' | ')>"
    $at = Invoke-Ctl $ToolkitRoot @('dry-run', $agentName, $ProjectDir, (New-PromptFile "at-$agentName.md" ('# b ' + ('x' * ([int]$proven.chars - 4)))))
    Assert (@($at.json.warnings).Count -eq 0) "$agentName`: warned at the proven size itself"
    $checked += "$agentName>$($proven.chars)"
  }
  if (-not $checked.Count) { Skip 'no single-argument agent with a proven size on record' }
  "warning present one character beyond the proven size, absent at it: $($checked -join ', ')"
}
Test-Case 'real-probe-versions-and-help-captures' {
  $r = Invoke-Ctl $ToolkitRoot @('probe') 240000
  Assert ($null -ne $r.json) "probe did not print JSON: exit=$($r.exitCode) stderr=<$(Short $r.stderr)>"
  $bad = @($r.json.tools.PSObject.Properties | Where-Object { -not $_.Value.ok } | ForEach-Object { "$($_.Name): $(Short (@($_.Value.problems) -join ' / ') 200)" })
  Assert ($r.exitCode -eq 0 -and $r.json.ok -eq $true) "installed CLIs differ from the registry: $($bad -join ' ; ')"
  "ok=true: " + (@($r.json.tools.PSObject.Properties | ForEach-Object { "$($_.Name) $($_.Value.version.actual)" }) -join ', ')
}
if ($RealLaunch) {
  Test-Case 'real-launch-agentops-test' {
    $brief = Join-Path $ToolkitRoot 'briefs\local-runner-test.md'
    $r = Invoke-Ctl $ToolkitRoot @('launch', 'agentops-test', $ToolkitRoot, $brief)
    Assert ($r.exitCode -eq 0 -and $r.json.runDir) "launch failed: <$(Short $r.stdout)> <$(Short $r.stderr)>"
    $deadline = (Get-Date).AddSeconds(45); $m = $null
    do { Start-Sleep -Milliseconds 300; $m = Read-RunMeta $r.json.runDir } while ((-not $m -or $m.status -in 'created', 'starting', 'running') -and (Get-Date) -lt $deadline)
    Assert ($m -and $m.status -eq 'completed' -and $m.exitCode -eq 0) "status=$($m.status) exitCode=$($m.exitCode) error=$($m.error)"
    $out = [System.IO.File]::ReadAllText((Join-Path $r.json.runDir 'stdout.log'), $Utf8)
    Assert ($out.Contains('agentops runner test ok')) "stdout.log: <$(Short $out)>"
    $want = [System.IO.File]::ReadAllText($brief, $Utf8).Length
    Assert ($out -match "prompt chars: $want\b") "the test agent did not report the brief's $want chars: <$(Short $out)>"
    "run=$($r.json.runId) status=completed exitCode=0 stdout=<$(Short $out 160)>"
  }
}

# ============================================================================================== hygiene + summary
$left = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($SandboxParent) })
if ($left.Count) {
  foreach ($l in $left) { try { (Get-Process -Id $l.ProcessId).Kill($true) } catch { } }
  Add-Result 'no-sandbox-process-left-running' 'FAIL' "killed leftover process(es): $(@($left | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')"
} else { Add-Result 'no-sandbox-process-left-running' 'PASS' 'no process references the sandbox' }
if (-not $KeepSandbox) { try { Remove-Item -LiteralPath $SandboxParent -Recurse -Force } catch { Write-Host "note: could not remove sandbox: $($_.Exception.Message)" } }

$counts = [ordered]@{}
foreach ($o in 'PASS', 'FAIL', 'SKIP', 'FACT') { $counts[$o] = @($script:Results | Where-Object outcome -eq $o).Count }
Write-Host ''
Write-Host ("SUMMARY pass={0} fail={1} skip={2} facts={3} toolkit={4}" -f $counts.PASS, $counts.FAIL, $counts.SKIP, $counts.FACT, $ToolkitRoot)
if ($counts.FAIL -gt 0) { Write-Host ('FAILED: ' + (@($script:Results | Where-Object outcome -eq 'FAIL' | ForEach-Object id) -join ', ')); exit 1 }
exit 0
