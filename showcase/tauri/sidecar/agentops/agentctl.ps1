param(
  [Parameter(Position=0)][string]$Command = 'help',
  [Parameter(Position=1)][string]$Agent,
  [Parameter(Position=2)][string]$ProjectDir,
  [Parameter(Position=3)][string]$PromptFile,
  [string]$RunId,
  [int]$Tail = 40,
  [string]$StateRoot
)

$ErrorActionPreference = 'Stop'

# Host gate. This file stays parseable by Windows PowerShell 5.1 (ASCII only, no PowerShell 7 syntax) so that the
# refusal below is what a 5.1 caller sees, instead of a hang or mangled output.
if ($PSVersionTable.PSVersion.Major -lt 7) {
  [Console]::Error.WriteLine("agentctl: PowerShell 7 or later (pwsh) is required; this host is PowerShell $($PSVersionTable.PSVersion). Windows PowerShell 5.1 is refused because under it 'status' never returns, UTF-8 briefs are mis-decoded and arguments are not passed exactly (measured; see tool-registry.json host.windowsPowerShell51). Run: pwsh -NoProfile -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`" <command>")
  exit 3
}

# Everything is located relative to this file, so the toolkit folder can be copied or moved as a whole.
$ControllerPath = $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ControllerPath
. (Join-Path $Root 'agentops-lib.ps1')
# Code and state are separate. The code root is this folder: controller, runner, library, tool-registry.json, the
# brief template, and whatever a policy names as {{AGENTOPS_ROOT}}. The state root holds what changes: policies.json
# and runs\<runId>\ (run.json, the prompt copy, the logs). It defaults to the code root, so a stand-alone copy of the
# toolkit works as before; an application that embeds the toolkit passes -StateRoot, and then nothing is ever
# written into its installed files.
if ([string]::IsNullOrWhiteSpace($StateRoot)) { $StateRoot = $Root }
else {
  $stateProblem = Get-AgentOpsPathProblem $StateRoot
  if ($stateProblem) {
    [Console]::Error.WriteLine("agentctl: -StateRoot ${stateProblem}: $StateRoot")
    exit 1
  }
  $StateRoot = $StateRoot.TrimEnd('\')
}
$PolicyPath = Join-Path $StateRoot 'policies.json'
$RegistryPath = Join-Path $Root 'tool-registry.json'
$RunsRoot = Join-Path $StateRoot 'runs'
$RunnerPath = Join-Path $Root 'agent-runner.ps1'
# The PowerShell 7 executable running this controller. It starts the runner and PowerShell script wrappers, so no
# launch depends on what PATH happens to contain.
$HostPath = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$CommandName = $Command.ToLowerInvariant()

function Get-AgentPolicyObject($Policies, [string]$Name) {
  if ([string]::IsNullOrWhiteSpace($Name)) { throw 'Agent name is required.' }
  $agents = $Policies['agents']
  $known = @()
  if ($agents -is [System.Collections.IDictionary]) {
    foreach ($entry in $agents.GetEnumerator()) {
      if ([string]$entry.Key -ceq $Name) { return $entry.Value }
      $known += [string]$entry.Key
    }
  }
  throw "Unknown agent '$Name'. Known: $($known -join ', ')"
}

function Quote-Display([string]$Text) {
  if ($Text -match '[\s"'']') { return '"' + ($Text -replace '"', '\"') + '"' }
  return $Text
}

function New-RunId([string]$Name) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $rand = -join ((48..57 + 97..122) | Get-Random -Count 5 | ForEach-Object { [char]$_ })
  return "$Name-$stamp-$rand"
}

function Load-RunMeta([string]$Id) {
  if ([string]::IsNullOrWhiteSpace($Id)) { throw 'RunId is required.' }
  if ($Id -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw "RunId is malformed: $Id" }
  $path = Join-Path $RunsRoot "$Id\run.json"
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "No run metadata at $path" }
  # A record that something else wrote with a byte-order mark is first put into the form every reader takes. When
  # that is not possible the read below says what is wrong with it.
  try { [void](Repair-AgentOpsRunRecordEncoding (Split-Path -Parent $path)) } catch { }
  return @{ meta = (Read-AgentOpsJson $path); path = $path; dir = (Split-Path -Parent $path) }
}

function Assert-SupportedHost {
  $problems = @(Test-AgentOpsHostFacts (Get-AgentOpsHostFacts $HostPath))
  if ($problems.Count) { throw "Unsupported host: $($problems -join '; ')" }
}

