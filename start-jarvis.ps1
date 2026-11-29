# Starts Jarvis from this checkout (Windows): the debug build in showcase/tauri/src-tauri/target/debug, built first if
# it isn't there. Works from wherever this folder is (it finds its paths from its own location), and in the stock
# Windows PowerShell 5.1. "Start Jarvis.cmd" next to it runs it with a double-click.
#
#   .\start-jarvis.ps1             start Jarvis (if it's already running, just say so)
#   .\start-jarvis.ps1 -Restart    stop this checkout's Jarvis first, then start it
#   .\start-jarvis.ps1 -Build      rebuild first (./build.sh dev, in Git Bash), then start
#   .\start-jarvis.ps1 -Shortcut   also put a "Jarvis" shortcut on the desktop (-ShortcutDir puts it elsewhere)
#
# The debug build has a console window; it's kept hidden, and what Jarvis prints goes to
# showcase/tauri/src-tauri/target/debug/jarvis-launch.log (and .err.log) instead.
[CmdletBinding()]
param(
    [switch]$Restart,
    [switch]$Build,
    [switch]$Shortcut,
    [string]$ShortcutDir = [Environment]::GetFolderPath('Desktop')
)
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$tauri = Join-Path $root 'showcase\tauri'
$appDir = Join-Path $tauri 'src-tauri'
$debug = Join-Path $appDir 'target\debug'
$exe = Join-Path $debug 'jarvis.exe'

function Write-Step([string]$text) { Write-Host "[jarvis] $text" }

# This checkout's Jarvis processes: the app and its helpers, found by where their program is, so an installed Jarvis
# (or another checkout's) is never touched.
function Get-OwnJarvis {
    Get-Process -Name jarvis, jarvis-node, jarvis-voice, jarvis-hands -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($debug, [StringComparison]::OrdinalIgnoreCase) }
}

# Git for Windows' bash (build.sh is a bash script). Not just "bash" from the PATH: that can be WSL's.
function Find-GitBash {
    $candidates = @()
    $git = Get-Command git -ErrorAction SilentlyContinue
    if ($git) { $candidates += Join-Path (Split-Path (Split-Path $git.Source)) 'bin\bash.exe' }
    $candidates += (Join-Path $env:ProgramFiles 'Git\bin\bash.exe')
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe') }
    foreach ($c in $candidates) { if (Test-Path $c) { return $c } }
    return $null
}

function Invoke-Build {
    $bash = Find-GitBash
    if (-not $bash) { throw "Git Bash wasn't found, and the build needs it. Install Git for Windows (https://git-scm.com), then run this again." }
    # A fresh checkout has no sidecar packages yet, and the build needs them (esbuild bundles the sidecar).
    $sidecar = Join-Path $tauri 'sidecar'
    if (-not (Test-Path (Join-Path $sidecar 'node_modules'))) {
        if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw "Node.js (npm) wasn't found, and the first build needs it. Install Node.js 22 or newer, then run this again." }
        Write-Step "Installing the sidecar's packages (npm ci), once..."
        Push-Location $sidecar
        try {
            & npm ci --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit code $LASTEXITCODE). The lines above say why." }
        } finally { Pop-Location }
    }
    Write-Step "Building (./build.sh dev); the first build takes a few minutes..."
    Push-Location $tauri
    try {
        & $bash -lc './build.sh dev'
        if ($LASTEXITCODE -ne 0) { throw "The build failed (exit code $LASTEXITCODE). The lines above say why." }
    } finally { Pop-Location }
}

function New-DesktopShortcut {
    $cmd = Join-Path $root 'Start Jarvis.cmd'
    $link = Join-Path $ShortcutDir 'Jarvis.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $s = $shell.CreateShortcut($link)
    $s.TargetPath = $cmd
    $s.WorkingDirectory = $root
    $s.WindowStyle = 7 # minimized: the launcher's own window doesn't flash up
    if (Test-Path $exe) { $s.IconLocation = "$exe,0" }
    $s.Description = 'Start Jarvis'
    $s.Save()
    Write-Step "Shortcut: $link"
}

if ($Shortcut) { New-DesktopShortcut }

$running = @(Get-OwnJarvis)
if ($running.Count -and -not $Restart -and -not $Build) {
    $app = $running | Where-Object { $_.ProcessName -eq 'jarvis' } | Select-Object -First 1
    Write-Step "Jarvis is already running$(if ($app) { " (process $($app.Id))" }). Use -Restart to start it again."
    exit 0
}
if ($running.Count) {
    Write-Step "Stopping the running Jarvis..."
    $running | Stop-Process -Force -ErrorAction SilentlyContinue
    $until = (Get-Date).AddSeconds(10)
    while (@(Get-OwnJarvis).Count -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
}

if ($Build -or -not (Test-Path $exe)) { Invoke-Build }
if (-not (Test-Path $exe)) { throw "There's no built Jarvis at $exe." }

Write-Step "Starting Jarvis..."
$log = Join-Path $debug 'jarvis-launch.log'
$errLog = Join-Path $debug 'jarvis-launch.err.log'
$p = Start-Process -FilePath $exe -WorkingDirectory $appDir -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errLog -PassThru

# Started once its window is up and answering (or say why not).
$until = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $until) {
    Start-Sleep -Milliseconds 500
    $p.Refresh()
    if ($p.HasExited) { throw "Jarvis quit right after starting (exit code $($p.ExitCode)). See $errLog." }
    if ($p.MainWindowHandle -ne [IntPtr]::Zero -and $p.Responding) {
        Write-Step "Jarvis is running (process $($p.Id)). Its output goes to $log."
        exit 0
    }
}
Write-Step "Jarvis started (process $($p.Id)) but its window hasn't shown yet; it may still be loading. Output: $log"
