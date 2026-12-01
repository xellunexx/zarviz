param([Parameter(ValueFromRemainingArguments=$true)][string[]]$PromptArgs)
# Synthetic no-quota target for the agentops-test policy entry. Reports what it received so a launch can be checked
# against run.json (promptChars / promptSha256) without any model call.
$text = ($PromptArgs -join ' ')
$sha = [System.Security.Cryptography.SHA256]::Create()
$hex = -join ($sha.ComputeHash([System.Text.UTF8Encoding]::new($false).GetBytes($text)) | ForEach-Object { $_.ToString('x2') })
$sha.Dispose()
Write-Output 'agentops runner test ok'
Write-Output ('prompt chars: ' + $text.Length)
Write-Output ('prompt arguments: ' + @($PromptArgs).Count)
Write-Output ('prompt sha256: ' + $hex)
Write-Output ('run id: ' + $env:AGENTOPS_RUN_ID)
Start-Sleep -Milliseconds 200
