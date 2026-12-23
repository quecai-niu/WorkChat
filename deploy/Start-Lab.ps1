[CmdletBinding()]
param(
    [switch]$Admin,
    [switch]$ServerOnly,
    [ValidateSet("alice", "bob", "carol")]
    [string]$Profile = "alice"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$certificate = Join-Path $root ".local\lab.crt"
$endpoint = "https://127.0.0.1:18443/_matrix/client/versions"
$log = Join-Path $root ".local\lab-start.log"
if (!(Test-Path -LiteralPath $certificate -PathType Leaf)) { throw "Local test certificate missing" }

function Test-ChatLabServer {
    & curl.exe --noproxy "*" --cacert $certificate --silent --fail --max-time 2 --output NUL $endpoint
    return $LASTEXITCODE -eq 0
}

if (!(Test-ChatLabServer)) {
    $server = Start-Process -FilePath wsl.exe -WorkingDirectory $root -WindowStyle Hidden -PassThru `
        -ArgumentList "-d WorkChatLab -u root --exec /bin/bash deploy/lab.sh" -RedirectStandardError $log
    $limit = (Get-Date).AddSeconds(60)
    while (!(Test-ChatLabServer)) {
        if ((Get-Date) -ge $limit -or ($server.HasExited -and $server.ExitCode -ne 0)) {
            throw "Local server unavailable. Check $log and /opt/local-chat/service.log in WorkChatLab."
        }
        Start-Sleep -Milliseconds 400
    }
}
Write-Host "WorkChatLab HTTPS ready. Test accounts: $root\.local\users.json"
if ($ServerOnly) { return }
if ($Admin) {
    $electron = Join-Path $root "element-web\apps\desktop\node_modules\electron\dist\electron.exe"
    Start-Process -FilePath $electron -WorkingDirectory $root -ArgumentList "deploy/lab-admin.cjs"
} else {
    $exe = Join-Path $root "dist\WorkChatLab\win-unpacked\WorkChatLab.exe"
    $data = Join-Path $root ".local\desktop-$Profile"
    Start-Process -FilePath $exe -WorkingDirectory $root -ArgumentList "--no-update --profile-dir ""$data"""
}
