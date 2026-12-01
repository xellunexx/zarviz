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

function Resolve-LaneExecutable([string]$AgentId, [string]$Explicit, [string]$FromForm) {
  # The executable of a manual lane: the one the caller names, else the one of the agent's launch form
  # (seed-policies.json), else the agent id looked up as a command. No path is written out in this file.
  if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
    if (Test-Path -LiteralPath $Explicit -PathType Leaf) { return (Resolve-Path -LiteralPath $Explicit).Path }
    $cmd = Get-Command $Explicit -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return [System.IO.Path]::GetFullPath($cmd.Source) }
    throw "Executable not found: $Explicit"
  }
  if (-not [string]::IsNullOrWhiteSpace($FromForm)) {
    if (Test-Path -LiteralPath $FromForm -PathType Leaf) { return (Resolve-Path -LiteralPath $FromForm).Path }
    throw "The executable of the launch form for agent '$AgentId' does not exist: $FromForm. Pass -Executable <path>, or correct seed-policies.json."
  }
  $cmd = Get-Command $AgentId -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return [System.IO.Path]::GetFullPath($cmd.Source) }
  throw "Could not resolve executable for agent '$AgentId'. Pass -Executable <path>."
}

function Get-CanonDefaults([string]$AgentId, [string]$GivenModel, [string]$GivenEffort, $Prompt, [string]$PromptCopyPath, [string[]]$GivenArgs, [switch]$ForLaunch) {
  # Model, effort and - when the caller passes no arguments of its own - the launch form of a manual lane.
  # No form is written out here. A form is the fixedArgs of the agent's entry in seed-policies.json: the same data,
  # built by the same function (New-AgentOpsLaunchPlan), as every controller launch. The canon (canon.json) says
  # which family an agent id belongs to and fixes the model and effort where it has a rule.
  # For a lane this helper only records (attach, retro) the given model and effort are taken as stated: the record
  # says what really ran. For a lane it starts (-ForLaunch) they may not contradict the canon.
  $argv = @($GivenArgs | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_ })
  $family = Get-AgentOpsCanonFamily $AgentId
  $spec = $null
  if ($family) {
    $seedPath = Join-Path $Root 'seed-policies.json'
    if (Test-Path -LiteralPath $seedPath -PathType Leaf) {
      $seed = Read-AgentOpsJson $seedPath -Strict
      if ($seed -is [System.Collections.IDictionary] -and $seed['agents'] -is [System.Collections.IDictionary] -and $seed['agents'].Contains([string]$family['id'])) { $spec = $seed['agents'][[string]$family['id']] }
    }
  }
  $m = $GivenModel
  $e = $GivenEffort
  foreach ($source in @($family, $spec)) {
    if ($source -isnot [System.Collections.IDictionary]) { continue }
    if ([string]::IsNullOrWhiteSpace($m) -and $source['model'] -is [string]) { $m = $source['model'] }
    if ([string]::IsNullOrWhiteSpace($e) -and $source['effort'] -is [string]) { $e = $source['effort'] }
  }
  $plan = $null
  $form = $null
  $note = $null
  if ($ForLaunch) { $form = 'caller-arguments' }
  if ($ForLaunch -and $family) {
    foreach ($pair in @(@('model', $m), @('effort', $e))) {
      if ($family[$pair[0]] -is [string] -and [string]$pair[1] -cne $family[$pair[0]]) {
        throw "A '$($family['id'])' lane runs with $($pair[0]) '$($family[$pair[0]])' (canon.json); $($pair[0]) '$($pair[1])' was asked for."
      }
    }
    if ($argv.Count -gt 0) {
      # Arguments of the caller's own are started as given. Whether they carry what the canon fixes for this family
      # is checked and put on record: the run then says that its model label is the family's default, not something
      # this helper saw on the command line.
      $absent = @(@($family['model']) + @($family['requiredArgs']) | Where-Object { $_ -is [string] -and $_.Length -gt 0 -and $argv -cnotcontains $_ })
      if ($absent.Count) { $note = "The arguments were supplied by the caller and do not contain $(@($absent | ForEach-Object { "'$_'" }) -join ', '), which the canon fixes for '$($family['id'])' agents; model and effort on this record are that family's defaults, not read from the command line." }
    } elseif ($spec -is [System.Collections.IDictionary] -and $Prompt) {
      $plan = New-AgentOpsLaunchPlan -AgentName ([string]$family['id']) -Spec $spec -Prompt $Prompt -PromptFilePath $PromptCopyPath -HostPath $HostPath -Root $Root
      if ($plan.stdin -cne 'inherited') { throw "The launch form of '$($family['id'])' sends the prompt to the agent's standard input, which this helper does not do. Start it with agentctl.ps1 launch instead." }
      $argv = @($plan.argv)
      $form = 'seed-policies.json'
    }
  }
  $formExecutable = $null
  if ($plan) { $formExecutable = [string]$plan.executable }
  elseif ($spec -is [System.Collections.IDictionary] -and $spec['executable'] -is [string]) { $formExecutable = $(if ($spec['executable'] -ceq 'pwsh') { $HostPath } else { $spec['executable'] }) }
  return [ordered]@{ model = $m; effort = $e; argv = $argv; executable = $formExecutable; launchForm = $form; canonNote = $note }
}