function Get-RecordedMembers($Meta, $State) {
  # The run's own processes as (pid, creation time) pairs, alive or not, for finding what is left of its tree.
  $members = @()
  if ($State.identity -ceq 'recorded') {
    foreach ($pair in @(@($Meta['runnerPid'], $Meta['runnerStartTicks'], 'runner'), @($Meta['processId'], $Meta['processStartTicks'], 'agent'))) {
      if ($pair[0] -and $pair[1] -is [string] -and $pair[1] -cmatch '^\d+$' -and [long]$pair[1] -gt 0) { $members += [ordered]@{ pid = [int]"$($pair[0])"; ticks = [long]$pair[1]; name = $pair[2] } }
    }
  } else {
    if ($State.runner -ceq 'match') { $members += [ordered]@{ pid = [int]"$($Meta['runnerPid'])"; ticks = $State.runnerTicks; name = 'runner' } }
    if ($State.child -ceq 'match') { $members += [ordered]@{ pid = [int]"$($Meta['processId'])"; ticks = $State.childTicks; name = 'agent' } }
  }
  return , @($members)
}

function Set-RunLost([string]$RunDir, $Lock, $Meta, [string]$By, $Survivors) {
  # Called with the run lock held, for a run that still says created/starting/running although neither its runner
  # nor its agent exists any more. The result of the agent is unknown, and that is what gets recorded.
  $status = 'runner-lost'
  $message = "The runner process ended without recording a result (found by agentctl $By); the agent's exit code is unknown."
  if (-not $Meta['runnerPid'] -and [string]$Meta['status'] -cne 'running') {
    $status = 'launch-error'
    $message = "The launch did not finish: no runner process was ever recorded for this run (found by agentctl $By)."
  }
  $patch = [ordered]@{ status = $status; failureKind = $status; error = $message; completedAt = (Get-Date).ToString('o') }
  if (@($Survivors).Count) { $patch['survivors'] = @($Survivors | ForEach-Object { [ordered]@{ pid = [int]$_.pid; ticks = [string]$_.ticks; name = [string]$_.name } }) }
  return (Update-AgentOpsRunMeta -RunDir $RunDir -Actor "controller:$By" -Lock $Lock -Set $patch)
}

function Update-RunIfLost([string]$RunDir, [string]$By) {
  # A run that still says created/starting/running while neither its runner nor its agent exists is recorded as lost.
  # Decided twice: without the lock, and again under it (a launch or a runner may be writing right now).
  # Returns the run's metadata and process state as they are afterwards, and whether this call recorded the loss.
  $m = Read-AgentOpsRunMeta $RunDir
  $state = Get-AgentOpsRunProcessState $m
  $recorded = $false
  if (-not (Test-AgentOpsTerminalStatus ([string]$m['status'])) -and $state.runner -ceq 'absent' -and $state.child -ceq 'absent') {
    $lock = Enter-AgentOpsRunLock $RunDir
    try {
      $m = Read-AgentOpsRunMeta $RunDir
      if (-not (Test-AgentOpsTerminalStatus ([string]$m['status']))) {
        $state = Get-AgentOpsRunProcessState $m
        if ($state.runner -ceq 'absent' -and $state.child -ceq 'absent') {
          $orphans = @()
          try { Initialize-AgentOpsNative; $orphans = @((Get-AgentOpsOwnedProcesses -Members (Get-RecordedMembers $m $state)).live) } catch { }
          $m = (Set-RunLost $RunDir $lock $m $By $orphans).meta
          $recorded = $true
        }
      }
    } finally { Exit-AgentOpsRunLock $lock }
  }
  return [ordered]@{ meta = $m; state = $state; recorded = $recorded }
}

function Invoke-RunSweep([string]$By) {
  # The same care for every run of this state root, whoever asks. No run stays "running" with nothing behind it only
  # because nobody asked for its status, and no run stays out of sight because of how its record was written.
  # Returns what this call did:
  #   lost        ids it recorded as runner-lost or launch-error
  #   repaired    ids whose record it rewrote as UTF-8 without a byte-order mark
  #   unreadable  runs whose record it could not read or lock, each with the reason: named, never passed over in
  #               silence (the next sweep looks at them again)
  $lost = [System.Collections.Generic.List[string]]::new()
  $repaired = [System.Collections.Generic.List[string]]::new()
  $unreadable = [System.Collections.Generic.List[object]]::new()
  if (Test-Path -LiteralPath $RunsRoot -PathType Container) {
    foreach ($dir in @(Get-ChildItem -LiteralPath $RunsRoot -Directory -ErrorAction SilentlyContinue)) {
      if (-not (Test-Path -LiteralPath (Join-Path $dir.FullName 'run.json') -PathType Leaf)) { continue }
      try {
        if (Repair-AgentOpsRunRecordEncoding $dir.FullName) { $repaired.Add($dir.Name) }
        if ((Update-RunIfLost $dir.FullName $By).recorded) { $lost.Add($dir.Name) }
      } catch { $unreadable.Add([ordered]@{ runId = $dir.Name; error = [string]$_.Exception.GetBaseException().Message }) }
    }
  }
  return [ordered]@{ lost = $lost.ToArray(); repaired = $repaired.ToArray(); unreadable = $unreadable.ToArray() }
}

