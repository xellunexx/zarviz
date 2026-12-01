param(
  [Parameter(Mandatory=$true)][string]$RunDir
)

# Per-run process runner. Started hidden by agentctl.ps1 as:
#   <pwsh> -NoProfile -ExecutionPolicy Bypass -File agent-runner.ps1 -RunDir <run directory>
# It takes ownership of the run (status created/starting -> running, exactly once), joins the run's job object so
# that the agent and all its descendants belong to the run, starts the agent from run.json + args.json through
# ProcessStartInfo.ArgumentList (no shell, no string concatenation), streams stdout/stderr to the run's log files
# while the agent runs, and records the outcome. Every change to run.json is a patch applied under the run lock
# (agentops-lib.ps1, "run metadata"); this script never writes a whole metadata object.

$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'agentops-lib.ps1')
Exit-AgentOpsProjectDirectory

$meta = Read-AgentOpsRunMeta $RunDir
$stdoutPath = [string]$meta['stdoutPath']
$stderrPath = [string]$meta['stderrPath']
$script:OwnsRun = $false

function Save-RunnerFailure([string]$Message) {
  # Records a failure so the run never stays 'running' with nothing behind it. Only the runner that owns the run
  # writes here; a run that someone else already finished (stopped, reconciled) is left exactly as it is.
  if (-not $script:OwnsRun) { return }
  try { [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'runner' -TimeoutMs 60000 -Set @{ status = 'runner-error'; failureKind = 'runner-error'; error = $Message; completedAt = (Get-Date).ToString('o') }) } catch { }
  try {
    $line = $script:AgentOpsUtf8.GetBytes("`nRUNNER ERROR: $Message`n")
    $append = [System.IO.FileStream]::new($stderrPath, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    try { $append.Write($line, 0, $line.Length) } finally { $append.Dispose() }
  } catch { }
}

function Add-RunnerNote([string]$Message) {
  try {
    $line = $script:AgentOpsUtf8.GetBytes("`nRUNNER NOTE: $Message`n")
    $append = [System.IO.FileStream]::new((Join-Path $RunDir 'runner.log'), [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    try { $append.Write($line, 0, $line.Length) } finally { $append.Dispose() }
  } catch { }
}

$process = $null
$outStream = $null
$errStream = $null
try {
  # Exact strings: no JSON type coercion on the way from args.json to the process.
  $argv = Read-AgentOpsStringArray (Join-Path $RunDir 'args.json')
  $stdinMode = [string]$meta['stdin']
  $promptBytes = $null
  if ($stdinMode -eq 'prompt') { $promptBytes = [System.IO.File]::ReadAllBytes([string]$meta['promptCopy']) }

  # Ownership of the process tree: join a job object named after the run before anything is started, so the agent
  # and every descendant are members from birth and `agentctl stop` can end them all in one call. If the job
  # cannot be created the run still proceeds; stop then falls back to exact process identity.
  $self = [System.Diagnostics.Process]::GetCurrentProcess()
  $ownership = [ordered]@{ mechanism = 'process-identity'; jobName = $null; error = $null }
  $job = [IntPtr]::Zero
  try {
    Initialize-AgentOpsNative
    $jobName = Get-AgentOpsJobName ([string]$meta['runId'])
    $job = [AgentOps.Native]::CreateRunJob($jobName)
    $ownership.mechanism = 'job-object'
    $ownership.jobName = $jobName
  } catch { $ownership.error = $_.Exception.GetBaseException().Message }

  # Take the run, exactly once. Refused when the run is already running (another runner has it) or already
  # terminal (it was stopped, or a launch error was recorded): then nothing is started and nothing is written.
  $taken = Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'runner' -RequireStatus @('created', 'starting') -Set ([ordered]@{
    status = 'running'
    startedAt = (Get-Date).ToString('o')
    runnerPid = $PID
    runnerStartTicks = [string]$self.StartTime.ToFileTimeUtc()
    ownership = $ownership
  })
  if (-not $taken.applied) {
    [Console]::Error.WriteLine("agent-runner: not starting the agent for $RunDir`: $($taken.reason)")
    exit 4
  }
  $script:OwnsRun = $true

  # Buffer size 1 turns FileStream buffering off, so each chunk the agent writes reaches the log file at once.
  # (Measured before this change: with the default 4096-byte buffer the log stayed empty until the agent exited.)
  $outStream = [System.IO.FileStream]::new($stdoutPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite, 1)
  $errStream = [System.IO.FileStream]::new($stderrPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite, 1)

  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = [string]$meta['executable']
  $psi.WorkingDirectory = [string]$meta['projectDir']
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  # Standard input is redirected only for the stdin prompt transport. Otherwise the agent keeps the runner's own
  # (hidden console) input, exactly as in the launches that were measured working.
  if ($stdinMode -eq 'prompt') { $psi.RedirectStandardInput = $true }
  $psi.CreateNoWindow = $true
  $psi.Environment['AGENTOPS_RUN_DIR'] = $RunDir
  $psi.Environment['AGENTOPS_RUN_ID'] = [string]$meta['runId']
  # The canon (canon.json) decides what the agent's environment may carry: variables that would move the CLI off the
  # route this run is recorded under are removed, and the canonical tool directories lead PATH. A canon that cannot
  # be read ends the launch here, before anything is started.
  $environment = Set-AgentOpsChildEnvironment -StartInfo $psi -AgentName ([string]$meta['agent'])
  foreach ($arg in $argv) { [void]$psi.ArgumentList.Add($arg) }

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $psi
  [void]$process.Start()
  $agentTicks = [long]0
  try { $agentTicks = $process.StartTime.ToFileTimeUtc() } catch { }
  # From here on the agent is running. A metadata write that fails is noted and retried with the final result; it
  # never ends a run that is doing its work.
  try { [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'runner' -Set @{ processId = $process.Id; processStartTicks = [string]$agentTicks; environment = $environment }) }
  catch { Add-RunnerNote "could not record the agent's process id yet: $($_.Exception.GetBaseException().Message)" }

  $outTask = $process.StandardOutput.BaseStream.CopyToAsync($outStream)
  $errTask = $process.StandardError.BaseStream.CopyToAsync($errStream)

  $stdinFields = [ordered]@{}
  if ($stdinMode -eq 'prompt') {
    # Raw bytes of the run's prompt copy (UTF-8, no BOM), then end-of-file. The write is asynchronous so an agent
    # that exits without reading cannot block the runner.
    $stdin = $process.StandardInput.BaseStream
    $writeTask = $stdin.WriteAsync($promptBytes, 0, $promptBytes.Length)
    $stdinError = $null
    while (-not $writeTask.IsCompleted -and -not $process.HasExited) {
      try { [void]$writeTask.Wait(100) } catch { }
    }
    if ($writeTask.IsFaulted) { $stdinError = $writeTask.Exception.GetBaseException().Message }
    elseif (-not $writeTask.IsCompleted) { $stdinError = 'the agent exited before reading the whole prompt' }
    try { $process.StandardInput.Close() } catch { if (-not $stdinError) { $stdinError = $_.Exception.GetBaseException().Message } }
    $stdinFields['stdinBytesSent'] = $(if ($stdinError) { $null } else { $promptBytes.Length })
    $stdinFields['stdinError'] = $stdinError
  }

  $process.WaitForExit()
  $exitCode = $process.ExitCode
  # The agent has exited, so the result is known. Its output pipes reach end-of-file only when every process that
  # inherited them has closed them; a descendant that is still alive would keep the runner waiting for ever
  # (measured). Wait a bounded time, then record the result and stop copying.
  $drained = $false
  try { $drained = [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($outTask, $errTask), $script:AgentOpsOutputDrainMs) } catch { $drained = ($outTask.IsCompleted -and $errTask.IsCompleted) }
  try { $outStream.Flush(); $errStream.Flush() } catch { }

  # Descendants that outlived the agent. They are recorded, not ended: a service the agent started on purpose is
  # allowed to keep running after the run. `agentctl stop` ends descendants only for a run that is still running.
  $survivors = @()
  try {
    Initialize-AgentOpsNative
    $rows = @()
    for ($pass = 0; $pass -lt 2; $pass++) {
      $rows = @()
      if ($job -ne [IntPtr]::Zero) {
        $inJob = @([AgentOps.Native]::GetJobProcessIds($job) | Where-Object { $_ -ne $PID })
        if ($inJob.Count) {
          $rows = @([AgentOps.Native]::Snapshot() | Where-Object { $inJob -contains $_.Pid -and $_.StartTicks -gt 0 })
          $rows = @($rows | ForEach-Object { [ordered]@{ pid = $_.Pid; ticks = $_.StartTicks; name = $_.Name } })
        }
      } elseif ($agentTicks -gt 0) {
        $rows = @((Get-AgentOpsOwnedProcesses -Members @([ordered]@{ pid = $process.Id; ticks = $agentTicks; name = '' })).live)
      }
      # The agent's console host and short-lived helpers end a moment after it; look once more before recording.
      if ($rows.Count -eq 0 -or $pass -gt 0) { break }
      Start-Sleep -Milliseconds 400
    }
    foreach ($row in $rows) { $survivors += [ordered]@{ pid = [int]$row.pid; ticks = [string]$row.ticks; name = [string]$row.name } }
  } catch { Add-RunnerNote "could not list surviving descendants: $($_.Exception.GetBaseException().Message)" }

  # The log files are closed first, the result is recorded second: "ended" in run.json means the logs are final.
  Close-AgentOpsLogStreams @($outStream, $errStream)
  $outStream = $null
  $errStream = $null
  # completed / failed with the real exit code; a failure carries its reason (the code and the agent's last error line).
  $final = Get-AgentOpsExitPatch -ExitCode $exitCode -StderrPath $stderrPath
  $final['processId'] = $process.Id
  $final['processStartTicks'] = [string]$agentTicks
  $final['environment'] = $environment
  $final['outputDrain'] = $(if ($drained) { 'complete' } else { 'abandoned' })
  $final['survivors'] = @($survivors)
  foreach ($key in $stdinFields.Keys) { $final[$key] = $stdinFields[$key] }
  [void](Update-AgentOpsRunMeta -RunDir $RunDir -Actor 'runner' -TimeoutMs 60000 -Set $final)
  exit $exitCode
} catch {
  $failure = $_.Exception.GetBaseException().Message
  Close-AgentOpsLogStreams @($outStream, $errStream)
  $outStream = $null
  $errStream = $null
  Save-RunnerFailure $failure
  exit 2
} finally {
  if ($outStream) { try { $outStream.Dispose() } catch { } }
  if ($errStream) { try { $errStream.Dispose() } catch { } }
  if ($process) { try { $process.Dispose() } catch { } }
}
