# AgentOps shared library: exact JSON I/O, run metadata protocol, process ownership, prompt handling, policy
# validation and launch construction.
# Dot-sourced by agentctl.ps1, agent-runner.ps1 and the suites under tests\. Requires PowerShell 7+ (pwsh).
# Keep this file ASCII-only. Every rule below that says "measured" is reproduced by tests\Test-AgentOps.ps1 or
# tests\Test-AgentOps-Adoption.ps1 and described, with its evidence, in tool-registry.json.

$script:AgentOpsUtf8 = [System.Text.UTF8Encoding]::new($false)
$script:AgentOpsTransports = @('prompt-file', 'single-argument', 'stdin')
# CreateProcess takes at most 32767 characters including the terminator. Measured: a 32766-character command line
# starts and arrives intact, 32767 fails in Process.Start with "The filename or extension is too long".
$script:AgentOpsMaxCommandLineChars = 32766
# The only sanctioned way to run a PowerShell script as an agent: <pwsh> -NoProfile -ExecutionPolicy Bypass -File <script>.
$script:AgentOpsWrapperHostArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File')
$script:AgentOpsShellHosts = @('pwsh', 'powershell', 'powershell_ise', 'cmd', 'bash', 'sh', 'zsh', 'wsl', 'wscript', 'cscript', 'mshta')
$script:AgentOpsInterpreters = @('node', 'python', 'pythonw', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php')
$script:AgentOpsAgentKeys = @('displayName', 'versionMeasured', 'executable', 'shimObserved', 'prefixArgs', 'fixedArgs', 'promptTransport',
  'provider', 'route', 'model', 'fallbackModel', 'effort', 'permissionProfile', 'scopeNote', 'notes', 'testOnly')
# Characters PowerShell's -File argument binder treats as a parameter dash (hyphen, en dash, em dash, horizontal bar).
$script:AgentOpsDashChars = @([char]0x2D, [char]0x2013, [char]0x2014, [char]0x2015)
# A policy argument may name a file inside the toolkit folder as {{AGENTOPS_ROOT}}\<relative path>. The controller
# replaces the token with the folder agentctl.ps1 lives in, so the toolkit can be copied or moved without edits.
$script:AgentOpsRootToken = '{{AGENTOPS_ROOT}}'
$script:AgentOpsPlaceholders = @('{{PROMPT}}', '{{PROMPT_FILE}}', '{{AGENTOPS_ROOT}}')
# The vocabulary the Jarvis importer also accepts (agentpolicy.mjs PERMISSION_PROFILES).
$script:AgentOpsPermissionProfiles = @('read-only', 'workspace-edit', 'local-test-only', 'high-automation', 'operator-approved-full-control')
$script:AgentOpsApprovalKeys = @('approvedBy', 'approvedAt', 'scope')
# Field limits of the policy file's other reader, the Jarvis importer (showcase\tauri\sidecar\agentpolicy.mjs:
# validatePolicyInput, parseAgentOpsRegistry). validate and probe apply the same limits, so a policy that passes here
# is not turned away there for the size or shape of a field. tests\Test-AgentOps-Adoption.ps1 -JarvisImporter <path>
# checks every one of them against the importer itself: one case at the limit, one a step past it.
$script:AgentOpsSharedLimits = [ordered]@{
  displayNameChars = 100; modelChars = 120; notesChars = 400; scopeMinChars = 10; scopeMaxChars = 400
  prefixArgsCount = 20; fixedArgsCount = 40; argumentChars = 500; executableChars = 500
  effortPattern = '\A[A-Za-z0-9][A-Za-z0-9_-]{0,31}\z'
  # Single-line fields hold no control character at all; free-text fields may hold tabs and line breaks.
  lineControlPattern = '[\x00-\x1f\x7f]'
  textControlPattern = '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]'
}
# Run states that may still change, in the only order they may be entered. Every other status is terminal:
# nothing changes the run afterwards.
$script:AgentOpsStatusRank = @{ 'created' = 0; 'starting' = 1; 'running' = 2 }
# After the agent exits, the runner waits this long for the output pipes to reach end-of-file before it records the
# result. A descendant that inherited the pipes keeps them open for as long as it lives (measured).
$script:AgentOpsOutputDrainMs = 5000

# ---------------------------------------------------------------------------------------------- JSON (exact)
# ConvertFrom-Json turns date-looking strings into DateTime values (measured: a 25-character argument arrived as 19
# characters). Everything AgentOps reads goes through System.Text.Json instead, which returns strings unchanged.
function ConvertFrom-AgentOpsJsonElement {
  param([System.Text.Json.JsonElement]$Element)
  switch ($Element.ValueKind) {
    ([System.Text.Json.JsonValueKind]::Object) {
      $o = [ordered]@{}
      foreach ($p in $Element.EnumerateObject()) {
        if ($o.Contains($p.Name)) { throw "duplicate key '$($p.Name)'" }
        $o[$p.Name] = ConvertFrom-AgentOpsJsonElement $p.Value
      }
      return $o
    }
    ([System.Text.Json.JsonValueKind]::Array) {
      $list = [System.Collections.Generic.List[object]]::new()
      foreach ($i in $Element.EnumerateArray()) { $list.Add((ConvertFrom-AgentOpsJsonElement $i)) }
      return , $list.ToArray()
    }
    ([System.Text.Json.JsonValueKind]::String) { return $Element.GetString() }
    ([System.Text.Json.JsonValueKind]::Number) {
      $whole = [long]0
      if ($Element.TryGetInt64([ref]$whole)) { return $whole }
      return $Element.GetDouble()
    }
    ([System.Text.Json.JsonValueKind]::True) { return $true }
    ([System.Text.Json.JsonValueKind]::False) { return $false }
    default { return $null }
  }
}

function Read-AgentOpsBytes([string]$Path) {
  $fs = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  try {
    $buffer = [System.IO.MemoryStream]::new()
    $fs.CopyTo($buffer)
    return , $buffer.ToArray()
  } finally { $fs.Dispose() }
}

function ConvertFrom-AgentOpsUtf8([byte[]]$Bytes, [string]$Label, [switch]$AllowBom) {
  # Strict decoding: bytes that are not UTF-8 are an error, never a silently substituted character.
  $offset = 0
  if ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF) {
    if (-not $AllowBom) { throw "$Label starts with a UTF-8 byte-order mark; save it as UTF-8 without a byte-order mark" }
    $offset = 3
  } elseif ($Bytes.Length -ge 2 -and (($Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) -or ($Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF))) {
    throw "$Label starts with a UTF-16 byte-order mark; UTF-8 without a byte-order mark is required"
  }
  try { return [System.Text.UTF8Encoding]::new($false, $true).GetString($Bytes, $offset, $Bytes.Length - $offset) }
  catch { throw "$Label is not valid UTF-8 (it contains bytes that are not UTF-8 text)" }
}

function Read-AgentOpsText([string]$Path) {
  # Tolerant text read for help captures and the brief template (never for JSON).
  $fs = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  try {
    $reader = [System.IO.StreamReader]::new($fs, $script:AgentOpsUtf8, $true)
    return $reader.ReadToEnd()
  } finally { $fs.Dispose() }
}

function Read-AgentOpsJson([string]$Path, [switch]$Strict) {
  # Returns ordered dictionaries / arrays / exact strings.
  # -Strict (policies.json, tool-registry.json): UTF-8 without byte-order mark; a content error fails at once.
  # Otherwise (run.json, which older controllers wrote non-atomically): a UTF-8 byte-order mark is tolerated and a
  # read that fails is retried. Invalid UTF-8 is rejected in both modes.
  $leaf = Split-Path -Leaf $Path
  $last = $null
  for ($attempt = 0; $attempt -lt 6; $attempt++) {
    $bytes = $null
    try { $bytes = Read-AgentOpsBytes $Path }
    catch { $last = $_.Exception.GetBaseException().Message; Start-Sleep -Milliseconds 60; continue }
    $doc = $null
    try {
      $text = ConvertFrom-AgentOpsUtf8 $bytes $leaf -AllowBom:(-not $Strict)
      $doc = [System.Text.Json.JsonDocument]::Parse($text)
      return (ConvertFrom-AgentOpsJsonElement $doc.RootElement)
    } catch {
      $last = $_.Exception.GetBaseException().Message
      if ($Strict) { break }
      Start-Sleep -Milliseconds 60
    } finally { if ($doc) { $doc.Dispose() } }
  }
  throw "Cannot read JSON file ${Path}: $last"
}

function Read-AgentOpsStringArray([string]$Path) {
  # argv files: a JSON array whose elements are all strings, returned exactly as written.
  $text = ConvertFrom-AgentOpsUtf8 (Read-AgentOpsBytes $Path) (Split-Path -Leaf $Path)
  $doc = [System.Text.Json.JsonDocument]::Parse($text)
  try {
    if ($doc.RootElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Array) { throw "$Path must contain a JSON array of strings." }
    $list = [System.Collections.Generic.List[string]]::new()
    foreach ($el in $doc.RootElement.EnumerateArray()) {
      if ($el.ValueKind -ne [System.Text.Json.JsonValueKind]::String) { throw "$Path contains an element that is not a string; argv must be strings only." }
      $list.Add($el.GetString())
    }
    return , $list.ToArray()
  } finally { $doc.Dispose() }
}

function Write-AgentOpsFileAtomic([string]$Path, [byte[]]$Bytes, [int]$TimeoutMs = 30000) {
  # A reader must never see a half-written file: the bytes go to a sibling temp file, are flushed to disk, and the
  # temp file is renamed over the target. Windows refuses that rename while any other process has the target open
  # (measured, with and without delete sharing), so it is retried until the readers have closed the file.
  $tmp = '{0}.tmp-{1}-{2}' -f $Path, $PID, [guid]::NewGuid().ToString('N').Substring(0, 8)
  try {
    $fs = [System.IO.FileStream]::new($tmp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try { $fs.Write($Bytes, 0, $Bytes.Length); $fs.Flush($true) } finally { $fs.Dispose() }
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    while ($true) {
      try { [System.IO.File]::Move($tmp, $Path, $true); return }
      catch {
        if ($timer.ElapsedMilliseconds -ge $TimeoutMs) { throw "Could not replace $Path within $TimeoutMs ms (another process keeps it open): $($_.Exception.GetBaseException().Message)" }
        Start-Sleep -Milliseconds 15
      }
    }
  } finally {
    if (Test-Path -LiteralPath $tmp -PathType Leaf) { try { [System.IO.File]::Delete($tmp) } catch { } }
  }
}

function Write-AgentOpsJson($Value, [string]$Path) {
  # Files that exist before anything else can read them (args.json). run.json goes through Update-AgentOpsRunMeta.
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir -PathType Container)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  Write-AgentOpsFileAtomic $Path ($script:AgentOpsUtf8.GetBytes((ConvertTo-Json -InputObject $Value -Depth 12)))
}

function ConvertTo-AgentOpsOutputJson($Value) {
  # Machine-readable stdout: non-ASCII is escaped so the bytes do not depend on the console code page.
  return (ConvertTo-Json -InputObject $Value -Depth 10 -EscapeHandling EscapeNonAscii)
}

