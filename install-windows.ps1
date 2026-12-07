# Habblaud for Windows: one-line installer (fork with Gemini / Antigravity and optional own brand). Run in PowerShell:
#   irm https://raw.githubusercontent.com/carlosferreirareis/habblaud/main/install-windows.ps1 | iex
# It needs Git, Node.js 22.12+ and (for the Claude mod) Claude Code. Nothing is installed silently: if something is
# missing it tells you what to install. Running it again updates Habblaud. It creates a Startup shortcut so the
# server starts with Windows, with no console window. Optional environment variables:
#   HABBLAUD_DIR=<folder>        where to put Habblaud (default: %USERPROFILE%\Tools\habblaud)
#   HABBLAUD_NO_STARTUP=1        do not create the Startup shortcut
# Windows PowerShell 5.1 treats any stderr text from git/npm as an error under 'Stop': keep 'Continue' and check exit codes.
$ErrorActionPreference = 'Continue'
$dir = if ($env:HABBLAUD_DIR) { $env:HABBLAUD_DIR } else { Join-Path $env:USERPROFILE 'Tools\habblaud' }
$repo = 'https://github.com/carlosferreirareis/habblaud.git'

function Step($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Run($label) { if ($LASTEXITCODE -ne 0) { throw "$label failed (exit code $LASTEXITCODE)" } }

Step 'Checking requirements'
$missing = @()
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { $missing += 'Git:      winget install Git.Git   (or https://git-scm.com/download/win)' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { $missing += 'Node.js:  winget install OpenJS.NodeJS.LTS   (or https://nodejs.org), version 22.12 or newer' }
else {
  $v = [version](((node -v) -replace '^v', '') -replace '-.*$', '')
  if ($v -lt [version]'22.12') { $missing += "Node.js $v is too old: install 22.12 or newer (winget install OpenJS.NodeJS.LTS)" }
}
if ($missing) {
  Write-Host 'Install these first, then open a NEW PowerShell window and run this command again:' -ForegroundColor Yellow
  $missing | ForEach-Object { Write-Host "  $_" }
  return
}

Step "Getting Habblaud into $dir"
if (Test-Path (Join-Path $dir '.git')) { git -C $dir pull --ff-only; Run 'git pull' }
else {
  [void](New-Item (Split-Path $dir) -ItemType Directory -Force -ErrorAction Stop)
  git clone $repo $dir; Run 'git clone'
}

Push-Location $dir
try {
  Step 'Installing and building (about a minute)'
  npm install --no-audit --no-fund; Run 'npm install'
  npm run build; Run 'npm run build'

  Step 'Claude Code mod (live usage and office)'
  if (Get-Command claude -ErrorAction SilentlyContinue) { npm run mod:install; Run 'npm run mod:install' }
  else { Write-Host 'Claude Code not found: skipped. Install it, then run: npm run mod:install (in this folder).' -ForegroundColor Yellow }

  if (-not $env:HABBLAUD_NO_STARTUP) {
    Step 'Starting with Windows'
    $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Habblaud.lnk'
    $sh = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $sh.TargetPath = Join-Path $env:SystemRoot 'System32\conhost.exe'
    $sh.Arguments = '--headless "' + (Get-Command node).Source + '" dist\server\index.js'
    $sh.WorkingDirectory = $dir
    $sh.Description = 'Habblaud server'
    $sh.Save()
    Write-Host "Shortcut created: $lnk"
  }

  Step 'Starting the server now'
  $up = $false
  try { $up = (Invoke-WebRequest 'http://127.0.0.1:4747/api/health' -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch {}
  if ($up) { Write-Host 'Habblaud is already running. Restart it to use the new version (sign out, or end the node process).' -ForegroundColor Yellow }
  else { Start-Process (Join-Path $env:SystemRoot 'System32\conhost.exe') -ArgumentList ('--headless "' + (Get-Command node).Source + '" dist\server\index.js') -WorkingDirectory $dir }
} finally { Pop-Location }

Write-Host ''
Write-Host 'Done. Open http://localhost:4747' -ForegroundColor Green
Write-Host 'Gemini / Antigravity sessions appear by themselves. Your own brand: see brand\README.md'