function Invoke-WatchExistingRun([string]$RunDir) {
  # Records the end of a process this helper did not start. The process is opened by id at once and its creation time
  # is compared with the one on record, so the handle held from then on is that very process; when it ends, its real
  # exit code is read through the handle. When the process cannot be opened any more (it ended before the watcher got
  # there, or it belongs to another account) the exit code is unknown, and that is what gets recorded: a lane is
  # never called completed on no evidence.
  $meta = Read-AgentOpsRunMeta $RunDir
  $self = [System.Diagnostics.Process]::GetCurrentProcess()
  try {
    [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'watcher' -Set @{
      runnerPid = $PID
      runnerStartTicks = [string]$self.StartTime.ToFileTimeUtc()
    })
  } catch { }
  $target = $null
  try {
    $candidate = [System.Diagnostics.Process]::GetProcessById([int]"$($meta['processId'])")
    [void]$candidate.SafeHandle
    if ([string]$candidate.StartTime.ToFileTimeUtc() -ceq [string]$meta['processStartTicks']) { $target = $candidate } else { $candidate.Dispose() }
  } catch { }
  $exitCode = $null
  if ($target) {
    try {
      while (-not $target.WaitForExit(500)) {
        # Someone else may finish the run meanwhile (a stop, a correction by hand): then there is nothing to record.
        if (Test-AgentOpsTerminalStatus ([string](Read-AgentOpsRunMeta $RunDir)['status'])) { return }
      }
      $exitCode = $target.ExitCode
    } catch { } finally { $target.Dispose() }
  }
  $now = (Get-Date).ToString('o')
  $patch = $null
  if ($null -ne $exitCode) { $patch = Get-AgentOpsExitPatch -ExitCode ([int]$exitCode) -StderrPath ([string]$meta['stderrPath']) }
  elseif (Test-Path -LiteralPath (Join-Path $RunDir 'BLOCKED.txt') -PathType Leaf) { $patch = [ordered]@{ status = 'blocked'; completedAt = $now; completionEvidence = 'BLOCKED.txt' } }
  elseif (Test-Path -LiteralPath (Join-Path $RunDir 'DONE.txt') -PathType Leaf) { $patch = [ordered]@{ status = 'completed'; completedAt = $now; completionEvidence = 'DONE.txt' } }
  else {
    $patch = [ordered]@{
      status = 'failed'; failureKind = 'exit-code-unknown'; completedAt = $now
      error = 'The attached process has ended, its exit code could not be read, and it left no DONE.txt: the outcome is unknown.'
    }
  }
  [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'watcher' -TimeoutMs 60000 -Set $patch)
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
    # Same rule as agent-runner.ps1: the canon decides what the agent's environment may carry and what leads PATH.
    $environment = Set-AgentOpsChildEnvironment -StartInfo $psi -AgentName ([string]$meta['agent'])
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
        environment = $environment
      })
    } catch { }

    $outTask = $process.StandardOutput.BaseStream.CopyToAsync($outStream)
    $errTask = $process.StandardError.BaseStream.CopyToAsync($errStream)
    $process.WaitForExit()
    $exitCode = $process.ExitCode
    $drained = $false
    try { $drained = [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($outTask, $errTask), $script:AgentOpsOutputDrainMs) } catch { $drained = ($outTask.IsCompleted -and $errTask.IsCompleted) }
    try { $outStream.Flush(); $errStream.Flush() } catch { }

    # Same order as agent-runner.ps1: the log files are closed first, the result is recorded second.
    Close-AgentOpsLogStreams @($outStream, $errStream)
    $outStream = $null
    $errStream = $null
    $final = Get-AgentOpsExitPatch -ExitCode $exitCode -StderrPath $stderrFile
    $final['processId'] = $process.Id
    $final['processStartTicks'] = [string]$agentTicks
    $final['environment'] = $environment
    $final['outputDrain'] = $(if ($drained) { 'complete' } else { 'abandoned' })
    [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'register-lane' -TimeoutMs 60000 -Set $final)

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
    Close-AgentOpsLogStreams @($outStream, $errStream)
    $outStream = $null
    $errStream = $null
    try {
      [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'register-lane' -TimeoutMs 60000 -Set @{
        status = 'runner-error'
        failureKind = 'runner-error'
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

# Internal child-watcher / detached-runner entrypoints. Both are processes of their own, started in the project
# folder; they leave it at once so that they never keep it locked (see Exit-AgentOpsProjectDirectory).
if (-not [string]::IsNullOrWhiteSpace($WatchRunDir)) {
  Exit-AgentOpsProjectDirectory
  Invoke-WatchExistingRun $WatchRunDir
  exit 0
}
if (-not [string]::IsNullOrWhiteSpace($ExecuteRunDir)) {
  Exit-AgentOpsProjectDirectory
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
  $canon = Get-CanonDefaults $agentSlug $Model $Effort $null '' @()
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
  $canon = Get-CanonDefaults $agentSlug $Model $Effort $null '' @()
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
$promptText = ''
$promptCopy = $null
$resolvedPromptFile = $null
$pObj = $null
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

$canon = Get-CanonDefaults $agentSlug $Model $Effort $pObj $promptCopy $explicitArgs -ForLaunch
if ($canon.argv.Count -eq 0) {
  throw 'Provide -PromptFile <file> (for an agent that has a launch form in seed-policies.json), -ArgsJson <file>, or trailing args after --.'
}
$exeResolved = Resolve-LaneExecutable $agentSlug $Executable $canon.executable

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
  launchForm = $canon.launchForm
  canonNote = $canon.canonNote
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
