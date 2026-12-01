# AgentOps test helper (no model quota): one participant of the run.json concurrency tests.
# Started only by tests\Test-AgentOps-Adoption.ps1. Prints one "RESULT {json}" line.
#   writer        Count read-modify-write cycles on run.json (a shared counter plus this writer's own counter)
#   reader        reads run.json in a loop for Ms milliseconds; counts complete, torn and unopenable reads
#   crash-holder  takes the run lock, leaves a half-written temp file, signals readiness, then waits to be killed
#   blocker       keeps run.json open WITHOUT delete sharing (what Get-Content and Python's open() do) for Ms
param(
  [Parameter(Mandatory = $true)][string]$Mode,
  [Parameter(Mandatory = $true)][string]$LibPath,
  [Parameter(Mandatory = $true)][string]$RunDir,
  [string]$Id = 'w',
  [int]$Count = 20,
  [int]$Ms = 3000,
  [string]$Marker
)
$ErrorActionPreference = 'Stop'
. $LibPath
$path = Join-Path $RunDir 'run.json'
$hasProtocol = [bool](Get-Command Update-AgentOpsRunMeta -ErrorAction SilentlyContinue)
function Write-Result($Value) { [Console]::Out.WriteLine('RESULT ' + (ConvertTo-Json -InputObject $Value -Compress -Depth 5)) }

switch ($Mode) {
  'writer' {
    $ok = 0; $errors = 0; $lastError = ''
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    for ($i = 0; $i -lt $Count; $i++) {
      try {
        if ($hasProtocol) {
          # The protocol: take the run lock, read the latest state, patch the fields you own, release.
          $lock = Enter-AgentOpsRunLock $RunDir
          try {
            $m = Read-AgentOpsRunMeta $RunDir
            $r = Update-AgentOpsRunMeta -RunDir $RunDir -Actor "test:$Id" -Lock $lock -Set @{ shared = ([long]$m['shared'] + 1); "w_$Id" = ($i + 1) }
            if (-not $r.applied) { throw "update not applied: $($r.reason)" }
          } finally { Exit-AgentOpsRunLock $lock }
        } else {
          # What the code under test does without a protocol: read the whole object, change it, write the whole object.
          $m = Read-AgentOpsJson $path
          $m['shared'] = [long]$m['shared'] + 1
          $m["w_$Id"] = $i + 1
          Write-AgentOpsJson $m $path
        }
        $ok++
      } catch { $errors++; $lastError = $_.Exception.GetBaseException().Message }
    }
    Write-Result ([ordered]@{ mode = 'writer'; id = $Id; ok = $ok; errors = $errors; lastError = $lastError; protocol = $hasProtocol; elapsedMs = $timer.ElapsedMilliseconds })
  }
  'reader' {
    $complete = 0; $torn = 0; $unopenable = 0; $sample = ''
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $Ms) {
      $text = $null
      try {
        $fs = [System.IO.FileStream]::new($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
        try { $text = [System.IO.StreamReader]::new($fs, [System.Text.UTF8Encoding]::new($false)).ReadToEnd() } finally { $fs.Dispose() }
      } catch { $unopenable++; continue }
      $doc = $null
      try { $doc = [System.Text.Json.JsonDocument]::Parse($text); if ($doc.RootElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) { throw 'not an object' }; $complete++ }
      catch { $torn++; if (-not $sample) { $sample = "$($text.Length) chars" } }
      finally { if ($doc) { $doc.Dispose() } }
    }
    Write-Result ([ordered]@{ mode = 'reader'; complete = $complete; torn = $torn; unopenable = $unopenable; tornSample = $sample })
  }
  'crash-holder' {
    $lock = Enter-AgentOpsRunLock $RunDir
    [System.IO.File]::WriteAllText("$path.tmp-$PID-crashed", '{ "status": "runn')
    [System.IO.File]::WriteAllText($Marker, [string]$PID)
    Start-Sleep -Seconds 120
  }
  'blocker' {
    $fs = [System.IO.FileStream]::new($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      [System.IO.File]::WriteAllText($Marker, [string]$PID)
      Start-Sleep -Milliseconds $Ms
    } finally { $fs.Dispose() }
    Write-Result ([ordered]@{ mode = 'blocker'; heldMs = $Ms })
  }
  default { throw "unknown mode $Mode" }
}