function Get-AgentOpsSha256([byte[]]$Bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { return -join ($sha.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
}

# ---------------------------------------------------------------------------------------------- run metadata
# One protocol for every writer of run.json (controller and runner):
#   1. take the run lock (an exclusively opened file; Windows releases it when the holder exits or is killed);
#   2. read the latest run.json;
#   3. apply a patch: only the fields this writer owns, never a whole object held in memory;
#   4. the status may only move forward (created -> starting -> running -> terminal) and a terminal run is final;
#   5. write a temp file, flush it, rename it over run.json; release the lock.
# Readers take no lock: they always find a complete old or a complete new file.
function Test-AgentOpsTerminalStatus([string]$Status) {
  return -not $script:AgentOpsStatusRank.ContainsKey($Status)
}

function Enter-AgentOpsRunLock([string]$RunDir, [int]$TimeoutMs = 30000) {
  if (-not (Test-Path -LiteralPath $RunDir -PathType Container)) { throw "Run directory not found: $RunDir" }
  $path = Join-Path $RunDir 'run.lock'
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    try {
      return [System.IO.FileStream]::new($path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None, 1, [System.IO.FileOptions]::DeleteOnClose)
    } catch {
      if ($timer.ElapsedMilliseconds -ge $TimeoutMs) { throw "Could not lock the run metadata in $RunDir within $TimeoutMs ms: $($_.Exception.GetBaseException().Message)" }
      Start-Sleep -Milliseconds 15
    }
  }
}

function Exit-AgentOpsRunLock($Lock) {
  if ($Lock) { try { $Lock.Dispose() } catch { } }
}

function Read-AgentOpsRunMeta([string]$RunDir) {
  return (Read-AgentOpsJson (Join-Path $RunDir 'run.json'))
}

function Update-AgentOpsRunMeta {
  # Returns @{ applied; reason; meta }. applied = $false means the patch was refused as a whole and nothing was
  # written (the run is terminal, is not in one of -RequireStatus, or the patch would move the status backwards).
  # A caller that needs read-modify-write passes the lock it already holds (-Lock).
  param(
    [Parameter(Mandatory = $true)][string]$RunDir,
    [Parameter(Mandatory = $true)][string]$Actor,
    [System.Collections.IDictionary]$Set = @{},
    [string[]]$RequireStatus,
    $Lock,
    [switch]$Create,
    [int]$TimeoutMs = 30000
  )
  $own = $false
  if (-not $Lock) { $Lock = Enter-AgentOpsRunLock $RunDir $TimeoutMs; $own = $true }
  try {
    $path = Join-Path $RunDir 'run.json'
    # Temp files of a writer that died mid-update. Safe to remove: the lock is held, so no writer is active.
    foreach ($stale in @(Get-ChildItem -LiteralPath $RunDir -Filter 'run.json.tmp-*' -File -Force -ErrorAction SilentlyContinue)) {
      try { [System.IO.File]::Delete($stale.FullName) } catch { }
    }
    $current = $null
    if ($Create) {
      if (Test-Path -LiteralPath $path) { throw "run.json already exists in $RunDir" }
      $current = [ordered]@{}
    } else {
      $current = Read-AgentOpsJson $path
      if ($current -isnot [System.Collections.IDictionary]) { throw "run.json in $RunDir is not a JSON object" }
      $status = [string]$current['status']
      if (Test-AgentOpsTerminalStatus $status) { return [ordered]@{ applied = $false; reason = "the run is already $status"; meta = $current } }
      if ($RequireStatus -and $RequireStatus -cnotcontains $status) {
        return [ordered]@{ applied = $false; reason = "the run is already $status (expected: $($RequireStatus -join ', '))"; meta = $current }
      }
      if ($Set.Contains('status')) {
        $next = [string]$Set['status']
        if (-not (Test-AgentOpsTerminalStatus $next) -and $script:AgentOpsStatusRank[$next] -lt $script:AgentOpsStatusRank[$status]) {
          return [ordered]@{ applied = $false; reason = "the run is already $status; it cannot go back to $next"; meta = $current }
        }
      }
    }
    foreach ($key in @($Set.Keys)) { $current[[string]$key] = $Set[$key] }
    $revision = [long]0
    if ($current.Contains('revision') -and $current['revision'] -is [long]) { $revision = $current['revision'] }
    $current['revision'] = $revision + 1
    $current['updatedAt'] = (Get-Date).ToString('o')
    $current['updatedBy'] = $Actor
    Write-AgentOpsFileAtomic $path ($script:AgentOpsUtf8.GetBytes((ConvertTo-Json -InputObject $current -Depth 12))) $TimeoutMs
    return [ordered]@{ applied = $true; reason = $null; meta = $current }
  } finally {
    if ($own) { Exit-AgentOpsRunLock $Lock }
  }
}

function Get-AgentOpsByteOrderMark([byte[]]$Bytes) {
  # The Unicode byte-order mark some bytes start with, with a strict decoder for what follows it; $null for none.
  if ($null -eq $Bytes) { return $null }
  if ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF) { return [ordered]@{ name = 'UTF-8'; length = 3; decoder = [System.Text.UTF8Encoding]::new($false, $true) } }
  if ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) { return [ordered]@{ name = 'UTF-16 LE'; length = 2; decoder = [System.Text.UnicodeEncoding]::new($false, $false, $true) } }
  if ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF) { return [ordered]@{ name = 'UTF-16 BE'; length = 2; decoder = [System.Text.UnicodeEncoding]::new($true, $false, $true) } }
  return $null
}

function Repair-AgentOpsRunRecordEncoding([string]$RunDir) {
  # A run record is UTF-8 without a byte-order mark, because that is the only form all of its readers take: Jarvis
  # reads it with a plain JSON parser, to which a record that starts with a mark does not exist. Read-AgentOpsJson
  # tolerates a UTF-8 mark, so a record written by anything but this library (Windows PowerShell 5.1 writes a mark
  # with Set-Content -Encoding UTF8 and UTF-16 with Out-File and ">") would be a run this toolkit sees and Jarvis
  # does not. Such a record is rewritten under the run lock: the same text, as UTF-8 without a mark.
  # Returns $true when it rewrote the record. Throws for a marked record whose text is not a JSON object.
  $path = Join-Path $RunDir 'run.json'
  if (-not (Get-AgentOpsByteOrderMark (Read-AgentOpsBytes $path))) { return $false }
  $lock = Enter-AgentOpsRunLock $RunDir
  try {
    $bytes = Read-AgentOpsBytes $path
    $mark = Get-AgentOpsByteOrderMark $bytes
    if (-not $mark) { return $false }
    $text = $null
    try { $text = $mark.decoder.GetString($bytes, $mark.length, $bytes.Length - $mark.length) }
    catch { throw "run.json in $RunDir starts with a $($mark.name) byte-order mark but is not valid $($mark.name) text" }
    $doc = $null
    try { $doc = [System.Text.Json.JsonDocument]::Parse($text) }
    catch { throw "run.json in $RunDir starts with a $($mark.name) byte-order mark and is not JSON: $($_.Exception.GetBaseException().Message)" }
    try { if ($doc.RootElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) { throw "run.json in $RunDir is not a JSON object" } }
    finally { $doc.Dispose() }
    Write-AgentOpsFileAtomic $path ($script:AgentOpsUtf8.GetBytes($text))
    return $true
  } finally { Exit-AgentOpsRunLock $lock }
}

# ---------------------------------------------------------------------------------------------- process identity
# A process id alone identifies nothing: Windows hands the same id to a new process after the old one is gone.
# A process is "the one this run started" only when its id AND its creation time match what was recorded.
function Get-AgentOpsStartTicks($ProcId) {
  # Creation time (UTC FILETIME) of the live process with this id. 0 = no such live process.
  # -1 = it exists but cannot be inspected (another account or a protected process).
  if ($null -eq $ProcId -or "$ProcId" -notmatch '^\d{1,9}$' -or [int]"$ProcId" -le 0) { return [long]0 }
  $id = [int]"$ProcId"
  # Exact answer from the Windows API when the native helper is loaded (stop always loads it).
  if ('AgentOps.Native' -as [type]) { return [AgentOps.Native]::GetStartTicks($id) }
  # Without it: .NET. Measured: for a process that cannot be opened (System, csrss) Process.HasExited answers True
  # and StartTime is unavailable, so "exited" is believed only after the start time could be read.
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $p = $null
    try { $p = [System.Diagnostics.Process]::GetProcessById($id) } catch { return [long]0 }
    try {
      $start = $p.StartTime
      if ($null -ne $start) {
        if ($p.HasExited) { return [long]0 }
        return $start.ToFileTimeUtc()
      }
    } catch { } finally { $p.Dispose() }
    Start-Sleep -Milliseconds 30
  }
  return [long]-1
}

function Get-AgentOpsRunProcessState($Meta) {
  # Decides, for the runner and the agent process recorded in run.json, whether that very process is alive:
  #   match   = alive and verified;  absent = gone (no such process, or the id belongs to another process now);
  #   unknown = something with that id is alive and it cannot be verified either way.
  # Returns @{ runner; child; runnerTicks; childTicks; identity }.
  $state = [ordered]@{ runner = 'absent'; child = 'absent'; runnerTicks = [long]0; childTicks = [long]0; identity = 'recorded' }
  $runnerPid = $Meta['runnerPid']
  $childPid = $Meta['processId']
  $recorded = ($Meta.Contains('revision') -or $Meta['runnerStartTicks'] -is [string] -or $Meta['processStartTicks'] -is [string])
  if ($recorded) {
    foreach ($pair in @(@('runner', $runnerPid, $Meta['runnerStartTicks'], 'runnerTicks'), @('child', $childPid, $Meta['processStartTicks'], 'childTicks'))) {
      if (-not $pair[1]) { continue }
      $live = Get-AgentOpsStartTicks $pair[1]
      if ($live -eq 0) { continue }
      if ($live -lt 0 -or $pair[2] -isnot [string] -or $pair[2] -cnotmatch '^\d+$') { $state[$pair[0]] = 'unknown'; continue }
      if ("$live" -ceq $pair[2]) { $state[$pair[0]] = 'match'; $state[$pair[3]] = $live }
    }
    return $state
  }
  # Metadata written by the controller before process identity was recorded: process ids only.
  # The runner is verified by its command line (it names this run's directory); the agent only as a child of that
  # verified runner. An agent whose runner is gone cannot be told apart from a stranger with a reused id.
  $state.identity = 'legacy'
  $runnerRow = $null
  if ($runnerPid) {
    $live = Get-AgentOpsStartTicks $runnerPid
    if ($live -lt 0) { $state.runner = 'unknown' }
    elseif ($live -gt 0) {
      $runnerRow = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]"$runnerPid")" -ErrorAction SilentlyContinue
      if ($runnerRow -and $null -eq $runnerRow.CommandLine) { $state.runner = 'unknown' }
      elseif ($runnerRow -and $runnerRow.CommandLine.Contains('agent-runner.ps1') -and $runnerRow.CommandLine.Contains([string]$Meta['runDir'])) { $state.runner = 'match'; $state.runnerTicks = $live }
    }
  }
  if ($childPid) {
    $live = Get-AgentOpsStartTicks $childPid
    if ($live -lt 0) { $state.child = 'unknown' }
    elseif ($live -gt 0) {
      if ($state.runner -ceq 'match') {
        $childRow = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]"$childPid")" -ErrorAction SilentlyContinue
        if ($childRow -and [int]$childRow.ParentProcessId -eq [int]"$runnerPid" -and $live -ge $state.runnerTicks) { $state.child = 'match'; $state.childTicks = $live }
      } else { $state.child = 'unknown' }
    }
  }
  return $state
}

