# Installs the ARGUS Backup helper for the current Windows user. No administrator rights and no service:
# it runs only after the "Download Full Backup" button is pressed, and stops by itself when idle.
#   powershell -ExecutionPolicy Bypass -File tools\argus-backup\install.ps1            install or update
#   powershell -ExecutionPolicy Bypass -File tools\argus-backup\install.ps1 -Uninstall remove (backups stay)
param(
  [string]$InstallDir = "$env:USERPROFILE\ARGUS-Backup-Helper",
  [string]$OutputDir = "$env:USERPROFILE\ARGUS-backups",
  [string]$SiteOrigin = 'https://supermodel-production.up.railway.app',
  [string]$SshKey = "$env:USERPROFILE\.ssh\id_ed25519_railway",
  [string[]]$ExtraDirs = @(),
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$key = 'HKCU:\Software\Classes\argus-backup'
$src = $PSScriptRoot
$repo = (Resolve-Path "$src\..\..").Path

# The old copy must not keep running with old code. Only a node process that runs this helper is stopped, and never during a backup.
try {
  $s = Invoke-RestMethod 'http://127.0.0.1:47811/status' -TimeoutSec 3
  if ($s.app -eq 'argus-backup') {
    if ($s.stage -notin 'waiting', 'done', 'failed', 'cancelled') { throw 'BUSY' }
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*$InstallDir\src\server.mjs*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    Start-Sleep -Milliseconds 500
  }
} catch { if ("$_" -eq 'BUSY') { throw 'A backup is running. Try again when it has finished.' } }

if ($Uninstall) {
  if (Test-Path $key) { Remove-Item $key -Recurse -Force }
  if (Test-Path "$InstallDir\src\server.mjs") { Remove-Item $InstallDir -Recurse -Force }
  Write-Host 'ARGUS Backup removed. Your backup files were not touched.'
  return
}

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js 22 or newer is needed: https://nodejs.org' }
if ([int]((& $node --version).TrimStart('v').Split('.')[0]) -lt 22) { throw 'Node.js 22 or newer is needed.' }
$railway = "$env:APPDATA\npm\node_modules\@railway\cli\bin\railway.exe"
if (-not (Test-Path $railway)) { $railway = (Get-Command railway.exe -ErrorAction SilentlyContinue).Source }
if (-not $railway) { throw 'Railway CLI was not found: npm install -g @railway/cli, then railway login' }
if (-not (Test-Path $SshKey)) { throw "SSH key for Railway was not found: $SshKey" }

New-Item -ItemType Directory -Force $InstallDir, $OutputDir | Out-Null
foreach ($d in 'src', 'restore') { if (Test-Path "$InstallDir\$d") { Remove-Item "$InstallDir\$d" -Recurse -Force }; Copy-Item "$src\$d" "$InstallDir\$d" -Recurse }
Copy-Item "$src\package.json", "$src\package-lock.json" $InstallDir -Force
Push-Location $InstallDir
try { & "$(Split-Path $node)\npm.cmd" ci --omit=dev --ignore-scripts --no-audit --no-fund; if ($LASTEXITCODE) { throw 'npm ci failed' } } finally { Pop-Location }

$config = [ordered]@{ repoDir = $repo; outputDir = $OutputDir; railwayExe = $railway; sshKey = $SshKey; postgresService = 'Postgres'
  siteOrigins = @($SiteOrigin, 'http://localhost:4000', 'http://localhost:5173'); extraDirs = @($ExtraDirs | ForEach-Object { $_ -split ',' } | Where-Object { $_ }) }
[IO.File]::WriteAllText("$InstallDir\config.json", ($config | ConvertTo-Json))

# argus-backup:// starts the helper without a console window. The address itself is not passed on.
New-Item "$key\shell\open\command" -Force | Out-Null
Set-ItemProperty $key '(default)' 'URL:ARGUS Backup'
Set-ItemProperty $key 'URL Protocol' ''
Set-ItemProperty "$key\shell\open\command" '(default)' "`"$env:SystemRoot\System32\conhost.exe`" --headless `"$node`" `"$InstallDir\src\server.mjs`""
Write-Host "ARGUS Backup is installed in $InstallDir. Backups go to $OutputDir."
