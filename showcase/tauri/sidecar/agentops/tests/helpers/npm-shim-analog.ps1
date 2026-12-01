#!/usr/bin/env pwsh
# STRUCTURAL ANALOG of an npm cmd-shim .ps1 (same body as %APPDATA%\npm\codex.ps1 lines 19-27: PATH node,
# "$input | & node ... $args"), retargeted at echo-agent.cjs. It exists so tests\Test-AgentOps.ps1 can measure what the
# PowerShell hop does to argv and stdin without launching a real agent CLI.
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  $exe=".exe"
}
$ret=0
if ($MyInvocation.ExpectingInput) {
  $input | & "node$exe"  "$basedir/echo-agent.cjs" $args
} else {
  & "node$exe"  "$basedir/echo-agent.cjs" $args
}
$ret=$LASTEXITCODE
exit $ret