# ---------------------------------------------------------------------------------------------- process ownership
# The runner creates a named Windows job object and joins it before it starts the agent, so the agent and every
# descendant belong to the run from the moment they are created. `stop` ends the whole job in one call.
# Measured: the job can be opened by name only while the runner (the holder of its handle) is alive. When the
# runner is gone, the owned processes are found by exact identity instead (process id + creation time, walking
# parent links whose creation times are consistent).
$script:AgentOpsNativeSource = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace AgentOps
{
    public sealed class ProcessRow
    {
        public int Pid;
        public int ParentPid;
        public long StartTicks;
        public string Name;
    }

    public static class Native
    {
        const uint JOB_OBJECT_QUERY = 0x0004;
        const uint JOB_OBJECT_TERMINATE = 0x0008;
        const uint PROCESS_TERMINATE = 0x0001;
        const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        const uint TH32CS_SNAPPROCESS = 0x00000002;
        const int ERROR_INVALID_PARAMETER = 87;
        const int ERROR_ALREADY_EXISTS = 183;
        const int ERROR_MORE_DATA = 234;
        const uint STILL_ACTIVE = 259;
        static readonly IntPtr InvalidHandle = new IntPtr(-1);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool TerminateJobObject(IntPtr job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returnLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool TerminateProcess(IntPtr process, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")]
        static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct PROCESSENTRY32W
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        // Creates the run's job object and puts the calling process into it. Fails if the name is already taken.
        public static IntPtr CreateRunJob(string name)
        {
            IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
            int error = Marshal.GetLastWin32Error();
            if (job == IntPtr.Zero) { throw new Win32Exception(error, "CreateJobObject failed: " + new Win32Exception(error).Message); }
            if (error == ERROR_ALREADY_EXISTS)
            {
                CloseHandle(job);
                throw new InvalidOperationException("a job object named " + name + " already exists");
            }
            if (!AssignProcessToJobObject(job, GetCurrentProcess()))
            {
                error = Marshal.GetLastWin32Error();
                CloseHandle(job);
                throw new Win32Exception(error, "AssignProcessToJobObject failed: " + new Win32Exception(error).Message);
            }
            return job;
        }

        // Returns IntPtr.Zero when no job object of that name can be opened.
        public static IntPtr OpenRunJob(string name)
        {
            return OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, false, name);
        }

        public static void CloseJob(IntPtr job)
        {
            if (job != IntPtr.Zero) { CloseHandle(job); }
        }

        public static int[] GetJobProcessIds(IntPtr job)
        {
            int capacity = 64;
            for (int attempt = 0; attempt < 8; attempt++)
            {
                int size = 8 + IntPtr.Size * capacity;
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    bool ok = QueryInformationJobObject(job, 3, buffer, size, IntPtr.Zero);
                    int error = Marshal.GetLastWin32Error();
                    if (!ok && error != ERROR_MORE_DATA) { throw new Win32Exception(error, "QueryInformationJobObject failed: " + new Win32Exception(error).Message); }
                    int assigned = Marshal.ReadInt32(buffer, 0);
                    int listed = Marshal.ReadInt32(buffer, 4);
                    if (ok && listed >= assigned)
                    {
                        int[] ids = new int[listed];
                        for (int i = 0; i < listed; i++) { ids[i] = (int)(long)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size); }
                        return ids;
                    }
                    capacity = Math.Max(capacity * 2, assigned + 16);
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            throw new InvalidOperationException("the job's process list kept growing");
        }

        public static void TerminateJob(IntPtr job, uint exitCode)
        {
            if (!TerminateJobObject(job, exitCode))
            {
                int error = Marshal.GetLastWin32Error();
                throw new Win32Exception(error, "TerminateJobObject failed: " + new Win32Exception(error).Message);
            }
        }

        // Creation time (UTC FILETIME) of a live process. 0 = no such live process. -1 = it exists but cannot be queried.
        public static long GetStartTicks(int pid)
        {
            IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) { return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER ? 0 : -1; }
            try
            {
                uint code;
                if (GetExitCodeProcess(handle, out code) && code != STILL_ACTIVE) { return 0; }
                long creation, exit, kernel, user;
                if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) { return -1; }
                return creation;
            }
            finally { CloseHandle(handle); }
        }

        // True only when the live process with this id was created at exactly this time and belongs to the job.
        public static bool IsInJob(int pid, long startTicks, IntPtr job)
        {
            IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) { return false; }
            try
            {
                long creation, exit, kernel, user;
                if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user) || creation != startTicks) { return false; }
                bool member;
                return IsProcessInJob(handle, job, out member) && member;
            }
            finally { CloseHandle(handle); }
        }

        // Ends one process only if the handle that was opened is the process created at exactly startTicks.
        // 1 = terminated, 0 = no such live process, 2 = the id belongs to a different process (left alone), -1 = failed.
        public static int KillExact(int pid, long startTicks, uint exitCode)
        {
            IntPtr handle = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) { return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER ? 0 : -1; }
            try
            {
                uint code;
                if (GetExitCodeProcess(handle, out code) && code != STILL_ACTIVE) { return 0; }
                long creation, exit, kernel, user;
                if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) { return -1; }
                if (creation != startTicks) { return 2; }
                return TerminateProcess(handle, exitCode) ? 1 : -1;
            }
            finally { CloseHandle(handle); }
        }

        // Every process with its parent id and creation time (0 / -1 as in GetStartTicks).
        public static ProcessRow[] Snapshot()
        {
            List<ProcessRow> rows = new List<ProcessRow>();
            IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot == InvalidHandle)
            {
                int error = Marshal.GetLastWin32Error();
                throw new Win32Exception(error, "CreateToolhelp32Snapshot failed: " + new Win32Exception(error).Message);
            }
            try
            {
                PROCESSENTRY32W entry = new PROCESSENTRY32W();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snapshot, ref entry))
                {
                    do
                    {
                        ProcessRow row = new ProcessRow();
                        row.Pid = (int)entry.th32ProcessID;
                        row.ParentPid = (int)entry.th32ParentProcessID;
                        row.Name = entry.szExeFile;
                        row.StartTicks = row.Pid == 0 ? -1 : GetStartTicks(row.Pid);
                        rows.Add(row);
                        entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                    }
                    while (Process32NextW(snapshot, ref entry));
                }
            }
            finally { CloseHandle(snapshot); }
            return rows.ToArray();
        }
    }
}
'@

function Initialize-AgentOpsNative {
  if ('AgentOps.Native' -as [type]) { return }
  Add-Type -TypeDefinition $script:AgentOpsNativeSource
}

function Get-AgentOpsJobName([string]$RunId) { return "AgentOps-$RunId" }

function Get-AgentOpsOwnedProcesses {
  # Members are (pid, creation time) pairs. A process is owned when its parent id is a member's id and it was
  # created while that member held the id: not before the member was created and, if another process has taken the
  # id since, before that other process was created. Dead members stay in -Members so their orphans are found.
  # Returns the live owned processes, the given members first. Needs Initialize-AgentOpsNative.
  param([object[]]$Members)
  $rows = [AgentOps.Native]::Snapshot()
  $holders = @{}
  foreach ($row in $rows) { $holders[$row.Pid] = $row }
  $set = [ordered]@{}
  foreach ($m in @($Members)) { if ($m) { $set["$([int]$m.pid):$([long]$m.ticks)"] = [ordered]@{ pid = [int]$m.pid; ticks = [long]$m.ticks; name = [string]$m.name } } }
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($row in $rows) {
      if ($row.StartTicks -le 0) { continue }
      $key = "$($row.Pid):$($row.StartTicks)"
      if ($set.Contains($key)) { continue }
      foreach ($member in @($set.Values)) {
        if ($member.pid -ne $row.ParentPid -or $row.StartTicks -lt $member.ticks) { continue }
        $holder = $holders[$member.pid]
        if ($holder -and $holder.StartTicks -ne $member.ticks -and ($holder.StartTicks -le 0 -or $row.StartTicks -ge $holder.StartTicks)) { continue }
        $set[$key] = [ordered]@{ pid = $row.Pid; ticks = $row.StartTicks; name = [string]$row.Name }
        $changed = $true
        break
      }
    }
  }
  $live = [System.Collections.Generic.List[object]]::new()
  foreach ($member in $set.Values) {
    $holder = $holders[$member.pid]
    if ($holder -and $holder.StartTicks -eq $member.ticks) { if (-not $member.name) { $member.name = [string]$holder.Name }; $live.Add($member) }
  }
  return [ordered]@{ live = $live.ToArray(); all = @($set.Values) }
}

function Stop-AgentOpsProcessTree {
  # Ends the given processes and everything descended from them. Each process is ended through a handle on which its
  # creation time was re-checked, so a reused process id is never hit. Members are ended parents first and the walk
  # is repeated until a pass finds nothing alive. Returns @{ stopped = [...]; remaining = [...] }.
  param([object[]]$Roots, [int]$TimeoutMs = 10000)
  Initialize-AgentOpsNative
  $stopped = [ordered]@{}
  $members = @($Roots)
  $remaining = @()
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    $owned = Get-AgentOpsOwnedProcesses -Members $members
    $members = @($owned.all)
    $remaining = @()
    foreach ($member in @($owned.live)) {
      $code = [AgentOps.Native]::KillExact([int]$member.pid, [long]$member.ticks, 1)
      $key = "$($member.pid):$($member.ticks)"
      if ($code -eq 1) { $stopped[$key] = $member }
      if ($code -eq 1 -or $code -eq -1) { $remaining += $member }
    }
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
  } while ($timer.ElapsedMilliseconds -lt $TimeoutMs)
  return [ordered]@{ stopped = @($stopped.Values); remaining = @($remaining) }
}

function Stop-AgentOpsRunJob {
  # Ends every process of the run's job object in one call. Returns $null when the job cannot be used: it cannot be
  # opened by name, or the verified runner is not a member of it. Otherwise @{ stopped = [...]; remaining = <count> }.
  param([string]$JobName, $RunnerPid, [long]$RunnerTicks, [int]$TimeoutMs = 10000)
  Initialize-AgentOpsNative
  $job = [AgentOps.Native]::OpenRunJob($JobName)
  if ($job -eq [IntPtr]::Zero) { return $null }
  try {
    if (-not [AgentOps.Native]::IsInJob([int]"$RunnerPid", $RunnerTicks, $job)) { return $null }
    $names = @{}
    foreach ($row in [AgentOps.Native]::Snapshot()) { $names[$row.Pid] = $row }
    $stopped = @()
    foreach ($id in [AgentOps.Native]::GetJobProcessIds($job)) {
      $row = $names[[int]$id]
      $stopped += [ordered]@{ pid = [int]$id; ticks = $(if ($row) { [long]$row.StartTicks } else { [long]0 }); name = $(if ($row) { [string]$row.Name } else { '' }) }
    }
    [AgentOps.Native]::TerminateJob($job, 1)
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $left = @([AgentOps.Native]::GetJobProcessIds($job)).Count
    while ($left -gt 0 -and $timer.ElapsedMilliseconds -lt $TimeoutMs) {
      Start-Sleep -Milliseconds 50
      $left = @([AgentOps.Native]::GetJobProcessIds($job)).Count
    }
    return [ordered]@{ stopped = @($stopped); remaining = $left }
  } finally { [AgentOps.Native]::CloseJob($job) }
}

function Get-AgentOpsLiveSurvivors($Meta) {
  # Descendants that outlived a finished run (recorded by the runner) and are still that same process now.
  $alive = @()
  if ($Meta['survivors'] -is [array]) {
    foreach ($s in $Meta['survivors']) {
      if ($s -is [System.Collections.IDictionary] -and $s['ticks'] -is [string] -and "$(Get-AgentOpsStartTicks $s['pid'])" -ceq $s['ticks']) {
        $alive += [ordered]@{ pid = $s['pid']; name = $s['name'] }
      }
    }
  }
  return , @($alive)
}

# ---------------------------------------------------------------------------------------------- host
function Get-AgentOpsHostFacts([string]$HostPath) {
  return [ordered]@{
    platform = [string][System.Environment]::OSVersion.Platform
    osVersion = [System.Environment]::OSVersion.Version.ToString()
    psVersion = $PSVersionTable.PSVersion.ToString()
    psEdition = [string]$PSVersionTable.PSEdition
    hostPath = $HostPath
  }
}

