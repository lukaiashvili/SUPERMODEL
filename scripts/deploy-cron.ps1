# Deploys the committed code (HEAD) to the fa-cron service.
# fa-cron's settings live on the service itself (start command `npm run cron`, schedule every 6 hours,
# restart policy NEVER). railway.json (the web service's config-as-code) is left out of the upload so it
# cannot override them. Run from the repository root: powershell -File scripts/deploy-cron.ps1
$ErrorActionPreference = 'Stop'
$git = Join-Path $env:LOCALAPPDATA 'GitHubDesktop\app-4.0.0\resources\app\git\cmd\git.exe'
if (-not (Test-Path $git)) { $git = 'git' }
$stage = Join-Path ([IO.Path]::GetTempPath()) ("fa-cron-deploy-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  & $git archive --format=tar -o "$stage.tar" HEAD
  tar -xf "$stage.tar" -C $stage
  Remove-Item "$stage.tar"
  Get-ChildItem $stage -Filter 'railway*.json' | Remove-Item
  Write-Host "Deploying $(& $git rev-parse --short HEAD) to fa-cron"
  railway up $stage --path-as-root --service fa-cron --ci
} finally {
  Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
}