function Show-Help {
  $ctl = '"' + $ControllerPath + '"'
  @"
AgentOps controller (run it with PowerShell 7: pwsh -NoProfile -ExecutionPolicy Bypass -File <this file> <command>)

Commands:
  agents                                       list registered agents and how each receives its prompt
  validate                                     check this host, policies.json, tool-registry.json and the brief template
  probe                                        compare installed CLI versions and --help text with tool-registry.json
                                               (runs only --version and --help; spends no model quota)
  forms                                        self-test of the launch forms: renders every agent of seed-policies.json
                                               (and of policies.json, when there is one) exactly as a launch would
                                               build it and checks it against canon.json; starts nothing
  dry-run <agent> <projectDir> <promptFile>    show the exact launch (argv, prompt transport) without starting it
  launch  <agent> <projectDir> <promptFile>    start the agent hidden; logs and metadata go to runs\<runId>\
  status  -RunId <runId>                       state of a run; records a run whose processes are gone as runner-lost
  reconcile                                    the same for every run: each one that says it is in progress while none
                                               of its processes exists is recorded as runner-lost, and a record that
                                               starts with a byte-order mark is rewritten as plain UTF-8, which is
                                               what Jarvis reads (launch does both too); a record that cannot be read
                                               is listed under "unreadable" and the exit code is 1
  tail    -RunId <runId> [-Tail 40]
  stop    -RunId <runId>                       end a running agent with all its descendant processes;
                                               does nothing to a run that has already finished

Prompt transports (declared per agent as promptTransport in policies.json):
  prompt-file      the agent reads runs\<runId>\prompt.txt (UTF-8, no BOM) named by {{PROMPT_FILE}}
  single-argument  the brief is one argv element ({{PROMPT}}); refused if it starts with a dash or the
                   command line would exceed 32766 characters
  stdin            the brief is written to the agent's standard input, then the pipe is closed

Policy arguments may name files of this folder as {{AGENTOPS_ROOT}}\<relative path>.

Every command accepts -StateRoot <absolute folder>: policies.json is read from there and runs\ is written there
instead of into this folder. Without it, this folder is used for both.

Examples (this toolkit folder):
  pwsh -NoProfile -ExecutionPolicy Bypass -File $ctl validate
  pwsh -NoProfile -ExecutionPolicy Bypass -File $ctl dry-run agy <projectDir> <promptFile>
  pwsh -NoProfile -ExecutionPolicy Bypass -File $ctl status -RunId agy-20261201-040000-ab12c
"@ | Write-Output
}