function Test-AgentOpsHostFacts($Facts) {
  # What the launch and stop mechanisms rely on. Returns the list of problems (empty = supported host).
  $problems = [System.Collections.Generic.List[string]]::new()
  if ([string]$Facts['platform'] -cne 'Win32NT') { $problems.Add("host platform is '$($Facts['platform'])': AgentOps launch control is built on Windows process creation, command-line rules and job objects, and runs on Windows only") }
  $os = $null
  if (-not [version]::TryParse([string]$Facts['osVersion'], [ref]$os) -or $os.Major -lt 10) { $problems.Add("host OS version is '$($Facts['osVersion'])': Windows 10 or later is required (nested job objects)") }
  $ps = [string]$Facts['psVersion']
  $major = 0
  if ($ps -notmatch '^(\d+)\.' -or -not [int]::TryParse($Matches[1], [ref]$major) -or $major -lt 7 -or [string]$Facts['psEdition'] -cne 'Core') {
    $problems.Add("host is PowerShell $ps ($($Facts['psEdition'])): PowerShell 7 or later (pwsh) is required")
  }
  $hostPath = [string]$Facts['hostPath']
  $why = Get-AgentOpsPathProblem $hostPath
  if ($why -or [System.IO.Path]::GetFileName($hostPath) -ine 'pwsh.exe') {
    $problems.Add("host executable is '$hostPath': the controller must run inside pwsh.exe itself, because it starts the runner and PowerShell script wrappers with its own executable")
  } elseif (-not (Test-Path -LiteralPath $hostPath -PathType Leaf)) { $problems.Add("host executable not found: $hostPath") }
  return $problems.ToArray()
}

# ---------------------------------------------------------------------------------------------- prompt
function Read-AgentOpsPrompt([string]$Path) {
  # One canonical form for every transport: the brief decoded strictly (UTF-8, or UTF-16 with a byte-order mark)
  # and re-encoded as UTF-8 without BOM. The decoding never depends on the PowerShell host.
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Prompt file not found: $Path" }
  $full = (Resolve-Path -LiteralPath $Path).Path
  $bytes = [System.IO.File]::ReadAllBytes($full)
  $encodingName = 'utf-8'
  $offset = 0
  $decoder = [System.Text.UTF8Encoding]::new($false, $true)
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $encodingName = 'utf-8-bom'; $offset = 3 }
  elseif ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) { $encodingName = 'utf-16le-bom'; $offset = 2; $decoder = [System.Text.UnicodeEncoding]::new($false, $false, $true) }
  elseif ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF) { $encodingName = 'utf-16be-bom'; $offset = 2; $decoder = [System.Text.UnicodeEncoding]::new($true, $false, $true) }
  $text = $null
  try { $text = $decoder.GetString($bytes, $offset, $bytes.Length - $offset) }
  catch { throw "Prompt file is not valid UTF-8 (UTF-8, or UTF-16 with a byte-order mark, is required): $full" }
  if ([string]::IsNullOrWhiteSpace($text)) { throw "Prompt file is empty: $full" }
  if ($text.IndexOf([char]0) -ge 0) { throw "Prompt file contains a NUL character (is it UTF-16 without a byte-order mark?): $full" }
  $canonical = $script:AgentOpsUtf8.GetBytes($text)
  return [ordered]@{
    path = $full; text = $text; chars = $text.Length; utf8Bytes = $canonical.Length
    sha256 = (Get-AgentOpsSha256 $canonical); sourceEncoding = $encodingName
  }
}

# ---------------------------------------------------------------------------------------------- command line
function ConvertTo-AgentOpsCommandLineArgument([string]$Argument) {
  # Same quoting .NET applies to ProcessStartInfo.ArgumentList entries (PasteArguments.AppendArgument): quote when the
  # argument is empty or contains whitespace or a quote; double backslashes that precede a quote or the closing quote.
  $needsQuote = ($Argument.Length -eq 0)
  if (-not $needsQuote) {
    foreach ($ch in $Argument.ToCharArray()) { if ([char]::IsWhiteSpace($ch) -or $ch -eq [char]0x22) { $needsQuote = $true; break } }
  }
  if (-not $needsQuote) { return $Argument }
  $escaped = [regex]::Replace($Argument, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)\z', '$1$1')
  return '"' + $escaped + '"'
}

function Get-AgentOpsCommandLine([string]$Executable, [string[]]$ArgumentList) {
  # The exact command line Process.Start builds: the file name always in quotes, then each quoted argument after a space.
  # Measured equal (length and sha256) to what the child reads from GetCommandLine.
  $sb = [System.Text.StringBuilder]::new()
  [void]$sb.Append('"').Append($Executable.Trim()).Append('"')
  foreach ($a in @($ArgumentList)) { [void]$sb.Append(' ').Append((ConvertTo-AgentOpsCommandLineArgument ([string]$a))) }
  return $sb.ToString()
}

# ---------------------------------------------------------------------------------------------- policy validation
function Get-AgentOpsPathProblem([string]$Value) {
  # Returns $null for a clean absolute Windows path, otherwise the reason it is rejected.
  if ($Value -cne $Value.Trim()) { return 'has leading or trailing whitespace' }
  if ($Value -match '[\x00-\x1f]') { return 'contains control characters' }
  if ($Value -match '[&|;<>^%$`"''*?]') { return 'contains shell metacharacters (one of & | ; < > ^ % $ ` " '' * ?)' }
  if ($Value -notmatch '^[A-Za-z]:\\') { return 'is not an absolute path (a drive-letter path with backslashes is required; PATH lookups are not used)' }
  if ($Value.Contains('/')) { return 'mixes forward slashes into a Windows path' }
  if ($Value -match '(^|\\)\.\.(\\|$)') { return 'contains a .. segment' }
  return $null
}

function Test-AgentOpsStartsWithDash([string]$Text) {
  return ($Text.Length -gt 0 -and $script:AgentOpsDashChars -contains $Text[0])
}

function Get-AgentOpsPlaceholderCount([string]$Text, [string]$Token) {
  $count = 0
  $at = $Text.IndexOf($Token, [System.StringComparison]::Ordinal)
  while ($at -ge 0) { $count++; $at = $Text.IndexOf($Token, $at + $Token.Length, [System.StringComparison]::Ordinal) }
  return $count
}

