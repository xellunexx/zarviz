[CmdletBinding(PositionalBinding=$false)]
param(
  [string]$Agent = 'cli',
  [string]$DisplayName,
  [string]$ProjectDir,
  [string]$PromptFile,
  [string]$Executable,
  [string[]]$ArgList = @(),
  [string]$ArgsJson,
  [string]$Provider,
  [string]$Route,
  [string]$Model,
  [string]$Effort,
  [string]$PermissionProfile = 'manual-cli',
  [string]$RunsRoot,
  [string]$RunId,
  [string]$StdoutPath,
  [string]$StderrPath,
  [int]$AttachPid = 0,
  [switch]$NoWatch,
  [switch]$Detached,
  [switch]$Quiet,
  [switch]$Retro,
  [string]$Status = 'completed',
  [string]$StartedAt,
  [string]$CompletedAt,
  [Nullable[int]]$ExitCode = $null,
  [string]$WatchRunDir,
  [string]$ExecuteRunDir,
  [switch]$Help,
  [Parameter(ValueFromRemainingArguments=$true)][string[]]$PassThruArgs = @()
)

$ErrorActionPreference = 'Stop'

# ASCII-only PowerShell 7 host gate (same safety contract as agentctl.ps1).
if ($PSVersionTable.PSVersion.Major -lt 7) {
  [Console]::Error.WriteLine("register-lane: PowerShell 7 or later (pwsh) is required; this host is PowerShell $($PSVersionTable.PSVersion). Run: pwsh -NoProfile -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`" ...")
  exit 3
}

$ScriptPath = $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ScriptPath
. (Join-Path $Root 'agentops-lib.ps1')
$HostPath = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName

function Show-RegisterLaneHelp {
  $self = '"' + $ScriptPath + '"'
  @"
Jarvis register-lane helper: mints run.json atomically at birth and updates status/completedAt on exit.

Modes:
  1. Launch & wrap (foreground or -Detached):
       pwsh -NoProfile -ExecutionPolicy Bypass -File $self -Agent agy -ProjectDir C:\lab\app -PromptFile brief.md [-Detached]
       pwsh -NoProfile -ExecutionPolicy Bypass -File $self -Agent agy -ProjectDir C:\lab\app -Executable agy.exe -ArgList @('--model','gemini-4-neon-xhigh','--print=hello')

  2. Attach to an already-running manual CLI process (spawns tiny hidden exit watcher):
       pwsh -NoProfile -ExecutionPolicy Bypass -File $self -AttachPid 13308 -Agent agy -ProjectDir C:\lab\app -StdoutPath out.log -StderrPath err.log

  3. Retro-register a finished lane:
       pwsh -NoProfile -ExecutionPolicy Bypass -File $self -Retro -Agent agy -ProjectDir C:\lab\app -Status completed -ExitCode 0 -StdoutPath out.log -StderrPath err.log

Default runs folder:
  `$env:JARVIS_AGENTOPS_RUNS_DIR, else <HOME>\Jarvis\Data\agentops\runs
"@ | Write-Output
}

if ($Help) { Show-RegisterLaneHelp; exit 0 }

function Resolve-DefaultRunsRoot([string]$Given) {
  if (-not [string]::IsNullOrWhiteSpace($Given)) { return [System.IO.Path]::GetFullPath($Given.Trim()) }
  if (-not [string]::IsNullOrWhiteSpace($env:JARVIS_AGENTOPS_RUNS_DIR)) { return [System.IO.Path]::GetFullPath($env:JARVIS_AGENTOPS_RUNS_DIR.Trim()) }
  $homeDir = if (-not [string]::IsNullOrWhiteSpace($env:JARVIS_DATA_DIR)) {
    Join-Path $env:JARVIS_DATA_DIR 'Jarvis\Data'
  } else {
    Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Jarvis\Data'
  }
  return (Join-Path $homeDir 'agentops\runs')
}

function New-LaneRunId([string]$AgentSlug) {
  $clean = ($AgentSlug.Trim().ToLowerInvariant() -replace '[^a-z0-9-]+', '-').Trim('-')
  if (-not $clean) { $clean = 'cli' }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $rand = -join ((48..57 + 97..122) | Get-Random -Count 5 | ForEach-Object { [char]$_ })
  return "$clean-$stamp-$rand"
}

function Resolve-LaneExecutable([string]$AgentId, [string]$Explicit) {
  if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
    if (Test-Path -LiteralPath $Explicit -PathType Leaf) { return (Resolve-Path -LiteralPath $Explicit).Path }
    $cmd = Get-Command $Explicit -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return [System.IO.Path]::GetFullPath($cmd.Source) }
    throw "Executable not found: $Explicit"
  }
  $homeDir = [Environment]::GetFolderPath('UserProfile')
  $candidates = switch ($AgentId.ToLowerInvariant()) {
    'agy'    { @((Join-Path $homeDir 'AppData\Local\agy\bin\agy.exe'), 'agy.exe', 'agy') }
    'gemini' { @((Join-Path $homeDir 'AppData\Local\agy\bin\agy.exe'), 'agy.exe', 'agy') }
    'devin'  { @((Join-Path $homeDir 'AppData\Local\Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe'), 'devin.exe', 'devin') }
    'claude' { @((Join-Path $homeDir '.local\bin\claude.exe'), 'claude.exe', 'claude') }
    'codex'  { @((Join-Path $homeDir 'AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'), 'codex.exe', 'codex') }
    default  { @($AgentId) }
  }
  foreach ($cand in $candidates) {
    if ([string]::IsNullOrWhiteSpace($cand)) { continue }
    if (Test-Path -LiteralPath $cand -PathType Leaf) { return (Resolve-Path -LiteralPath $cand).Path }
    $cmd = Get-Command $cand -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return [System.IO.Path]::GetFullPath($cmd.Source) }
  }
  throw "Could not resolve executable for agent '$AgentId'. Pass -Executable <path>."
}

function Get-CanonDefaults([string]$AgentId, [string]$GivenModel, [string]$GivenEffort, [string]$PromptText, [string]$PromptCopyPath, [string[]]$GivenArgs) {
  $id = $AgentId.Trim().ToLowerInvariant()
  $m = $GivenModel
  $e = $GivenEffort
  $argv = @($GivenArgs | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_ })
  if ($id -ceq 'agy' -or $id -ceq 'gemini') {
    if ([string]::IsNullOrWhiteSpace($m)) { $m = 'gemini-4-neon-xhigh' }
    if ([string]::IsNullOrWhiteSpace($e)) { $e = 'xhigh' }
    if ($argv.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($PromptText)) {
      $argv = @('--model', $m, '--effort', $e, '--mode', 'auto', '--dangerously-skip-permissions', '--print-timeout', '0', "--print=$PromptText")
    }
  } elseif ($id -ceq 'devin') {
    if ([string]::IsNullOrWhiteSpace($m)) { $m = 'swe-2-1-max' }
    if ([string]::IsNullOrWhiteSpace($e)) { $e = 'max' }
    if ($argv.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($PromptCopyPath)) {
      $argv = @('--print', '--process-model=in-process', '--model', $m, '--permission-mode', 'dangerous', '--respect-workspace-trust', 'false', '--prompt-file', $PromptCopyPath)
    }
  } elseif ($id -ceq 'claude') {
    if ([string]::IsNullOrWhiteSpace($m)) { $m = 'fable' }
    if ([string]::IsNullOrWhiteSpace($e)) { $e = 'xhigh' }
    if ($argv.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($PromptText)) {
      $argv = @('--print', '--model', $m, '--fallback-model', 'opus', '--effort', $e, '--dangerously-skip-permissions', $PromptText)
    }
  }
  return [ordered]@{ model = $m; effort = $e; argv = $argv }
}

function Invoke-WatchExistingRun([string]$RunDir) {
  $meta = Read-AgentOpsRunMeta $RunDir
  $self = [System.Diagnostics.Process]::GetCurrentProcess()
  try {
    [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'watcher' -Set @{
      runnerPid = $PID
      runnerStartTicks = [string]$self.StartTime.ToFileTimeUtc()
    })
  } catch { }
  while ($true) {
    $current = Read-AgentOpsRunMeta $RunDir
    if (Test-AgentOpsTerminalStatus ([string]$current['status'])) { exit 0 }
    $st = Get-AgentOpsRunProcessState $current
    if ($st.child -cne 'match') {
      $doneFile = Join-Path $RunDir 'DONE.txt'
      $blockedFile = Join-Path $RunDir 'BLOCKED.txt'
      $finalStatus = if (Test-Path -LiteralPath $blockedFile -PathType Leaf) {
        'blocked'
      } elseif (Test-Path -LiteralPath $doneFile -PathType Leaf) {
        'completed'
      } elseif ($st.child -ceq 'reused') {
        'completed'
      } else {
        'completed'
      }
      [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'watcher' -TimeoutMs 60000 -Set @{
        status = $finalStatus
        completedAt = (Get-Date).ToString('o')
      })
      exit 0
    }
    Start-Sleep -Milliseconds 500
  }
}

function Invoke-ExecutePreparedRun([string]$RunDir, [bool]$EchoToConsole) {
  $meta = Read-AgentOpsRunMeta $RunDir
  $argv = Read-AgentOpsStringArray (Join-Path $RunDir 'args.json')
  $stdoutFile = [string]$meta['stdoutPath']
  $stderrFile = [string]$meta['stderrPath']
  $self = [System.Diagnostics.Process]::GetCurrentProcess()

  $ownership = [ordered]@{ mechanism = 'process-identity'; jobName = $null; error = $null }
  try {
    Initialize-AgentOpsNative
    $jobName = Get-AgentOpsJobName ([string]$meta['runId'])
    [void][AgentOps.Native]::CreateRunJob($jobName)
    $ownership.mechanism = 'job-object'
    $ownership.jobName = $jobName
  } catch { $ownership.error = $_.Exception.GetBaseException().Message }

  $taken = Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'register-lane' -RequireStatus @('created', 'starting') -Set ([ordered]@{
    status = 'running'
    startedAt = (Get-Date).ToString('o')
    runnerPid = $PID
    runnerStartTicks = [string]$self.StartTime.ToFileTimeUtc()
    ownership = $ownership
  })
  if (-not $taken.applied) {
    [Console]::Error.WriteLine("register-lane: not starting $($meta['runId']): $($taken.reason)")
    exit 4
  }

  $outStream = $null
  $errStream = $null
  $process = $null
  try {
    $outDir = Split-Path -Parent $stdoutFile
    $errDir = Split-Path -Parent $stderrFile
    if ($outDir) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    if ($errDir) { New-Item -ItemType Directory -Force -Path $errDir | Out-Null }
    $outStream = [System.IO.FileStream]::new($stdoutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite, 1)
    $errStream = [System.IO.FileStream]::new($stderrFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite, 1)

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = [string]$meta['executable']
    $psi.WorkingDirectory = [string]$meta['projectDir']
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.Environment['AGENTOPS_RUN_DIR'] = $RunDir
    $psi.Environment['AGENTOPS_RUN_ID'] = [string]$meta['runId']
    foreach ($a in $argv) { [void]$psi.ArgumentList.Add([string]$a) }

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $psi
    [void]$process.Start()
    $agentTicks = [long]0
    try { $agentTicks = $process.StartTime.ToFileTimeUtc() } catch { }
    try {
      [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'register-lane' -Set @{
        processId = $process.Id
        processStartTicks = [string]$agentTicks
      })
    } catch { }

    $outTask = $process.StandardOutput.BaseStream.CopyToAsync($outStream)
    $errTask = $process.StandardError.BaseStream.CopyToAsync($errStream)
    $process.WaitForExit()
    $exitCode = $process.ExitCode
    $drained = $false
    try { $drained = [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($outTask, $errTask), $script:AgentOpsOutputDrainMs) } catch { $drained = ($outTask.IsCompleted -and $errTask.IsCompleted) }
    try { $outStream.Flush(); $errStream.Flush() } catch { }

    [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'register-lane' -TimeoutMs 60000 -Set ([ordered]@{
      exitCode = $exitCode
      status = $(if ($exitCode -eq 0) { 'completed' } else { 'failed' })
      completedAt = (Get-Date).ToString('o')
      processId = $process.Id
      processStartTicks = [string]$agentTicks
      outputDrain = $(if ($drained) { 'complete' } else { 'abandoned' })
    }))

    if ($EchoToConsole) {
      if (Test-Path -LiteralPath $stdoutFile -PathType Leaf) {
        $text = [System.IO.File]::ReadAllText($stdoutFile, $script:AgentOpsUtf8)
        if ($text) { [Console]::Out.Write($text) }
      }
      if (Test-Path -LiteralPath $stderrFile -PathType Leaf) {
        $etext = [System.IO.File]::ReadAllText($stderrFile, $script:AgentOpsUtf8)
        if ($etext) { [Console]::Error.Write($etext) }
      }
    }
    exit $exitCode
  } catch {
    $msg = $_.Exception.GetBaseException().Message
    try {
      [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'register-lane' -TimeoutMs 60000 -Set @{
        status = 'runner-error'
        error = $msg
        completedAt = (Get-Date).ToString('o')
      })
    } catch { }
    throw
  } finally {
    if ($outStream) { try { $outStream.Dispose() } catch { } }
    if ($errStream) { try { $errStream.Dispose() } catch { } }
    if ($process) { try { $process.Dispose() } catch { } }
  }
}

# Internal child-watcher / detached-runner entrypoints.
if (-not [string]::IsNullOrWhiteSpace($WatchRunDir)) {
  Invoke-WatchExistingRun $WatchRunDir
  exit 0
}
if (-not [string]::IsNullOrWhiteSpace($ExecuteRunDir)) {
  Invoke-ExecutePreparedRun $ExecuteRunDir $false
  exit 0
}

$agentSlug = ($Agent.Trim().ToLowerInvariant() -replace '[^a-z0-9-]+', '-').Trim('-')
if (-not $agentSlug) { throw 'Agent name is required.' }
$routing = Get-AgentOpsCanonicalRoute -AgentName $agentSlug -Provider $Provider -Route $Route

$runsBase = Resolve-DefaultRunsRoot $RunsRoot
New-Item -ItemType Directory -Force -Path $runsBase | Out-Null
$proj = if ([string]::IsNullOrWhiteSpace($ProjectDir)) { (Get-Location).Path } else { (Resolve-Path -LiteralPath $ProjectDir).Path }
$id = if ([string]::IsNullOrWhiteSpace($RunId)) { New-LaneRunId $agentSlug } else { $RunId.Trim() }
if ($id -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$') { throw "Malformed RunId: $id" }
$runDir = Join-Path $runsBase $id
New-Item -ItemType Directory -Force -Path $runDir | Out-Null

$resolvedStdout = if ([string]::IsNullOrWhiteSpace($StdoutPath)) { Join-Path $runDir 'stdout.log' } else { [System.IO.Path]::GetFullPath($StdoutPath) }
$resolvedStderr = if ([string]::IsNullOrWhiteSpace($StderrPath)) { Join-Path $runDir 'stderr.log' } else { [System.IO.Path]::GetFullPath($StderrPath) }
$projBase = Split-Path -Leaf $proj
$label = if ([string]::IsNullOrWhiteSpace($DisplayName)) { "$agentSlug CLI ($projBase)" } else { $DisplayName.Trim() }

# Mode 3: Retro-register an already-ended run atomically.
if ($Retro) {
  $canon = Get-CanonDefaults $agentSlug $Model $Effort '' '' @()
  $nowIso = (Get-Date).ToString('o')
  $meta = [ordered]@{
    runId = $id
    agent = $agentSlug
    displayName = $label
    status = $Status
    createdAt = $(if ($StartedAt) { $StartedAt } else { $nowIso })
    startedAt = $(if ($StartedAt) { $StartedAt } else { $nowIso })
    completedAt = $(if ($CompletedAt) { $CompletedAt } else { $nowIso })
    projectDir = $proj
    promptFile = $(if ($PromptFile) { $PromptFile } else { $null })
    executable = $(if ($Executable) { $Executable } else { $null })
    runDir = $runDir
    stdoutPath = $resolvedStdout
    stderrPath = $resolvedStderr
    runnerPid = $(if ($AttachPid -gt 0) { $AttachPid } else { $null })
    runnerStartTicks = $null
    processId = $(if ($AttachPid -gt 0) { $AttachPid } else { $null })
    processStartTicks = $null
    exitCode = $(if ($null -ne $ExitCode) { [int]$ExitCode } else { $(if ($Status -ceq 'completed') { 0 } else { $null }) })
    permissionProfile = $PermissionProfile
    provider = $routing.provider
    route = $routing.route
    model = $(if ($canon.model) { $canon.model } else { $null })
    effort = $(if ($canon.effort) { $canon.effort } else { $null })
    registeredVia = 'register-lane:retro'
  }
  $lock = Enter-AgentOpsRunLock $runDir
  try { [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'register-lane:retro' -Lock $lock -Create -Set $meta) }
  finally { Exit-AgentOpsRunLock $lock }
  ConvertTo-AgentOpsOutputJson ([ordered]@{ registered = $true; mode = 'retro'; runId = $id; runDir = $runDir; status = $Status; provider = $routing.provider; route = $routing.route; model = $meta.model })
  exit 0
}

# Mode 2: Attach to an already-running manual process by PID + spawn exit watcher.
if ($AttachPid -gt 0) {
  $proc = $null
  try { $proc = Get-Process -Id $AttachPid -ErrorAction Stop } catch { throw "Process $AttachPid is not running." }
  $ticks = Get-AgentOpsStartTicks $AttachPid
  if ($null -eq $ticks) { throw "Could not read start time for process $AttachPid." }
  $exePath = $Executable
  if ([string]::IsNullOrWhiteSpace($exePath)) {
    try { $exePath = $proc.MainModule.FileName } catch { $exePath = $proc.ProcessName }
  }
  $canon = Get-CanonDefaults $agentSlug $Model $Effort '' '' @()
  $startIso = try { $proc.StartTime.ToString('o') } catch { (Get-Date).ToString('o') }
  $meta = [ordered]@{
    runId = $id
    agent = $agentSlug
    displayName = $label
    status = 'running'
    createdAt = (Get-Date).ToString('o')
    startedAt = $startIso
    completedAt = $null
    projectDir = $proj
    promptFile = $(if ($PromptFile) { $PromptFile } else { $null })
    executable = $exePath
    runDir = $runDir
    stdoutPath = $resolvedStdout
    stderrPath = $resolvedStderr
    runnerPid = $null
    runnerStartTicks = $null
    processId = $AttachPid
    processStartTicks = [string]$ticks
    exitCode = $null
    permissionProfile = $PermissionProfile
    provider = $routing.provider
    route = $routing.route
    model = $(if ($canon.model) { $canon.model } else { $null })
    effort = $(if ($canon.effort) { $canon.effort } else { $null })
    registeredVia = 'register-lane:attach'
  }
  $lock = Enter-AgentOpsRunLock $runDir
  $watcherPid = $null
  try {
    [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'register-lane:attach' -Lock $lock -Create -Set $meta)
    if (-not $NoWatch) {
      $psi = [System.Diagnostics.ProcessStartInfo]::new()
      $psi.FileName = $HostPath
      $psi.UseShellExecute = $true
      $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
      $psi.WorkingDirectory = $proj
      foreach ($a in (@($script:AgentOpsWrapperHostArgs) + @($ScriptPath, '-WatchRunDir', $runDir))) { [void]$psi.ArgumentList.Add($a) }
      $w = [System.Diagnostics.Process]::Start($psi)
      $watcherPid = $w.Id
      $wTicks = $null
      try { $wTicks = [string]$w.StartTime.ToFileTimeUtc() } catch { }
      [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'register-lane:attach' -Lock $lock -Set @{ runnerPid = $watcherPid; runnerStartTicks = $wTicks })
    }
  } finally { Exit-AgentOpsRunLock $lock }
  ConvertTo-AgentOpsOutputJson ([ordered]@{
    registered = $true; mode = 'attach'; runId = $id; runDir = $runDir; processId = $AttachPid
    processStartTicks = [string]$ticks; watcherPid = $watcherPid; status = 'running'
    provider = $routing.provider; route = $routing.route; model = $meta.model; effort = $meta.effort
  })
  exit 0
}

# Mode 1: Launch & wrap (mint run.json atomically at birth, stream logs, update on exit).
$exeResolved = Resolve-LaneExecutable $agentSlug $Executable
$promptText = ''
$promptCopy = $null
$resolvedPromptFile = $null
if (-not [string]::IsNullOrWhiteSpace($PromptFile)) {
  $pObj = Read-AgentOpsPrompt $PromptFile
  $promptText = $pObj.text
  $resolvedPromptFile = $pObj.path
  $promptCopy = Join-Path $runDir 'prompt.txt'
  [System.IO.File]::WriteAllBytes($promptCopy, $script:AgentOpsUtf8.GetBytes($promptText))
}

$explicitArgs = @()
if (-not [string]::IsNullOrWhiteSpace($ArgsJson)) {
  $rawArgs = Read-AgentOpsJson $ArgsJson
  if ($rawArgs -isnot [array]) { throw "ArgsJson must contain a JSON array of strings: $ArgsJson" }
  $explicitArgs = @($rawArgs | ForEach-Object { [string]$_ })
} else {
  if (@($ArgList).Count -gt 0) { $explicitArgs += @($ArgList) }
  if (@($PassThruArgs).Count -gt 0) {
    $tail = @($PassThruArgs)
    if ($tail.Count -gt 0 -and $tail[0] -ceq '--') {
      $tail = if ($tail.Count -gt 1) { @($tail[1..($tail.Count - 1)]) } else { @() }
    }
    $explicitArgs += $tail
  }
}

$canon = Get-CanonDefaults $agentSlug $Model $Effort $promptText $promptCopy $explicitArgs
if ($canon.argv.Count -eq 0) {
  throw 'Provide -PromptFile <file> (for canonical agy/devin/claude args), -ArgsJson <file>, or trailing args after --.'
}

Write-AgentOpsJson $canon.argv (Join-Path $runDir 'args.json')
$meta = [ordered]@{
  runId = $id
  agent = $agentSlug
  displayName = $label
  status = 'created'
  createdAt = (Get-Date).ToString('o')
  startedAt = $null
  completedAt = $null
  projectDir = $proj
  promptFile = $resolvedPromptFile
  promptCopy = $promptCopy
  executable = $exeResolved
  runDir = $runDir
  stdoutPath = $resolvedStdout
  stderrPath = $resolvedStderr
  runnerPid = $null
  runnerStartTicks = $null
  processId = $null
  processStartTicks = $null
  exitCode = $null
  permissionProfile = $PermissionProfile
  provider = $routing.provider
  route = $routing.route
  model = $(if ($canon.model) { $canon.model } else { $null })
  effort = $(if ($canon.effort) { $canon.effort } else { $null })
  registeredVia = 'register-lane:launch'
}

$lock = Enter-AgentOpsRunLock $runDir
$runner = $null
try {
  [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'register-lane:launch' -Lock $lock -Create -Set $meta)
  if ($Detached) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $HostPath
    $psi.UseShellExecute = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $psi.WorkingDirectory = $proj
    foreach ($a in (@($script:AgentOpsWrapperHostArgs) + @($ScriptPath, '-ExecuteRunDir', $runDir))) { [void]$psi.ArgumentList.Add($a) }
    $runner = [System.Diagnostics.Process]::Start($psi)
    $rTicks = $null
    try { $rTicks = [string]$runner.StartTime.ToFileTimeUtc() } catch { }
    [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'register-lane:launch' -Lock $lock -Set @{ status = 'starting'; runnerPid = $runner.Id; runnerStartTicks = $rTicks })
  }
} finally { Exit-AgentOpsRunLock $lock }

if ($Detached) {
  ConvertTo-AgentOpsOutputJson ([ordered]@{
    launched = $true; mode = 'detached'; runId = $id; runDir = $runDir; runnerPid = $runner.Id
    status = 'starting'; provider = $routing.provider; route = $routing.route; model = $meta.model; effort = $meta.effort
    stdoutPath = $resolvedStdout; stderrPath = $resolvedStderr
  })
  exit 0
}

Invoke-ExecutePreparedRun $runDir (-not $Quiet)