try {
  switch ($CommandName) {
    'help' { Show-Help; break }
    'agents' {
      $policies = Read-AgentOpsJson $PolicyPath -Strict
      $rows = @()
      foreach ($entry in $policies['agents'].GetEnumerator()) {
        $a = $entry.Value
        $rows += [ordered]@{
          id = [string]$entry.Key
          displayName = $a['displayName']
          executable = $a['executable']
          promptTransport = $a['promptTransport']
          model = $a['model']
          effort = $a['effort']
          permissionProfile = $a['permissionProfile']
          testOnly = ($a['testOnly'] -eq $true)
        }
      }
      ConvertTo-AgentOpsOutputJson $rows
      break
    }
    'validate' {
      $problems = [System.Collections.Generic.List[string]]::new()
      # --- the host this controller runs on
      $hostFacts = Get-AgentOpsHostFacts $HostPath
      foreach ($problem in (Test-AgentOpsHostFacts $hostFacts)) { $problems.Add($problem) }
      $hostFacts['processOwnership'] = 'unavailable'
      try {
        Initialize-AgentOpsNative
        [AgentOps.Native]::CloseJob([AgentOps.Native]::OpenRunJob('AgentOps-validate-probe'))
        $hostFacts['processOwnership'] = 'job-object'
      } catch { $problems.Add("the process ownership helper (Windows job objects, exact process identity) cannot be used on this host: $($_.Exception.GetBaseException().Message)") }
      # --- policy and registry
      $loaded = $null
      $agentCount = 0
      if (-not (Test-Path -LiteralPath $PolicyPath -PathType Leaf)) { $problems.Add("policies.json not found: $PolicyPath") }
      else {
        try { $loaded = Read-AgentOpsJson $PolicyPath -Strict } catch { $problems.Add("policies.json is not readable JSON: $($_.Exception.Message)") }
      }
      if ($null -ne $loaded) {
        foreach ($problem in (Test-AgentOpsPolicies $loaded $Root)) { $problems.Add($problem) }
        if ($loaded -is [System.Collections.IDictionary] -and $loaded['agents'] -is [System.Collections.IDictionary]) { $agentCount = $loaded['agents'].Count }
      }
      if (-not (Test-Path -LiteralPath $RegistryPath -PathType Leaf)) { $problems.Add("tool-registry.json not found: $RegistryPath") }
      else {
        $registry = $null
        try { $registry = Read-AgentOpsJson $RegistryPath -Strict } catch { $problems.Add("tool-registry.json is not readable JSON: $($_.Exception.Message)") }
        if ($null -ne $registry) { foreach ($problem in (Test-AgentOpsRegistry $registry $loaded $Root)) { $problems.Add($problem) } }
      }
      if (-not (Test-Path -LiteralPath $RunnerPath -PathType Leaf)) { $problems.Add("agent-runner.ps1 not found: $RunnerPath") }
      $template = Join-Path $Root 'briefs\TEMPLATE.md'
      if (-not (Test-Path -LiteralPath $template -PathType Leaf)) { $problems.Add('brief template missing') }
      else {
        $text = Read-AgentOpsText $template
        # The last four are what every delegated brief carries by default: the canonical tool paths, the routing
        # canon, progress notes for a continuation, and registration of the lane at birth.
        foreach ($needle in @('Acceptance criteria', 'Completion protocol', 'Forbidden actions', 'Canonical tool paths', 'Routing canon', 'Progress notes', 'Registration at birth')) {
          if ($text -notmatch [regex]::Escape($needle)) { $problems.Add("brief template missing section: $needle") }
        }
      }
      # --- the canon (canon.json) and the toolkit's own scripts
      $pathCanon = $null
      $warnings = @()
      try { [void](Get-AgentOpsCanon); $pathCanon = Get-AgentOpsPathCanonReport }
      catch { $problems.Add($_.Exception.GetBaseException().Message) }
      foreach ($problem in (Get-AgentOpsToolkitHygieneProblems $Root)) { $problems.Add($problem) }
      if ($pathCanon) {
        # Not blocking: a tool that is not installed does not stop the launch of an agent that never calls it.
        foreach ($dir in @($pathCanon.missing)) { $warnings += "canonical PATH directory not found: $dir" }
        foreach ($row in @($pathCanon.tools)) {
          if (-not $row.ok) { $warnings += "'$($row.tool)' resolves to $(if ($row.resolvesTo) { $row.resolvesTo } else { 'nothing' }) on the PATH an agent gets; the canon says $($row.canonical)" }
        }
      }
      ConvertTo-AgentOpsOutputJson ([ordered]@{ ok = ($problems.Count -eq 0); problems = $problems.ToArray(); warnings = $warnings; agentsChecked = $agentCount; toolkitRoot = $Root; stateRoot = $StateRoot; host = $hostFacts; pathCanon = $pathCanon; checkedAt = (Get-Date).ToString('o') })
      if ($problems.Count) { exit 1 }
      break
    }
    'probe' {
      $policies = Read-AgentOpsJson $PolicyPath -Strict
      $registry = Read-AgentOpsJson $RegistryPath -Strict
      $blocking = @(Test-AgentOpsHostFacts (Get-AgentOpsHostFacts $HostPath)) + @(Test-AgentOpsPolicies $policies $Root) + @(Test-AgentOpsRegistry $registry $policies $Root)
      if ($blocking.Count) { throw "probe needs a supported host, a valid policy and a valid registry first: $($blocking -join '; ')" }
      $tools = [ordered]@{}
      $allOk = $true
      foreach ($entry in $registry['tools'].GetEnumerator()) {
        $id = [string]$entry.Key
        $tool = $entry.Value
        $spec = $policies['agents'][$id]
        if ($spec -isnot [System.Collections.IDictionary] -or $spec['testOnly'] -eq $true) { continue }
        # Only the executable and leading arguments that passed policy validation are ever started, and only with
        # --version or a registry help form (subcommand words followed by --help).
        $exe = if ([string]$spec['executable'] -ceq 'pwsh') { $HostPath } else { [string]$spec['executable'] }
        $base = @(@($spec['prefixArgs']) | Where-Object { $null -ne $_ } | ForEach-Object { [string](Resolve-AgentOpsRootToken ([string]$_) $Root).value })
        $toolProblems = [System.Collections.Generic.List[string]]::new()
        $expected = [string]$tool['version']['output']
        $r = Invoke-AgentOpsProcess $exe (@($base) + @('--version'))
        $actual = ConvertTo-AgentOpsComparableText ($r.stdout + $r.stderr)
        if (-not $r.started) { $actual = "could not start: $($r.error)" } elseif ($r.timedOut) { $actual = 'timed out' }
        $versionMatch = ($r.started -and -not $r.timedOut -and $r.exitCode -eq 0 -and $actual -ceq $expected)
        if (-not $versionMatch) { $toolProblems.Add("--version printed '$actual' but the registry facts were measured against '$expected'; re-measure before trusting them") }
        $helpRows = @()
        $captures = if ($tool['helpCaptures'] -is [array]) { $tool['helpCaptures'] } else { @() }
        foreach ($capture in $captures) {
          $h = Invoke-AgentOpsProcess $exe (@($base) + @($capture['args']))
          $fresh = ConvertTo-AgentOpsComparableText ($h.stdout + $h.stderr)
          $stored = ConvertTo-AgentOpsComparableText (Read-AgentOpsText (Join-Path $Root $capture['file']))
          $same = ($h.started -and -not $h.timedOut -and $fresh -ceq $stored)
          if (-not $same) { $toolProblems.Add("'$(@($capture['args']) -join ' ')' output differs from $($capture['file']); the line references in the registry may be stale") }
          $helpRows += [ordered]@{ file = $capture['file']; args = @($capture['args']); match = $same }
        }
        if ($toolProblems.Count) { $allOk = $false }
        $tools[$id] = [ordered]@{
          ok = ($toolProblems.Count -eq 0)
          version = [ordered]@{ expected = $expected; actual = $actual; match = $versionMatch }
          help = $helpRows
          problems = $toolProblems.ToArray()
        }
      }
      ConvertTo-AgentOpsOutputJson ([ordered]@{ ok = $allOk; tools = $tools; checkedAt = (Get-Date).ToString('o') })
      if (-not $allOk) { exit 1 }
      break
    }
    'forms' {
      # Every launch form is data (the fixedArgs of a policy entry) and is rendered here by the same code a launch
      # uses, with a fixed probe prompt and without starting anything. A form that breaks the canon, or that cannot be
      # built, is a problem and the exit code is 1.
      Assert-SupportedHost
      $probeText = 'AgentOps launch-form probe. Nothing is started.'
      $probeBytes = $script:AgentOpsUtf8.GetBytes($probeText)
      $probe = [ordered]@{ path = $null; text = $probeText; chars = $probeText.Length; utf8Bytes = $probeBytes.Length; sha256 = (Get-AgentOpsSha256 $probeBytes); sourceEncoding = 'utf-8' }
      $sources = [ordered]@{}
      $seedPath = Join-Path $Root 'seed-policies.json'
      if (Test-Path -LiteralPath $seedPath -PathType Leaf) { $sources['seed'] = $seedPath }
      if (Test-Path -LiteralPath $PolicyPath -PathType Leaf) { $sources['policy'] = $PolicyPath }
      if ($sources.Count -eq 0) { throw "there is no policy file to render: neither $seedPath nor $PolicyPath exists" }
      $problems = [System.Collections.Generic.List[string]]::new()
      $rendered = @()
      foreach ($source in $sources.GetEnumerator()) {
        $doc = $null
        try { $doc = Read-AgentOpsJson $source.Value -Strict } catch { $problems.Add("$($source.Key): $($_.Exception.Message)"); continue }
        if ($doc -isnot [System.Collections.IDictionary] -or $doc['agents'] -isnot [System.Collections.IDictionary]) { $problems.Add("$($source.Key): the file has no agents object"); continue }
        foreach ($entry in $doc['agents'].GetEnumerator()) {
          $name = [string]$entry.Key
          $spec = $entry.Value
          $row = [ordered]@{ source = [string]$source.Key; agent = $name; ok = $false }
          try {
            $plan = New-AgentOpsLaunchPlan -AgentName $name -Spec $spec -Prompt $probe -PromptFilePath (Join-Path $RunsRoot "$name-YYYYMMDD-HHMMSS-xxxxx\prompt.txt") -HostPath $HostPath -Root $Root
            $routing = Get-AgentOpsCanonicalRoute -AgentName $name -Spec $spec
            $family = Get-AgentOpsCanonFamily $name
            $row['ok'] = $true
            $row['canonFamily'] = $(if ($family) { [string]$family['id'] } else { $null })
            $row['provider'] = $routing.provider
            $row['route'] = $routing.route
            $row['model'] = $spec['model']
            $row['effort'] = $spec['effort']
            $row['permissionProfile'] = $spec['permissionProfile']
            $row['promptTransport'] = $plan.promptTransport
            $row['stdin'] = $plan.stdin
            $row['executable'] = $plan.executable
            $row['args'] = $plan.argvDisplay
            # The exact command line Process.Start builds, with the prompt marker standing where the prompt goes.
            $row['commandLine'] = Get-AgentOpsCommandLine $plan.executable $plan.argvDisplay
            $environmentRemoved = @()
            if ($family) { $environmentRemoved = @($family['removeEnvironment']) }
            $row['environmentRemoved'] = $environmentRemoved
          } catch {
            $row['error'] = $_.Exception.Message
            $problems.Add("$($source.Key) / ${name}: $($_.Exception.Message)")
          }
          $rendered += $row
        }
      }
      ConvertTo-AgentOpsOutputJson ([ordered]@{ ok = ($problems.Count -eq 0); problems = $problems.ToArray(); forms = $rendered; pathPrepend = @((Get-AgentOpsCanon)['path']['prepend']); checkedAt = (Get-Date).ToString('o') })
      if ($problems.Count) { exit 1 }
      break
    }
    'reconcile' {
      Assert-SupportedHost
      $sweep = Invoke-RunSweep 'reconcile'
      # ok says that every run record of this state root can be read; a record that cannot is a run nobody sees.
      $allReadable = (@($sweep.unreadable).Count -eq 0)
      ConvertTo-AgentOpsOutputJson ([ordered]@{ ok = $allReadable; reconciled = @($sweep.lost); repaired = @($sweep.repaired); unreadable = @($sweep.unreadable); runsRoot = $RunsRoot; checkedAt = (Get-Date).ToString('o') })
      if (-not $allReadable) { exit 1 }
      break
    }
    { $_ -in @('dry-run', 'launch') } {
      Assert-SupportedHost
      $policies = Read-AgentOpsJson $PolicyPath -Strict
      $spec = Get-AgentPolicyObject $policies $Agent
      if (-not $ProjectDir -or -not (Test-Path -LiteralPath $ProjectDir -PathType Container)) { throw "Project directory not found: $ProjectDir" }
      $projectPath = (Resolve-Path -LiteralPath $ProjectDir).Path
      $prompt = Read-AgentOpsPrompt $PromptFile
      $isLaunch = ($CommandName -eq 'launch')
      # A dry-run shows the run-directory path pattern with the same length a real run id has.
      $id = if ($isLaunch) { New-RunId $Agent } else { "$Agent-YYYYMMDD-HHMMSS-xxxxx" }
      $runDir = Join-Path $RunsRoot $id
      $promptCopy = Join-Path $runDir 'prompt.txt'
      # Every check happens here, before anything is created or started.
      $plan = New-AgentOpsLaunchPlan -AgentName $Agent -Spec $spec -Prompt $prompt -PromptFilePath $promptCopy -HostPath $HostPath -Root $Root
      $warnings = @()
      if ($prompt.sourceEncoding -ne 'utf-8') { $warnings += "prompt file encoding is $($prompt.sourceEncoding); the agent receives it as UTF-8 without a byte-order mark" }
      if ($plan.promptTransport -ceq 'single-argument') {
        # Not a refusal: the brief fits the Windows limit, but say so when it is longer than anything this CLI has
        # been seen to accept as an argument (tool-registry.json records the largest proven size).
        try {
          $proven = (Read-AgentOpsJson $RegistryPath -Strict)['tools'][$Agent]['prompt']['largestPromptProvenEndToEnd']
          if ($proven -is [System.Collections.IDictionary] -and $proven['chars'] -is [long] -and $prompt.chars -gt $proven['chars']) {
            $warnings += "brief is $($prompt.chars) characters; the largest brief proven end to end as a command-line argument for $Agent is $($proven['chars']) characters (run $($proven['run'])). Longer briefs fit the Windows limit but are not measured for this CLI."
          }
        } catch { }
      }
      $routing = Get-AgentOpsCanonicalRoute -AgentName $Agent -Spec $spec
      $display = @($plan.executable) + @($plan.argvDisplay | ForEach-Object { Quote-Display $_ })

      if (-not $isLaunch) {
        ConvertTo-AgentOpsOutputJson ([ordered]@{
          agent = $Agent
          dryRun = $true
          executable = $plan.executable
          wrapper = $plan.wrapper
          promptTransport = $plan.promptTransport
          stdin = $plan.stdin
          args = $plan.argvDisplay
          promptArgIndex = $plan.promptArgIndex
          prompt = [ordered]@{ sourcePath = $prompt.path; chars = $prompt.chars; utf8Bytes = $prompt.utf8Bytes; sha256 = $prompt.sha256; sourceEncoding = $prompt.sourceEncoding; runCopy = $promptCopy }
          commandLine = [ordered]@{ chars = $plan.commandLineChars; limit = $plan.commandLineLimit }
          commandLineDisplay = ($display -join ' ')
          projectDir = $projectPath
          provider = $routing.provider
          route = $routing.route
          model = $spec['model']
          effort = $spec['effort']
          permissionProfile = $spec['permissionProfile']
          warnings = $warnings
        })
        break
      }

      # Before a new run is born, runs of this state root that died without a record are put on record. A sweep that
      # fails never stands in the way of the launch.
      $sweep = [ordered]@{ lost = @(); repaired = @(); unreadable = @() }
      try { $sweep = Invoke-RunSweep 'launch' } catch { }
      foreach ($bad in @($sweep.unreadable)) { $warnings += "the record of run $($bad.runId) cannot be read, so nothing shows that run: $($bad.error)" }

      New-Item -ItemType Directory -Force -Path $runDir | Out-Null
      [System.IO.File]::WriteAllBytes($promptCopy, $script:AgentOpsUtf8.GetBytes($prompt.text))
      Write-AgentOpsJson $plan.argv (Join-Path $runDir 'args.json')
      $meta = [ordered]@{
        runId = $id
        agent = $Agent
        displayName = $spec['displayName']
        status = 'created'
        createdAt = (Get-Date).ToString('o')
        startedAt = $null
        completedAt = $null
        projectDir = $projectPath
        promptFile = $prompt.path
        promptCopy = $promptCopy
        executable = $plan.executable
        runDir = $runDir
        stdoutPath = (Join-Path $runDir 'stdout.log')
        stderrPath = (Join-Path $runDir 'stderr.log')
        runnerPid = $null
        runnerStartTicks = $null
        processId = $null
        processStartTicks = $null
        exitCode = $null
        permissionProfile = $spec['permissionProfile']
        provider = $routing.provider
        route = $routing.route
        model = $spec['model']
        effort = $spec['effort']
        launchForm = 'policies.json'
        promptTransport = $plan.promptTransport
        stdin = $plan.stdin
        wrapper = $plan.wrapper
        promptArgIndex = $plan.promptArgIndex
        promptChars = $prompt.chars
        promptUtf8Bytes = $prompt.utf8Bytes
        promptSha256 = $prompt.sha256
        commandLineChars = $plan.commandLineChars
        ownership = $null
        error = $null
      }

      # The run lock is held from the first write until the runner's id is on record: the runner's own first update
      # waits for it, so the controller can never overwrite something newer.
      $lock = Enter-AgentOpsRunLock $runDir
      $runner = $null
      try {
        [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'controller:launch' -Lock $lock -Create -Set $meta)
        # The runner is started detached and hidden. ArgumentList quotes every element; Start-Process -ArgumentList
        # joins them unquoted and breaks on a path with a space (measured).
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.FileName = $HostPath
        $psi.UseShellExecute = $true
        $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
        $psi.WorkingDirectory = $projectPath
        foreach ($a in (@($script:AgentOpsWrapperHostArgs) + @($RunnerPath, '-RunDir', $runDir))) { [void]$psi.ArgumentList.Add($a) }
        try { $runner = [System.Diagnostics.Process]::Start($psi) }
        catch {
          $launchError = "Could not start the run runner: $($_.Exception.GetBaseException().Message)"
          [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'controller:launch' -Lock $lock -Set @{ status = 'launch-error'; failureKind = 'launch-error'; error = $launchError; completedAt = (Get-Date).ToString('o') })
          throw $launchError
        }
        $runnerTicks = $null
        try { $runnerTicks = [string]$runner.StartTime.ToFileTimeUtc() } catch { }
        [void](Update-AgentOpsRunMeta -RunDir $runDir -Actor 'controller:launch' -Lock $lock -Set @{ status = 'starting'; runnerPid = $runner.Id; runnerStartTicks = $runnerTicks })
      } finally { Exit-AgentOpsRunLock $lock }
      ConvertTo-AgentOpsOutputJson ([ordered]@{
        launched = $true; runId = $id; runDir = $runDir; runnerPid = $runner.Id; status = 'starting'
        promptTransport = $plan.promptTransport; stdin = $plan.stdin; promptSha256 = $prompt.sha256; warnings = $warnings
        reconciled = @($sweep.lost); repaired = @($sweep.repaired)
      })
      break
    }
    'status' {
      $r = Load-RunMeta $RunId
      # The run may say it is in progress while none of its processes exists: then what is true gets recorded first.
      $checked = Update-RunIfLost $r.dir 'status'
      $m = $checked.meta
      $state = $checked.state
      $stdoutTail = @()
      $stderrTail = @()
      if (Test-Path -LiteralPath $m['stdoutPath']) { $stdoutTail = @(Get-Content -LiteralPath $m['stdoutPath'] -Tail 8 -ErrorAction SilentlyContinue | ForEach-Object { [string]$_ }) }
      if (Test-Path -LiteralPath $m['stderrPath']) { $stderrTail = @(Get-Content -LiteralPath $m['stderrPath'] -Tail 8 -ErrorAction SilentlyContinue | ForEach-Object { [string]$_ }) }
      $survivorsAlive = Get-AgentOpsLiveSurvivors $m
      ConvertTo-AgentOpsOutputJson ([ordered]@{
        runId = $m['runId']; agent = $m['agent']; status = $m['status']
        childRunning = ($state.child -ceq 'match'); runnerRunning = ($state.runner -ceq 'match')
        processCheck = [ordered]@{ runner = $state.runner; agent = $state.child; identity = $state.identity }
        processId = $m['processId']; runnerPid = $m['runnerPid']; exitCode = $m['exitCode']; projectDir = $m['projectDir']
        provider = $m['provider']; route = $m['route']; model = $m['model']; effort = $m['effort']
        launchForm = $m['launchForm']; canonNote = $m['canonNote']
        promptTransport = $m['promptTransport']; failureKind = $m['failureKind']; error = $m['error']
        outputDrain = $m['outputDrain']; survivorsAlive = $survivorsAlive
        stdoutTail = $stdoutTail; stderrTail = $stderrTail; doneMarker = (Test-Path -LiteralPath (Join-Path $m['runDir'] 'DONE.txt'))
        blockedMarker = (Test-Path -LiteralPath (Join-Path $m['runDir'] 'BLOCKED.txt'))
      })
      break
    }
    'tail' {
      $r = Load-RunMeta $RunId
      $m = $r.meta
      Write-Output "=== stdout ($($m['stdoutPath'])) ==="
      if (Test-Path -LiteralPath $m['stdoutPath']) { Get-Content -LiteralPath $m['stdoutPath'] -Tail $Tail }
      Write-Output "=== stderr ($($m['stderrPath'])) ==="
      if (Test-Path -LiteralPath $m['stderrPath']) { Get-Content -LiteralPath $m['stderrPath'] -Tail $Tail }
      break
    }
    'stop' {
      # stop acts only on a run that is still in progress, only on processes whose identity (process id AND
      # creation time, or membership of the run's job object) proves they belong to this run, and on all of them:
      # the agent, its descendants and the runner. A finished run is never touched.
      Assert-SupportedHost
      $r = Load-RunMeta $RunId
      $result = $null
      $lock = Enter-AgentOpsRunLock $r.dir
      try {
        $m = Read-AgentOpsRunMeta $r.dir
        $status = [string]$m['status']
        if (Test-AgentOpsTerminalStatus $status) {
          $result = [ordered]@{ stopped = $false; noop = $true; runId = $RunId; status = $status; reason = "the run is already $status; nothing was changed"; processesStopped = @(); survivorsAlive = (Get-AgentOpsLiveSurvivors $m) }
        } else {
          Initialize-AgentOpsNative
          $state = Get-AgentOpsRunProcessState $m
          $unverifiable = @()
          if ($state.runner -ceq 'unknown') { $unverifiable += "runner process id $($m['runnerPid'])" }
          if ($state.child -ceq 'unknown') { $unverifiable += "agent process id $($m['processId'])" }
          if ($unverifiable.Count) {
            throw "stop refused: cannot verify that $($unverifiable -join ' and ') still belongs to run $RunId (a process with that id is alive, but its identity cannot be confirmed from run.json). Nothing was stopped and run.json was not changed. Check the process yourself before ending it."
          }
          $mechanism = $null
          $stoppedRows = @()
          $remaining = 0
          $ownership = $m['ownership']
          if ($state.runner -ceq 'match' -and $ownership -is [System.Collections.IDictionary] -and $ownership['jobName'] -is [string]) {
            $jobResult = Stop-AgentOpsRunJob -JobName $ownership['jobName'] -RunnerPid $m['runnerPid'] -RunnerTicks $state.runnerTicks
            if ($null -ne $jobResult) { $mechanism = 'job-object'; $stoppedRows = @($jobResult.stopped); $remaining = [int]$jobResult.remaining }
          }
          if (-not $mechanism) {
            $tree = Stop-AgentOpsProcessTree -Roots (Get-RecordedMembers $m $state)
            $mechanism = 'process-identity'
            $stoppedRows = @($tree.stopped)
            $remaining = @($tree.remaining).Count
          }
          if ($remaining -gt 0) { throw "stop could not end $remaining process(es) of run $RunId in time; run.json was not changed. Run status and stop again." }
          $processes = @($stoppedRows | ForEach-Object { [ordered]@{ pid = [int]$_.pid; name = [string]$_.name } })
          if ($processes.Count -eq 0) {
            # Nothing of this run was alive: there was nothing to stop. Record that the run was lost, not "stopped".
            $lost = Set-RunLost $r.dir $lock $m 'stop' @()
            $result = [ordered]@{ stopped = $false; noop = $false; reconciled = $true; runId = $RunId; status = [string]$lost.meta['status']; reason = [string]$lost.meta['error']; processesStopped = @() }
          } else {
            $now = (Get-Date).ToString('o')
            $written = Update-AgentOpsRunMeta -RunDir $r.dir -Actor 'controller:stop' -Lock $lock -Set ([ordered]@{
              status = 'stopped'; completedAt = $now
              stop = [ordered]@{ at = $now; previousStatus = $status; mechanism = $mechanism; processes = $processes }
            })
            if (-not $written.applied) { throw "stop ended the processes of run $RunId but could not record it: $($written.reason)" }
            $result = [ordered]@{ stopped = $true; noop = $false; runId = $RunId; status = 'stopped'; mechanism = $mechanism; processesStopped = @($processes | ForEach-Object { $_.pid }); processes = $processes }
          }
        }
      } finally { Exit-AgentOpsRunLock $lock }
      ConvertTo-AgentOpsOutputJson $result
      break
    }
    default { throw "Unknown command '$Command'. Run without arguments for help." }
  }
} catch {
  $message = $_.Exception.Message
  [Console]::Error.WriteLine("agentctl $CommandName failed: $message")
  ConvertTo-AgentOpsOutputJson ([ordered]@{ ok = $false; command = $CommandName; error = $message })
  exit 1
}