function Resolve-AgentOpsRootToken([string]$Value, [string]$Root) {
  # {{AGENTOPS_ROOT}}\<relative path> -> <toolkit folder>\<relative path>. Returns @{ value; problem; used }.
  $token = $script:AgentOpsRootToken
  if ((Get-AgentOpsPlaceholderCount $Value $token) -eq 0) { return @{ value = $Value; problem = $null; used = $false } }
  $problem = $null
  $rest = ''
  if ((Get-AgentOpsPlaceholderCount $Value $token) -gt 1 -or -not $Value.StartsWith($token + '\', [System.StringComparison]::Ordinal)) {
    $problem = "$token must be the start of the argument, followed by a backslash and a path inside the toolkit folder"
  } else {
    $rest = $Value.Substring($token.Length + 1)
    if ($rest.Length -eq 0) { $problem = "$token must be followed by a path inside the toolkit folder" }
    elseif ($rest.Contains('{{')) { $problem = "$token cannot be combined with another placeholder in the same argument" }
    elseif ($rest -match '(^|\\)\.\.(\\|$)') { $problem = "the $token path contains a .. segment; it must stay inside the toolkit folder" }
    elseif ([string]::IsNullOrWhiteSpace($Root)) { $problem = "$token cannot be resolved: the toolkit folder is not known here" }
    else {
      $why = Get-AgentOpsPathProblem $Root
      if ($why) { $problem = "$token cannot be used because the toolkit folder path ${why}: $Root" }
      elseif ($Root.Contains('{{')) { $problem = "$token cannot be used because the toolkit folder path contains '{{': $Root" }
    }
  }
  if ($problem) { return @{ value = $Value; problem = $problem; used = $true } }
  return @{ value = ($Root.TrimEnd('\') + '\' + $rest); problem = $null; used = $true }
}

function Get-AgentOpsAgentProblems([string]$Name, $Spec, [string]$Root) {
  $problems = [System.Collections.Generic.List[string]]::new()
  if ($Name -cnotmatch '^[a-z0-9][a-z0-9-]{0,39}$') { $problems.Add("agent id '$Name' is malformed (lowercase letters, digits and '-' only; it becomes part of the run id)") }
  if ($Spec -isnot [System.Collections.IDictionary]) { $problems.Add("$Name must be a JSON object"); return $problems.ToArray() }
  foreach ($entry in $Spec.GetEnumerator()) {
    if ($script:AgentOpsAgentKeys -cnotcontains $entry.Key) { $problems.Add("$Name has unknown key '$($entry.Key)' (known: $($script:AgentOpsAgentKeys -join ', '))") }
  }
  foreach ($key in 'displayName', 'permissionProfile') {
    if ($Spec[$key] -isnot [string] -or [string]::IsNullOrWhiteSpace($Spec[$key])) { $problems.Add("$Name missing $key") }
  }
  foreach ($key in 'versionMeasured', 'shimObserved', 'provider', 'route', 'model', 'fallbackModel', 'effort', 'scopeNote', 'notes') {
    if ($Spec.Contains($key) -and $null -ne $Spec[$key] -and $Spec[$key] -isnot [string]) { $problems.Add("$Name $key must be a string or null") }
  }
  # The canon (canon.json): no forbidden route, and for an agent id of a canon family that family's route, model,
  # effort, required arguments and prompt form. A canon that cannot be read is a problem of every agent.
  try {
    $declProvider = if ($Spec.Contains('provider') -and $Spec['provider'] -is [string]) { $Spec['provider'].Trim().ToLowerInvariant() } else { '' }
    $declRoute = if ($Spec.Contains('route') -and $Spec['route'] -is [string]) { $Spec['route'].Trim().ToLowerInvariant() } else { '' }
    $forbidden = Get-AgentOpsForbiddenRouteMessage $declProvider $declRoute
    if ($forbidden) { $problems.Add("$Name uses a forbidden route: $forbidden") }
    foreach ($problem in (Get-AgentOpsCanonAgentProblems $Name $Spec)) { $problems.Add($problem) }
  } catch { $problems.Add("$Name cannot be checked against the canon: $($_.Exception.GetBaseException().Message)") }
  if ($Spec.Contains('testOnly') -and $Spec['testOnly'] -isnot [bool]) { $problems.Add("$Name testOnly must be true or false") }
  $permission = $Spec['permissionProfile']
  if ($permission -is [string] -and -not [string]::IsNullOrWhiteSpace($permission)) {
    if ($script:AgentOpsPermissionProfiles -cnotcontains $permission) { $problems.Add("$Name permissionProfile '$permission' is not one of: $($script:AgentOpsPermissionProfiles -join ', ')") }
    elseif ($Spec['testOnly'] -eq $true -and $permission -cne 'local-test-only') { $problems.Add("$Name is testOnly, so its permissionProfile must be local-test-only (found $permission)") }
    elseif ($Spec['testOnly'] -ne $true -and $permission -ceq 'local-test-only') { $problems.Add("$Name has permissionProfile local-test-only, which is reserved for agents marked testOnly") }
  }

  # --- argument arrays
  $prefix = @()
  $fixed = @()
  $argsOk = $true
  if ($Spec.Contains('prefixArgs')) {
    if ($Spec['prefixArgs'] -isnot [array]) { $problems.Add("$Name prefixArgs must be an array of strings"); $argsOk = $false } else { $prefix = @($Spec['prefixArgs']) }
  }
  if (-not $Spec.Contains('fixedArgs') -or $Spec['fixedArgs'] -isnot [array] -or @($Spec['fixedArgs']).Count -eq 0) {
    $problems.Add("$Name missing fixedArgs (a non-empty array of strings is required)"); $argsOk = $false
  } else { $fixed = @($Spec['fixedArgs']) }
  foreach ($pair in @(@('prefixArgs', $prefix), @('fixedArgs', $fixed))) {
    $index = 0
    foreach ($a in @($pair[1])) {
      if ($a -isnot [string] -or $a.Length -eq 0) { $problems.Add("$Name $($pair[0])[$index] must be a non-empty string"); $argsOk = $false }
      elseif ($a -match '[\x00-\x1f]') { $problems.Add("$Name $($pair[0])[$index] contains control characters"); $argsOk = $false }
      $index++
    }
  }

  # --- placeholders and prompt transport
  # $templates is the launch argv as written (prefixArgs then fixedArgs); $resolved has {{AGENTOPS_ROOT}} replaced.
  $templates = @()
  $resolved = @()
  $rootOk = @()
  $transport = $Spec['promptTransport']
  $transportOk = $false
  if ($transport -isnot [string] -or [string]::IsNullOrWhiteSpace($transport)) { $problems.Add("$Name missing promptTransport (one of: $($script:AgentOpsTransports -join ', '))") }
  elseif ($script:AgentOpsTransports -cnotcontains $transport) { $problems.Add("$Name has unsupported promptTransport '$transport' (supported: $($script:AgentOpsTransports -join ', '))") }
  else { $transportOk = $true }
  if ($argsOk) {
    $promptCount = 0
    $fileCount = 0
    foreach ($pair in @(@('prefixArgs', $prefix), @('fixedArgs', $fixed))) {
      $index = 0
      foreach ($a in @($pair[1])) {
        foreach ($m in [regex]::Matches($a, '\{\{[^{}]*\}\}')) {
          if ($script:AgentOpsPlaceholders -cnotcontains $m.Value) { $problems.Add("$Name $($pair[0]) uses unknown placeholder $($m.Value) (known: $($script:AgentOpsPlaceholders -join ', '))") }
        }
        $r = Resolve-AgentOpsRootToken $a $Root
        if ($r.problem) { $problems.Add("$Name $($pair[0])[$index]: $($r.problem)") }
        $templates += $a
        $resolved += [string]$r.value
        $rootOk += (-not $r.problem)
        $index++
      }
    }
    foreach ($a in $prefix) {
      if ($a.Contains('{{PROMPT}}') -or $a.Contains('{{PROMPT_FILE}}')) { $problems.Add("$Name prefixArgs must not contain a prompt placeholder ({{PROMPT}} and {{PROMPT_FILE}} belong in fixedArgs): $a") }
    }
    foreach ($a in $fixed) {
      $promptCount += Get-AgentOpsPlaceholderCount $a '{{PROMPT}}'
      $fileCount += Get-AgentOpsPlaceholderCount $a '{{PROMPT_FILE}}'
    }
    if ($transportOk) {
      switch ($transport) {
        'prompt-file' {
          if ($fileCount -ne 1) { $problems.Add("$Name promptTransport prompt-file requires exactly one {{PROMPT_FILE}} placeholder in fixedArgs (found $fileCount)") }
          if ($promptCount -ne 0) { $problems.Add("$Name promptTransport prompt-file must not also pass the prompt text: remove {{PROMPT}} from fixedArgs") }
        }
        'single-argument' {
          if ($promptCount -ne 1) { $problems.Add("$Name promptTransport single-argument requires exactly one {{PROMPT}} placeholder in fixedArgs (found $promptCount)") }
          if ($fileCount -ne 0) { $problems.Add("$Name promptTransport single-argument must not also pass a prompt file: remove {{PROMPT_FILE}} from fixedArgs") }
        }
        'stdin' {
          if ($promptCount + $fileCount -ne 0) { $problems.Add("$Name promptTransport stdin must not contain {{PROMPT}} or {{PROMPT_FILE}} placeholders (the prompt is written to the agent's standard input)") }
        }
      }
    } elseif ($promptCount + $fileCount -eq 0) { $problems.Add("$Name fixedArgs has no {{PROMPT}} or {{PROMPT_FILE}} placeholder and no promptTransport says how the prompt is delivered") }
  }

  # --- executable / wrapper
  $exe = $Spec['executable']
  $isWrapper = $false
  if ($exe -isnot [string] -or [string]::IsNullOrWhiteSpace($exe)) { $problems.Add("$Name missing executable") }
  elseif ($exe -ceq 'pwsh') {
    # PowerShell script wrapper. The controller starts its own PowerShell 7 host, so nothing is looked up on PATH.
    # The launch argv (prefixArgs followed by fixedArgs) must begin with the five wrapper arguments, wherever the
    # policy splits them, and the script named after -File is checked in either array.
    $isWrapper = $true
    $shapeOk = ($argsOk -and $templates.Count -ge 5)
    if ($shapeOk) { for ($i = 0; $i -lt 4; $i++) { if ($templates[$i] -cne $script:AgentOpsWrapperHostArgs[$i]) { $shapeOk = $false } } }
    if (-not $shapeOk) { $problems.Add("$Name PowerShell wrapper must use prefixArgs exactly: $($script:AgentOpsWrapperHostArgs -join ' ') <absolute path to a .ps1> (these five arguments may also be split between prefixArgs and the start of fixedArgs; inline -Command / -EncodedCommand forms are not allowed)") }
    elseif ($templates[4].Contains('{{PROMPT}}') -or $templates[4].Contains('{{PROMPT_FILE}}')) { $problems.Add("$Name wrapper script path must not contain a prompt placeholder: $($templates[4])") }
    elseif ($rootOk[4]) {
      $scriptPath = $resolved[4]
      $why = Get-AgentOpsPathProblem $scriptPath
      if ($why) { $problems.Add("$Name wrapper script path ${why}: $scriptPath") }
      elseif ([System.IO.Path]::GetExtension($scriptPath) -ine '.ps1') { $problems.Add("$Name wrapper script must be a .ps1 file: $scriptPath") }
      elseif (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { $problems.Add("$Name wrapper script not found: $scriptPath") }
    }
  } else {
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension(($exe -replace '^.*[\\/]', '')).ToLowerInvariant()
    $why = Get-AgentOpsPathProblem $exe
    if ($script:AgentOpsShellHosts -contains $baseName) {
      $problems.Add("$Name executable '$exe' is a shell host. Shells are never launched directly: for a PowerShell script use executable `"pwsh`" with prefixArgs $($script:AgentOpsWrapperHostArgs -join ' ') <absolute .ps1>; cmd/bash/Windows PowerShell 5.1 wrappers are not supported")
    }
    elseif ($why) { $problems.Add("$Name executable ${why}: $exe") }
    elseif ([System.IO.Path]::GetExtension($exe) -ine '.exe') { $problems.Add("$Name executable must be a native .exe (.cmd/.bat run through cmd.exe, which re-parses arguments; a .ps1 needs the pwsh wrapper): $exe") }
    elseif (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { $problems.Add("$Name executable not found: $exe") }
    elseif ($script:AgentOpsInterpreters -contains $baseName -and $argsOk) {
      $first = if ($resolved.Count) { $resolved[0] } else { '' }
      if ((Get-AgentOpsPathProblem $first) -or -not (Test-Path -LiteralPath $first -PathType Leaf)) {
        $problems.Add("$Name runs the interpreter '$baseName' and must pass an existing script file as its first argument (inline-code flags are not allowed); found: $first")
      }
    }
  }
  if ($isWrapper -and $argsOk) {
    for ($i = 5; $i -lt $templates.Count; $i++) {
      $a = $templates[$i]
      if ((Test-AgentOpsStartsWithDash $a) -and ($a.Contains(':') -or $a.Contains('{{PROMPT}}'))) {
        $problems.Add("$Name fixedArgs element '$a' starts with a dash and contains ':' or an embedded prompt. pwsh -File splits such arguments at the colon (measured), so this form is not allowed behind the PowerShell wrapper")
      }
    }
    if ($transportOk -and $transport -ceq 'stdin') {
      $problems.Add("$Name promptTransport stdin is not allowed behind the PowerShell wrapper: a script that relays piped input re-encodes it (measured: line endings and non-ASCII bytes change)")
    }
  }

  # --- declared model must be what is actually passed
  if ($argsOk) {
    foreach ($key in 'model', 'fallbackModel') {
      $value = $Spec[$key]
      if ($value -is [string] -and $value.Length -gt 0 -and $fixed -cnotcontains $value) { $problems.Add("$Name $key '$value' is declared but is not passed as its own argument in fixedArgs") }
    }
  }
  return $problems.ToArray()
}

function Get-AgentOpsSharedLimitProblems($Policies) {
  # Sizes, counts and characters the Jarvis importer does not accept (see $script:AgentOpsSharedLimits). These are
  # properties of the policy file, not of a launch: validate and probe report them, a launch is not refused for them.
  # Each check is at least as strict as the importer's (it trims some values before measuring; nothing is trimmed here
  # except for the lower bound of scopeNote, where trimming is the stricter reading).
  $problems = [System.Collections.Generic.List[string]]::new()
  if ($Policies -isnot [System.Collections.IDictionary]) { return $problems.ToArray() }
  $limits = $script:AgentOpsSharedLimits
  $why = 'the Jarvis importer, which also reads this file, rejects that'
  $approval = $Policies['approval']
  if ($approval -is [System.Collections.IDictionary] -and $approval['scope'] -is [string]) {
    # The importer gives this text to every agent that has no scopeNote of its own.
    $scope = [string]$approval['scope']
    if ($scope.Length -gt $limits.scopeMaxChars) { $problems.Add("policies.json approval.scope has $($scope.Length) characters; at most $($limits.scopeMaxChars) are allowed ($why for every agent without a scopeNote of its own)") }
    if ($scope -cmatch $limits.textControlPattern) { $problems.Add("policies.json approval.scope contains a control character ($why for every agent without a scopeNote of its own)") }
  }
  $agents = $Policies['agents']
  if ($agents -isnot [System.Collections.IDictionary]) { return $problems.ToArray() }
  foreach ($entry in $agents.GetEnumerator()) {
    $name = [string]$entry.Key
    $spec = $entry.Value
    if ($spec -isnot [System.Collections.IDictionary]) { continue }
    $display = $spec['displayName']
    if ($display -is [string] -and -not [string]::IsNullOrWhiteSpace($display)) {
      if ($display.Length -gt $limits.displayNameChars) { $problems.Add("$name displayName has $($display.Length) characters; at most $($limits.displayNameChars) are allowed ($why)") }
      if ($display -cmatch $limits.lineControlPattern) { $problems.Add("$name displayName must be a single line without control characters ($why)") }
    }
    foreach ($key in 'model', 'fallbackModel') {
      $value = $spec[$key]
      if ($value -isnot [string]) { continue }
      if ([string]::IsNullOrWhiteSpace($value)) { $problems.Add("$name $key must be null or a non-empty string ($why)"); continue }
      if ($value.Length -gt $limits.modelChars) { $problems.Add("$name $key has $($value.Length) characters; at most $($limits.modelChars) are allowed ($why)") }
      if ($value -cmatch $limits.lineControlPattern) { $problems.Add("$name $key must be a single line without control characters ($why)") }
    }
    $effort = $spec['effort']
    if ($effort -is [string] -and $effort -cnotmatch $limits.effortPattern) { $problems.Add("$name effort '$effort' must be one word of 1 to 32 letters, digits, '-' or '_', starting with a letter or digit ($why)") }
    $notes = $spec['notes']
    if ($notes -is [string]) {
      if ($notes.Length -gt $limits.notesChars) { $problems.Add("$name notes has $($notes.Length) characters; at most $($limits.notesChars) are allowed ($why)") }
      if ($notes -cmatch $limits.textControlPattern) { $problems.Add("$name notes contains a control character (tabs and line breaks are fine; $why)") }
    }
    $scopeNote = $spec['scopeNote']
    if ($scopeNote -is [string] -and -not [string]::IsNullOrWhiteSpace($scopeNote)) {
      # A blank scopeNote is not an error: the importer then uses approval.scope.
      $trimmed = $scopeNote.Trim().Length
      if ($trimmed -lt $limits.scopeMinChars) { $problems.Add("$name scopeNote has $trimmed characters; between $($limits.scopeMinChars) and $($limits.scopeMaxChars) are allowed ($why)") }
      elseif ($scopeNote.Length -gt $limits.scopeMaxChars) { $problems.Add("$name scopeNote has $($scopeNote.Length) characters; between $($limits.scopeMinChars) and $($limits.scopeMaxChars) are allowed ($why)") }
      if ($scopeNote -cmatch $limits.textControlPattern) { $problems.Add("$name scopeNote contains a control character ($why)") }
    }
    foreach ($pair in @(@('prefixArgs', $limits.prefixArgsCount), @('fixedArgs', $limits.fixedArgsCount))) {
      $list = $spec[$pair[0]]
      if ($list -isnot [array]) { continue }
      if (@($list).Count -gt $pair[1]) { $problems.Add("$name $($pair[0]) has $(@($list).Count) items; at most $($pair[1]) are allowed ($why)") }
      $index = 0
      foreach ($a in @($list)) {
        if ($a -is [string]) {
          if ($a.Length -gt $limits.argumentChars) { $problems.Add("$name $($pair[0])[$index] has $($a.Length) characters; at most $($limits.argumentChars) are allowed ($why)") }
          # Characters below 0x20 are already refused for every argument; the delete character is the one left over.
          if ($a -cmatch '\x7f') { $problems.Add("$name $($pair[0])[$index] contains a control character (delete, 0x7F; $why)") }
        }
        $index++
      }
    }
    $exe = $spec['executable']
    if ($exe -is [string] -and $exe.Length -gt $limits.executableChars) { $problems.Add("$name executable has $($exe.Length) characters; at most $($limits.executableChars) are allowed ($why)") }
  }
  return $problems.ToArray()
}

function Get-AgentOpsValueDescription($Value) {
  if ($null -eq $Value) { return 'null' }
  if ($Value -is [string]) { return "the string `"$Value`"" }
  if ($Value -is [bool]) { return "the boolean $("$Value".ToLowerInvariant())" }
  if ($Value -is [double]) { return "the non-integer number $Value" }
  if ($Value -is [long]) { return "$Value" }
  return "a value of type $($Value.GetType().Name)"
}

function Test-AgentOpsPolicies($Policies, [string]$Root) {
  $problems = [System.Collections.Generic.List[string]]::new()
  if ($Policies -isnot [System.Collections.IDictionary]) { $problems.Add('policies.json must contain a JSON object'); return $problems.ToArray() }
  # The version must be the JSON integer 1: "1", 1.0 and true are other documents' idea of a version.
  if (-not $Policies.Contains('schemaVersion')) { $problems.Add('policies.json missing schemaVersion') }
  elseif ($Policies['schemaVersion'] -isnot [long] -or $Policies['schemaVersion'] -ne 1) { $problems.Add("policies.json schemaVersion must be the integer 1 (found $(Get-AgentOpsValueDescription $Policies['schemaVersion']))") }
  $approval = $Policies['approval']
  if ($approval -isnot [System.Collections.IDictionary]) { $problems.Add('policies.json approval must be an object with approvedBy, approvedAt and scope') }
  else {
    foreach ($entry in $approval.GetEnumerator()) {
      if ($script:AgentOpsApprovalKeys -cnotcontains $entry.Key) { $problems.Add("policies.json approval has unknown key '$($entry.Key)' (known: $($script:AgentOpsApprovalKeys -join ', '))") }
    }
    if ($approval['approvedBy'] -isnot [string] -or [string]::IsNullOrWhiteSpace($approval['approvedBy'])) { $problems.Add('policies.json approval.approvedBy must name who approved the policy (a non-empty string)') }
    $at = $approval['approvedAt']
    $when = [System.DateTimeOffset]::MinValue
    if ($at -isnot [string] -or $at -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})$' -or
        -not [System.DateTimeOffset]::TryParse($at, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None, [ref]$when)) {
      $problems.Add("policies.json approval.approvedAt must be an ISO 8601 timestamp with a UTC offset, for example 2026-12-01T03:48:16+02:00 (found $(Get-AgentOpsValueDescription $at))")
    } elseif ($when -gt [System.DateTimeOffset]::UtcNow.AddMinutes(5)) { $problems.Add("policies.json approval.approvedAt is in the future ($at)") }
    if ($approval['scope'] -isnot [string] -or $approval['scope'].Trim().Length -lt 10) { $problems.Add('policies.json approval.scope must describe what was approved (a string of at least 10 characters)') }
  }
  $agents = $Policies['agents']
  if ($agents -isnot [System.Collections.IDictionary] -or $agents.Count -eq 0) { $problems.Add('policies.json missing agents'); return $problems.ToArray() }
  foreach ($entry in $agents.GetEnumerator()) {
    foreach ($problem in (Get-AgentOpsAgentProblems ([string]$entry.Key) $entry.Value $Root)) { $problems.Add($problem) }
  }
  foreach ($problem in (Get-AgentOpsSharedLimitProblems $Policies)) { $problems.Add($problem) }
  return $problems.ToArray()
}

function Test-AgentOpsRegistry($Registry, $Policies, [string]$Root) {
  # The registry is the evidence record; the policy is what gets launched. They must describe the same launch.
  $problems = [System.Collections.Generic.List[string]]::new()
  if ($Registry -isnot [System.Collections.IDictionary]) { $problems.Add('tool-registry.json must contain a JSON object'); return $problems.ToArray() }
  if ($Registry['schemaVersion'] -isnot [long] -or $Registry['schemaVersion'] -ne 2) { $problems.Add("tool-registry.json schemaVersion must be the integer 2 (found $(Get-AgentOpsValueDescription $Registry['schemaVersion']))") }
  $tools = $Registry['tools']
  if ($tools -isnot [System.Collections.IDictionary]) { $problems.Add('tool-registry.json missing tools'); return $problems.ToArray() }
  foreach ($entry in $tools.GetEnumerator()) {
    $id = [string]$entry.Key
    $tool = $entry.Value
    if ($tool -isnot [System.Collections.IDictionary]) { $problems.Add("registry tool $id must be a JSON object"); continue }
    $launch = $tool['launch']
    $version = $tool['version']
    if ($launch -isnot [System.Collections.IDictionary] -or $launch['executable'] -isnot [string]) { $problems.Add("registry tool $id missing launch.executable"); continue }
    if ($version -isnot [System.Collections.IDictionary] -or $version['measured'] -isnot [string] -or $version['output'] -isnot [string]) { $problems.Add("registry tool $id missing version.measured / version.output") }
    $captures = if ($tool['helpCaptures'] -is [array]) { $tool['helpCaptures'] } else { @() }
    foreach ($capture in $captures) {
      if ($capture -isnot [System.Collections.IDictionary] -or $capture['file'] -isnot [string] -or $capture['args'] -isnot [array]) { $problems.Add("registry tool $id has a malformed helpCaptures entry"); continue }
      $captureArgs = @($capture['args'])
      $formOk = ($captureArgs.Count -ge 1 -and $captureArgs[-1] -ceq '--help')
      for ($i = 0; $i -lt $captureArgs.Count - 1; $i++) { if ($captureArgs[$i] -isnot [string] -or $captureArgs[$i] -cnotmatch '^[a-z][a-z0-9-]*$') { $formOk = $false } }
      if (-not $formOk) { $problems.Add("registry tool $id helpCaptures args must be subcommand words followed by --help (probe never runs anything else)") }
      $file = $capture['file']
      if ($file -cnotmatch '^[A-Za-z0-9._\\-]+$' -or $file.Contains('..') -or -not (Test-Path -LiteralPath (Join-Path $Root $file) -PathType Leaf)) { $problems.Add("registry tool $id help capture file not found inside the toolkit folder: $file") }
    }
  }
  if ($Policies -is [System.Collections.IDictionary] -and $Policies['agents'] -is [System.Collections.IDictionary]) {
    foreach ($entry in $Policies['agents'].GetEnumerator()) {
      $id = [string]$entry.Key
      $spec = $entry.Value
      if ($spec -isnot [System.Collections.IDictionary] -or $spec['testOnly'] -eq $true) { continue }
      if (-not $tools.Contains($id)) { $problems.Add("policy agent $id has no entry in tool-registry.json (measured facts are required for every real agent)"); continue }
      $tool = $tools[$id]
      if ($tool -isnot [System.Collections.IDictionary] -or $tool['launch'] -isnot [System.Collections.IDictionary]) { continue }
      $launch = $tool['launch']
      if ([string]$launch['executable'] -cne [string]$spec['executable']) { $problems.Add("registry tool $id launch.executable differs from the policy executable") }
      if ([string]$launch['promptTransport'] -cne [string]$spec['promptTransport']) { $problems.Add("registry tool $id launch.promptTransport '$($launch['promptTransport'])' differs from the policy promptTransport '$($spec['promptTransport'])'") }
      if ((@($launch['baseArgs']) -join "`n") -cne (@($spec['prefixArgs']) -join "`n")) { $problems.Add("registry tool $id launch.baseArgs differs from the policy prefixArgs") }
      if ((@($launch['fixedArgs']) -join "`n") -cne (@($spec['fixedArgs']) -join "`n")) { $problems.Add("registry tool $id launch.fixedArgs differs from the policy fixedArgs") }
      if ($tool['version'] -is [System.Collections.IDictionary] -and [string]$tool['version']['measured'] -cne [string]$spec['versionMeasured']) { $problems.Add("registry tool $id version.measured '$($tool['version']['measured'])' differs from the policy versionMeasured '$($spec['versionMeasured'])'") }
    }
  }
  return $problems.ToArray()
}

# ---------------------------------------------------------------------------------------------- launch construction
function New-AgentOpsLaunchPlan {
  # Builds the exact argv for one launch, or throws a clear error. Nothing here goes through a shell: the result is
  # handed to ProcessStartInfo.ArgumentList element by element.
  param([string]$AgentName, $Spec, $Prompt, [string]$PromptFilePath, [string]$HostPath, [string]$Root)
  $problems = @(Get-AgentOpsAgentProblems $AgentName $Spec $Root)
  if ($problems.Count) { throw "Agent policy '$AgentName' is invalid: $($problems -join '; ')" }
  $transport = [string]$Spec['promptTransport']
  $isWrapper = ([string]$Spec['executable'] -ceq 'pwsh')
  $exe = if ($isWrapper) { $HostPath } else { [string]$Spec['executable'] }
  $argv = [System.Collections.Generic.List[string]]::new()
  $display = [System.Collections.Generic.List[string]]::new()
  foreach ($a in @($Spec['prefixArgs'])) {
    if ($null -eq $a) { continue }
    $value = [string](Resolve-AgentOpsRootToken ([string]$a) $Root).value
    $argv.Add($value); $display.Add($value)
  }
  $promptArgIndex = -1
  $promptIsWholeArgument = $false
  $marker = "<PROMPT: $($Prompt.chars) chars, sha256 $($Prompt.sha256.Substring(0, 12))...>"
  foreach ($a in @($Spec['fixedArgs'])) {
    # {{AGENTOPS_ROOT}} never shares an element with a prompt placeholder (validated above). Each template element
    # is substituted once; substituted text is never scanned again, so a brief that mentions {{PROMPT}},
    # {{PROMPT_FILE}} or {{AGENTOPS_ROOT}} cannot inject anything.
    $template = [string](Resolve-AgentOpsRootToken ([string]$a) $Root).value
    $at = $template.IndexOf('{{PROMPT}}', [System.StringComparison]::Ordinal)
    if ($at -ge 0) {
      $promptArgIndex = $argv.Count
      $promptIsWholeArgument = ($template -ceq '{{PROMPT}}')
      $argv.Add($template.Substring(0, $at) + $Prompt.text + $template.Substring($at + 10))
      $display.Add($template.Substring(0, $at) + $marker + $template.Substring($at + 10))
      continue
    }
    $at = $template.IndexOf('{{PROMPT_FILE}}', [System.StringComparison]::Ordinal)
    if ($at -ge 0) {
      $promptArgIndex = $argv.Count
      $value = $template.Substring(0, $at) + $PromptFilePath + $template.Substring($at + 15)
      $argv.Add($value); $display.Add($value)
      continue
    }
    $argv.Add($template); $display.Add($template)
  }
  if ($transport -ceq 'single-argument' -and $promptIsWholeArgument -and (Test-AgentOpsStartsWithDash $Prompt.text)) {
    throw "Prompt starts with a dash character. Agent '$AgentName' receives the prompt as a command-line argument, and an argument that starts with a dash is parsed as an option (by the CLI, and by pwsh -File for wrapped scripts). Start the brief with a heading or a plain-text line."
  }
  $commandLine = Get-AgentOpsCommandLine $exe $argv.ToArray()
  if ($commandLine.Length -gt $script:AgentOpsMaxCommandLineChars) {
    if ($transport -ceq 'single-argument') {
      throw "Prompt is too long for agent '$AgentName': it is passed as a command-line argument and the command line would be $($commandLine.Length) characters; Windows accepts at most $($script:AgentOpsMaxCommandLineChars). The brief is $($Prompt.chars) characters. Shorten it, or use an agent whose promptTransport is prompt-file or stdin."
    }
    throw "Command line for agent '$AgentName' would be $($commandLine.Length) characters; Windows accepts at most $($script:AgentOpsMaxCommandLineChars)."
  }
  return [ordered]@{
    agent = $AgentName
    executable = $exe
    wrapper = $(if ($isWrapper) { 'powershell-file' } else { $null })
    promptTransport = $transport
    stdin = $(if ($transport -ceq 'stdin') { 'prompt' } else { 'inherited' })
    argv = $argv.ToArray()
    argvDisplay = $display.ToArray()
    promptArgIndex = $promptArgIndex
    commandLineChars = $commandLine.Length
    commandLineLimit = $script:AgentOpsMaxCommandLineChars
  }
}

# ---------------------------------------------------------------------------------------------- bounded process run
function Invoke-AgentOpsProcess {
  # Runs a short command through ArgumentList with stdin closed, captures UTF-8 output, and kills the whole process
  # tree if it does not finish in time. Used by `agentctl probe` (--version / --help only).
  param([string]$Executable, [string[]]$ArgumentList, [int]$TimeoutMs = 40000, [string]$WorkingDirectory = $env:TEMP)
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $Executable
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WorkingDirectory = $WorkingDirectory
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $script:AgentOpsUtf8
  $psi.StandardErrorEncoding = $script:AgentOpsUtf8
  foreach ($a in @($ArgumentList)) { [void]$psi.ArgumentList.Add([string]$a) }
  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $psi
  try {
    try { [void]$process.Start() }
    catch { return [ordered]@{ started = $false; exitCode = $null; timedOut = $false; stdout = ''; stderr = ''; error = $_.Exception.GetBaseException().Message } }
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    try { $process.StandardInput.Close() } catch { }
    $timedOut = -not $process.WaitForExit($TimeoutMs)
    if ($timedOut) { try { $process.Kill($true) } catch { }; [void]$process.WaitForExit(5000) } else { $process.WaitForExit() }
    return [ordered]@{
      started = $true; exitCode = $process.ExitCode; timedOut = $timedOut; error = $null
      stdout = $(if ($outTask.Wait(5000)) { $outTask.Result } else { '' })
      stderr = $(if ($errTask.Wait(5000)) { $errTask.Result } else { '' })
    }
  } finally { $process.Dispose() }
}

# ---------------------------------------------------------------------------------------------- canon
# canon.json (beside this file) holds the operator's routing canon and the machine's PATH standard as data. No
# function below names a CLI, a model, an environment variable or a directory: a rule changes by editing canon.json.
# Without a readable canon nothing is launched (fail closed).
$script:AgentOpsCanonPath = Join-Path $PSScriptRoot 'canon.json'
$script:AgentOpsCanonCache = $null

function Get-AgentOpsCanonProblems($Canon) {
  $problems = [System.Collections.Generic.List[string]]::new()
  if ($Canon -isnot [System.Collections.IDictionary]) { $problems.Add('canon.json must contain a JSON object'); return $problems.ToArray() }
  if ($Canon['schemaVersion'] -isnot [long] -or $Canon['schemaVersion'] -ne 1) { $problems.Add("canon.json schemaVersion must be the integer 1 (found $(Get-AgentOpsValueDescription $Canon['schemaVersion']))") }
  $routing = $Canon['routing']
  if ($routing -isnot [System.Collections.IDictionary] -or $routing['forbiddenRoutes'] -isnot [array] -or $routing['families'] -isnot [array]) {
    $problems.Add('canon.json routing must hold a forbiddenRoutes array and a families array')
  } else {
    foreach ($f in $routing['forbiddenRoutes']) {
      if ($f -isnot [System.Collections.IDictionary] -or $f['provider'] -isnot [string] -or $f['route'] -isnot [string] -or $f['message'] -isnot [string] -or [string]::IsNullOrWhiteSpace($f['message'])) {
        $problems.Add('canon.json routing.forbiddenRoutes entries need provider, route and message (strings)')
      }
    }
    $seen = @{}
    foreach ($fam in $routing['families']) {
      if ($fam -isnot [System.Collections.IDictionary]) { $problems.Add('canon.json routing.families entries must be objects'); continue }
      $id = $fam['id']
      if ($id -isnot [string] -or $id -cnotmatch '^[a-z0-9][a-z0-9-]{0,39}$') { $problems.Add("canon.json has a family with a malformed id ($(Get-AgentOpsValueDescription $id))"); continue }
      if ($seen.ContainsKey($id)) { $problems.Add("canon.json lists family '$id' twice") }
      $seen[$id] = $true
      foreach ($key in 'agentIdPattern', 'provider', 'route') {
        if ($fam[$key] -isnot [string] -or [string]::IsNullOrWhiteSpace($fam[$key])) { $problems.Add("canon.json family '$id' missing $key") }
      }
      if ($fam['agentIdPattern'] -is [string]) {
        try { [void][regex]::new($fam['agentIdPattern']) } catch { $problems.Add("canon.json family '$id' agentIdPattern is not a regular expression") }
      }
      foreach ($key in 'model', 'effort', 'promptArgument') {
        if ($null -ne $fam[$key] -and ($fam[$key] -isnot [string] -or $fam[$key].Length -eq 0)) { $problems.Add("canon.json family '$id' $key must be a non-empty string or null") }
      }
      foreach ($key in 'requiredArgs', 'removeEnvironment') {
        if ($fam[$key] -isnot [array]) { $problems.Add("canon.json family '$id' $key must be an array of strings"); continue }
        foreach ($v in $fam[$key]) { if ($v -isnot [string] -or $v.Length -eq 0) { $problems.Add("canon.json family '$id' $key must hold non-empty strings only") } }
      }
      foreach ($f in $routing['forbiddenRoutes']) {
        if ($f -is [System.Collections.IDictionary] -and [string]$f['provider'] -ieq [string]$fam['provider'] -and [string]$f['route'] -ieq [string]$fam['route']) { $problems.Add("canon.json family '$id' is routed through a route the same file forbids") }
      }
    }
  }
  $path = $Canon['path']
  if ($path -isnot [System.Collections.IDictionary] -or $path['prepend'] -isnot [array] -or $path['tools'] -isnot [System.Collections.IDictionary]) {
    $problems.Add('canon.json path must hold a prepend array and a tools object')
  } else {
    foreach ($d in $path['prepend']) { if ($d -isnot [string] -or [string]::IsNullOrWhiteSpace($d) -or $d.Contains(';')) { $problems.Add('canon.json path.prepend must hold one directory per entry (non-empty strings without a semicolon)') } }
    foreach ($t in $path['tools'].GetEnumerator()) { if ($t.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($t.Value)) { $problems.Add("canon.json path.tools.$($t.Key) must be the canonical path of that tool") } }
  }
  return $problems.ToArray()
}

function Get-AgentOpsCanon {
  if ($null -ne $script:AgentOpsCanonCache) { return $script:AgentOpsCanonCache }
  if (-not (Test-Path -LiteralPath $script:AgentOpsCanonPath -PathType Leaf)) { throw "canon.json not found beside agentops-lib.ps1 ($script:AgentOpsCanonPath); without the canon nothing is launched" }
  $canon = Read-AgentOpsJson $script:AgentOpsCanonPath -Strict
  $problems = @(Get-AgentOpsCanonProblems $canon)
  if ($problems.Count) { throw "canon.json is invalid: $($problems -join '; ')" }
  $script:AgentOpsCanonCache = $canon
  return $canon
}

function Get-AgentOpsCanonFamily([string]$AgentName) {
  # The canon family an agent id belongs to (the first whose pattern matches), or $null for an id the canon does not know.
  $id = if ($AgentName) { $AgentName.Trim().ToLowerInvariant() } else { '' }
  foreach ($fam in (Get-AgentOpsCanon)['routing']['families']) { if ($id -cmatch [string]$fam['agentIdPattern']) { return $fam } }
  return $null
}

function Get-AgentOpsForbiddenRouteMessage([string]$Provider, [string]$Route) {
  foreach ($f in (Get-AgentOpsCanon)['routing']['forbiddenRoutes']) {
    if ($Provider -ieq [string]$f['provider'] -and $Route -ieq [string]$f['route']) { return [string]$f['message'] }
  }
  return $null
}

function Get-AgentOpsCanonicalRoute {
  # The provider and route a launch is recorded under: what the policy (or the caller) declares, completed from the
  # canon family of the agent id. A forbidden route is refused here, for every launcher path.
  param([string]$AgentName, $Spec = $null, [string]$Provider = '', [string]$Route = '')
  $id = if ($AgentName) { $AgentName.Trim().ToLowerInvariant() } else { 'cli' }
  $p = if ($Provider) { $Provider.Trim().ToLowerInvariant() } elseif ($Spec -is [System.Collections.IDictionary] -and $Spec['provider'] -is [string]) { $Spec['provider'].Trim().ToLowerInvariant() } else { '' }
  $r = if ($Route) { $Route.Trim().ToLowerInvariant() } elseif ($Spec -is [System.Collections.IDictionary] -and $Spec['route'] -is [string]) { $Spec['route'].Trim().ToLowerInvariant() } else { '' }
  if (-not $p -or -not $r) {
    $family = Get-AgentOpsCanonFamily $id
    if ($family) {
      if (-not $p) { $p = ([string]$family['provider']).ToLowerInvariant() }
      if (-not $r) { $r = ([string]$family['route']).ToLowerInvariant() }
    } else {
      if (-not $p) { $p = $id }
      if (-not $r) { $r = 'cli' }
    }
  }
  $forbidden = Get-AgentOpsForbiddenRouteMessage $p $r
  if ($forbidden) { throw $forbidden }
  return [ordered]@{ provider = $p; route = $r }
}

function Get-AgentOpsCanonAgentProblems([string]$Name, $Spec) {
  # What the canon requires of a launch policy whose agent id belongs to a canon family: the family's route, its
  # model and effort where the canon fixes them, the arguments it requires, and its prompt form.
  $problems = [System.Collections.Generic.List[string]]::new()
  if ($Spec -isnot [System.Collections.IDictionary]) { return $problems.ToArray() }
  $family = Get-AgentOpsCanonFamily $Name
  if (-not $family) { return $problems.ToArray() }
  $fid = [string]$family['id']
  foreach ($key in 'provider', 'route') {
    if ($Spec.Contains($key) -and $Spec[$key] -is [string] -and $Spec[$key].Trim().Length -gt 0 -and $Spec[$key].Trim() -ine [string]$family[$key]) {
      $problems.Add("$Name declares $key '$($Spec[$key])' but the canon routes '$fid' agents through $key '$($family[$key])'")
    }
  }
  foreach ($key in 'model', 'effort') {
    $want = $family[$key]
    if ($want -is [string] -and ($Spec[$key] -isnot [string] -or $Spec[$key] -cne $want)) {
      $problems.Add("$Name $key is $(Get-AgentOpsValueDescription $Spec[$key]) but the canon requires $key '$want' for '$fid' agents")
    }
  }
  $fixed = if ($Spec['fixedArgs'] -is [array]) { @($Spec['fixedArgs']) } else { @() }
  foreach ($need in @($family['requiredArgs'])) {
    if ($fixed -cnotcontains $need) { $problems.Add("$Name fixedArgs lacks '$need', which the canon requires for '$fid' agents") }
  }
  $promptArgument = $family['promptArgument']
  if ($promptArgument -is [string] -and $fixed -cnotcontains $promptArgument) {
    $problems.Add("$Name fixedArgs must pass the prompt as the one argument '$promptArgument' (the canon form for '$fid' agents)")
  }
  return $problems.ToArray()
}

function Set-AgentOpsChildEnvironment {
  # Applies the canon to the environment an agent process is started with. It removes the variables the agent's canon
  # family lists (present in the launcher's environment, they would move the CLI off its canonical route while the
  # run is still recorded under that route) and puts the canonical tool directories in front of PATH, so that git,
  # bash, node, python, java and cargo resolve the same way for every agent whatever started the launcher.
  # Returns what was done, for run.json: names and directories only, never a value.
  param([Parameter(Mandatory = $true)][System.Diagnostics.ProcessStartInfo]$StartInfo, [string]$AgentName)
  $canon = Get-AgentOpsCanon
  $removed = [System.Collections.Generic.List[string]]::new()
  $family = Get-AgentOpsCanonFamily $AgentName
  if ($family) {
    foreach ($name in @($family['removeEnvironment'])) {
      if ($StartInfo.Environment.ContainsKey($name)) { [void]$StartInfo.Environment.Remove($name); $removed.Add($name) }
    }
  }
  $normalize = { param([string]$Dir) ([System.Environment]::ExpandEnvironmentVariables($Dir.Trim()) -replace '(?<!^)\\{2,}', '\').TrimEnd('\') }
  $front = [System.Collections.Generic.List[string]]::new()
  $missing = [System.Collections.Generic.List[string]]::new()
  $taken = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in @($canon['path']['prepend'])) {
    $dir = & $normalize ([string]$entry)
    if (-not $taken.Add($dir)) { continue }
    if (Test-Path -LiteralPath $dir -PathType Container) { $front.Add($dir) } else { $missing.Add($dir) }
  }
  $current = if ($StartInfo.Environment.ContainsKey('PATH')) { [string]$StartInfo.Environment['PATH'] } else { '' }
  $rest = [System.Collections.Generic.List[string]]::new()
  foreach ($entry in $current.Split(';')) {
    if ([string]::IsNullOrWhiteSpace($entry)) { continue }
    # An entry that is one of the canonical directories is dropped from its old place; everything else keeps its order.
    if ($taken.Contains((& $normalize $entry))) { continue }
    $rest.Add($entry.Trim())
  }
  $StartInfo.Environment['PATH'] = (@($front) + @($rest)) -join ';'
  return [ordered]@{ removed = $removed.ToArray(); pathPrepended = $front.ToArray(); pathMissing = $missing.ToArray() }
}

function Get-AgentOpsPathCanonReport {
  # For each tool of the canon: its canonical file, whether it exists, and what the bare name resolves to on the PATH
  # an agent is started with (the canonical directories first, then this process's PATH).
  $canon = Get-AgentOpsCanon
  $probe = [System.Diagnostics.ProcessStartInfo]::new()
  $applied = Set-AgentOpsChildEnvironment -StartInfo $probe -AgentName ''
  $dirs = @(([string]$probe.Environment['PATH']).Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  $extensions = @(([string]$env:PATHEXT).Split(';') | Where-Object { $_ })
  if (-not $extensions.Count) { $extensions = @('.COM', '.EXE', '.BAT', '.CMD') }
  $rows = @()
  foreach ($tool in $canon['path']['tools'].GetEnumerator()) {
    $want = [System.Environment]::ExpandEnvironmentVariables([string]$tool.Value)
    $found = $null
    foreach ($dir in $dirs) {
      foreach ($ext in $extensions) {
        $candidate = Join-Path ([System.Environment]::ExpandEnvironmentVariables($dir)) ([string]$tool.Key + $ext)
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $found = $candidate; break }
      }
      if ($found) { break }
    }
    $same = ($found -and (($found -replace '(?<!^)\\{2,}', '\') -ieq ($want -replace '(?<!^)\\{2,}', '\')))
    $rows += [ordered]@{ tool = [string]$tool.Key; canonical = $want; exists = (Test-Path -LiteralPath $want -PathType Leaf); resolvesTo = $found; ok = [bool]$same }
  }
  return [ordered]@{ prepended = @($applied.pathPrepended); missing = @($applied.pathMissing); tools = $rows }
}

# ---------------------------------------------------------------------------------------------- run outcome
function Exit-AgentOpsProjectDirectory {
  # A runner or watcher is started in the run's project folder and needs no working directory of its own: every path
  # it uses is absolute and the agent gets its working directory explicitly. Windows locks the current directory of
  # a live process, so a runner that stayed there kept the project folder undeletable until the runner process was
  # gone - a moment AFTER run.json already said the run had finished (measured: a caller that removed the folder on
  # seeing "completed" got "permission denied" in two runs out of three).
  try { [System.Environment]::CurrentDirectory = [System.IO.Path]::GetTempPath() } catch { }
}

function Close-AgentOpsLogStreams {
  # Closes the run's log files. Called BEFORE a result is recorded: once run.json says the run has ended, no process
  # of the run holds stdout.log or stderr.log any more and their content is final. (Measured: a reader that opened
  # stdout.log on seeing "completed" was refused, because the runner still had the file open.) What a surviving
  # descendant writes to an inherited pipe after this point is not copied; outputDrain = abandoned says so.
  param([System.IO.Stream[]]$Streams)
  foreach ($stream in @($Streams)) { if ($stream) { try { $stream.Dispose() } catch { } } }
}

function Get-AgentOpsLastLine([string]$Path, [int]$MaxChars = 300) {
  # Last non-blank line of a log file, read from its final 8 KiB only. Empty when there is none.
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
  $fs = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  try {
    $take = [int][Math]::Min([long]8192, $fs.Length)
    if ($take -le 0) { return '' }
    [void]$fs.Seek(-$take, [System.IO.SeekOrigin]::End)
    $buffer = [byte[]]::new($take)
    $read = 0
    while ($read -lt $take) { $n = $fs.Read($buffer, $read, $take - $read); if ($n -le 0) { break }; $read += $n }
    $lines = @($script:AgentOpsUtf8.GetString($buffer, 0, $read) -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if (-not $lines.Count) { return '' }
    $last = ($lines[-1] -replace '[\x00-\x1f\x7f]', ' ')
    if ($last.Length -gt $MaxChars) { $last = $last.Substring(0, $MaxChars) + '...' }
    return $last
  } finally { $fs.Dispose() }
}

function Get-AgentOpsExitPatch {
  # The terminal fields of a run whose agent ended with a known exit code. A failure always says why: the exit code
  # and the last line the agent wrote to its error stream.
  param([Parameter(Mandatory = $true)][int]$ExitCode, [string]$StderrPath)
  $patch = [ordered]@{
    exitCode = $ExitCode
    status = $(if ($ExitCode -eq 0) { 'completed' } else { 'failed' })
    completedAt = (Get-Date).ToString('o')
  }
  if ($ExitCode -ne 0) {
    $last = ''
    $captured = (-not [string]::IsNullOrWhiteSpace($StderrPath) -and (Test-Path -LiteralPath $StderrPath -PathType Leaf))
    try { $last = Get-AgentOpsLastLine $StderrPath } catch { }
    $patch['failureKind'] = 'exit-code'
    $patch['error'] = $(
      if ($last) { "Exit code ${ExitCode}: $last" }
      elseif ($captured) { "The agent process ended with exit code $ExitCode and wrote nothing to its error stream." }
      else { "The agent process ended with exit code $ExitCode; its error stream was not captured." }
    )
  }
  return $patch
}

# ---------------------------------------------------------------------------------------------- toolkit hygiene
function Get-AgentOpsToolkitHygieneProblems([string]$Root) {
  # The toolkit's own scripts read JSON and write files only through the helpers at the top of this file. A cmdlet
  # that coerces JSON values, or a writer whose encoding can add a byte-order mark, is reported wherever it stands
  # outside a comment line. (Measured: a single run.json with a byte-order mark kept a 65-minute lane off the screen,
  # and a date-like argument read with the coercing cmdlet arrived six characters short.)
  $problems = [System.Collections.Generic.List[string]]::new()
  # The patterns are assembled from pieces so that this function does not report itself.
  $rules = @(
    @{ pattern = '\bConvert' + 'From-Json\b'; why = 'coerces date-like strings into dates; read with Read-AgentOpsJson or Read-AgentOpsStringArray' },
    @{ pattern = '\b(Set|Add)' + '-Content\b|\bOut' + '-File\b|\bExport' + '-Clixml\b'; why = 'writes with a host-dependent encoding that can add a byte-order mark; write with Write-AgentOpsJson or Write-AgentOpsFileAtomic' },
    @{ pattern = 'Encoding\]::' + '(UTF8|Unicode|UTF32|BigEndianUnicode)\b'; why = 'is an encoding object that writes a byte-order mark; use $script:AgentOpsUtf8' },
    @{ pattern = '\bWriteAll' + '(Text|Lines)\s*\('; why = 'replaces a file in place, so a reader can see half of it; write with Write-AgentOpsFileAtomic' }
  )
  foreach ($file in @(Get-ChildItem -LiteralPath $Root -Filter '*.ps1' -File -ErrorAction SilentlyContinue | Sort-Object Name)) {
    $number = 0
    foreach ($line in [System.IO.File]::ReadAllLines($file.FullName)) {
      $number++
      if ($line.TrimStart().StartsWith('#')) { continue }
      foreach ($rule in $rules) {
        if ($line -cmatch $rule.pattern) { $problems.Add("$($file.Name):$number uses '$($Matches[0])', which $($rule.why)") }
      }
    }
  }
  return $problems.ToArray()
}

function ConvertTo-AgentOpsComparableText([string]$Text) {
  # Line-ending and trailing-space insensitive form, for comparing a fresh --help with a stored capture.
  return ((($Text -replace "`r", '') -split "`n" | ForEach-Object { $_.TrimEnd() }) -join "`n").Trim()
}
