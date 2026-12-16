<#
.SYNOPSIS
    Set up and start AutoClipper (backend + web app) for a demo, from any clone of the repo.

.DESCRIPTION
    Double-click scripts\demo.cmd, or run from anywhere:
        powershell -ExecutionPolicy Bypass -File scripts\demo.ps1
    (scripts/demo.sh is the macOS/Linux equivalent.)
    It installs dependencies, fills in what .env and web\.env.local need, checks tools,
    starts `autoclipper serve` and the Next.js dev server in their own windows, waits for
    both, loads the main pages once so they are compiled, and opens the browser. Re-running
    it is safe: finished steps are skipped. An AutoClipper server already running from
    another folder, or in the other job mode, is shown and can be stopped.

    Without Twitch credentials in .env it still starts real analysis: YouTube links work,
    and a Twitch link (the demo VOD too) says it needs the credentials, as the summary at
    the end repeats. -Mock starts the built-in sample jobs.

.PARAMETER Mock
    Force mock mode: sample jobs instead of real analysis.
.PARAMETER SkipInstall
    Skip `uv sync`, `npm ci` and tool downloads (faster when already set up).
.PARAMETER DemoVod
    The VOD link to copy to the clipboard for the start page.
.PARAMETER ApiPort
    Backend port (default 8000).
.PARAMETER WebPort
    Web app port (default 3000).
#>
[CmdletBinding()]
param(
    [switch]$Mock,
    [switch]$SkipInstall,
    [string]$DemoVod = "https://www.twitch.tv/videos/2941757172",
    [int]$ApiPort = 8000,
    [int]$WebPort = 3000
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Write-Step([string]$Text) { Write-Host "`n==> $Text" -ForegroundColor Cyan }
function Fail([string]$Text) { Write-Host "ERROR: $Text" -ForegroundColor Red; exit 1 }

# Single-quote a value for a -Command string (paths may contain apostrophes).
function ConvertTo-Quoted([string]$Value) { "'" + ($Value -replace "'", "''") + "'" }

function Test-Port([int]$Port) {
    $null -ne (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

# Body of a URL, or $null when nothing answers.
function Get-UrlBody([string]$Url, [int]$TimeoutSec) {
    try { (Invoke-WebRequest -UseBasicParsing $Url -TimeoutSec $TimeoutSec).Content } catch { $null }
}

# True when web\node_modules is missing or older than web\package-lock.json (e.g. after a pull).
function Test-WebDepsStale {
    $installed = Join-Path $Root "web\node_modules\.package-lock.json"
    if (-not (Test-Path $installed)) { return $true }
    (Get-Item (Join-Path $Root "web\package-lock.json")).LastWriteTimeUtc -gt (Get-Item $installed).LastWriteTimeUtc
}

# Reads NAME=value like python-dotenv: quotes and spaces are dropped, and an unquoted value's
# " # comment" is ignored (so "NAME= # x" counts as empty).
function Get-EnvValue([string]$Path, [string]$Name) {
    if (-not (Test-Path $Path)) { return "" }
    $line = Get-Content -Encoding UTF8 $Path | Where-Object { $_ -match "^\s*$Name\s*=" } | Select-Object -First 1
    if ($null -eq $line) { return "" }
    $value = ($line -split "=", 2)[1].Trim()
    if ($value -match '^"([^"]*)"') { return $Matches[1] }
    if ($value -match "^'([^']*)'") { return $Matches[1] }
    if ($value.StartsWith("#")) { return "" }
    return ($value -replace '\s+#.*$', '').Trim()
}

function Set-EnvValue([string]$Path, [string]$Name, [string]$Value) {
    $lines = @(Get-Content -Encoding UTF8 $Path)
    $found = $false
    # @() keeps a one-line result an array, so += below appends a line instead of concatenating.
    $lines = @($lines | ForEach-Object {
        if (-not $found -and $_ -match "^\s*$Name\s*=") { $found = $true; "$Name=$Value" } else { $_ }
    })
    if (-not $found) { $lines += "$Name=$Value" }
    Write-EnvLines $Path $lines
}

# Deletes every NAME= line from an env file and returns the deleted lines.
function Remove-EnvValue([string]$Path, [string]$Name) {
    $lines = @(Get-Content -Encoding UTF8 $Path)
    $removed = @($lines | Where-Object { $_ -match "^\s*$Name\s*=" })
    if ($removed.Count -gt 0) {
        Write-EnvLines $Path @($lines | Where-Object { $_ -notmatch "^\s*$Name\s*=" })
    }
    return $removed
}

# UTF-8 without BOM, LF endings, so python-dotenv reads it the same everywhere.
function Write-EnvLines([string]$Path, [string[]]$Lines) {
    [IO.File]::WriteAllText($Path, (($Lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
}

# The processes behind an AutoClipper server on a port: the listener, then the parents that
# belong to the same server (uv, npx, next, the window demo.ps1 opened for it), nearest first.
# The terminal or program that started them is left out.
function Get-ServerProcesses([int]$Port) {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    $found = @()
    if ($null -eq $conn) { return $found }
    $id = [int]$conn.OwningProcess
    for ($i = 0; $i -lt 8 -and $id -gt 0; $i++) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction SilentlyContinue
        if ($null -eq $proc) { break }
        if ($found.Count -gt 0) {
            # A parent ID can be reused by a newer, unrelated process once the parent has exited.
            if ($proc.CreationDate -gt $found[-1].CreationDate) { break }
            if ("$($proc.CommandLine)" -notmatch 'autoclipper\b.*\bserve\b|\bnext\b') { break }
        }
        $found += $proc
        $id = [int]$proc.ParentProcessId
    }
    return $found
}

# The repo folder a server runs from (from its processes' paths), or "" when it can't be told.
function Get-ServerFolder($Procs) {
    foreach ($proc in $Procs) {
        if ("$($proc.CommandLine)" -match '([A-Za-z]:\\[^"'']*?)\\(web\\node_modules|\.venv)\\') { return $Matches[1] }
    }
    return ""
}

# True when one of a server's processes names this repo folder.
function Test-FromThisFolder($Procs) {
    $pattern = [regex]::Escape($Root) + '([\\''"\s]|$)'
    foreach ($proc in $Procs) { if ("$($proc.CommandLine)" -match $pattern) { return $true } }
    return $false
}

# Shows an AutoClipper server that shouldn't be reused and offers to stop it. True when stopped.
function Confirm-StopServer([string]$What, [int]$Port, $Procs, [string]$Reason) {
    $folder = Get-ServerFolder $Procs
    if (-not $folder) { $folder = "a folder that can't be told" }
    Write-Host "The AutoClipper $What on port $Port $Reason." -ForegroundColor Yellow
    if ($Procs.Count -gt 0) { Write-Host "  PID $($Procs[0].ProcessId), running from $folder" }
    $answer = Read-Host "Stop it and start a fresh one from this folder? [Y/n]"
    if ("$answer" -match '^\s*n') {
        Write-Host "Keeping it. It may run older code or other settings than this folder." -ForegroundColor Yellow
        return $false
    }
    if ($Procs.Count -eq 0) { Fail "Could not tell which program uses port $Port. Close the old AutoClipper windows, then run this again." }
    $top = $Procs[-1].ProcessId
    # cmd keeps taskkill's messages away from Windows PowerShell 5.1 (see uv sync below). /T
    # stops the whole tree, including Next.js's worker processes.
    cmd /c "taskkill /PID $top /T /F >nul 2>&1"
    for ($i = 0; $i -lt 20 -and (Test-Port $Port); $i++) { Start-Sleep -Milliseconds 500 }
    if (Test-Port $Port) { Fail "Port $Port is still in use after stopping PID $top. Close the old AutoClipper windows, then run this again." }
    Write-Host "Stopped it (PID $top and its child processes)."
    return $true
}

# 1. Prerequisites -----------------------------------------------------------
Write-Step "Checking prerequisites"
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Fail "uv is not installed. Install it: winget install astral-sh.uv  (then open a new terminal)"
}
$NodeFix = "Install it: winget install OpenJS.NodeJS.24  (then open a new terminal)"
if (-not (Get-Command npm -ErrorAction SilentlyContinue) -or -not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail "Node.js is not installed. The web app needs Node.js 24. $NodeFix"
}
# web\package.json needs Node 24. Older versions break the web app; newer ones aren't tested.
$NodeVersion = "$(node -v)".Trim()
$NodeMajor = if ($NodeVersion -match '^v(\d+)\.') { [int]$Matches[1] } else { 0 }
if ($NodeMajor -lt 24) { Fail "Found Node.js '$NodeVersion', but the web app needs Node.js 24. $NodeFix" }
Write-Host "uv and Node.js $NodeVersion found."
if ($NodeMajor -gt 24) {
    Write-Host "The web app is built and tested on Node.js 24, not $NodeVersion. If it fails to start: winget install OpenJS.NodeJS.24" -ForegroundColor Yellow
}

# 2. .env --------------------------------------------------------------------
Write-Step "Preparing .env"
$EnvFile = Join-Path $Root ".env"
if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $Root ".env.example") $EnvFile
    Write-Host "Created .env from .env.example."
}
if (-not (Get-EnvValue $EnvFile "AUTOCLIPPER_CHAT_HASH_SALT")) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    Set-EnvValue $EnvFile "AUTOCLIPPER_CHAT_HASH_SALT" (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
    Write-Host "Generated AUTOCLIPPER_CHAT_HASH_SALT (keeps chat and viewer clips enabled)."
}
$HasTwitch = (Get-EnvValue $EnvFile "TWITCH_CLIENT_ID") -and (Get-EnvValue $EnvFile "TWITCH_CLIENT_SECRET")
if (-not $HasTwitch -and -not $Mock) {
    Write-Host "TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET are empty in .env." -ForegroundColor Yellow
    Write-Host "YouTube links work without them. For Twitch VODs, add the team's shared Twitch app credentials (or your own from https://dev.twitch.tv/console). Use -Mock for the built-in sample jobs." -ForegroundColor Yellow
}
$Jobs = if ($Mock) { "mock" } else { "pipeline" }

# 3. Dependencies and tools --------------------------------------------------
if (-not $SkipInstall) {
    Write-Step "Installing Python dependencies (uv sync --extra captions)"
    # cmd merges uv's stderr into stdout itself: Windows PowerShell 5.1 would wrap each stderr
    # line in an error record, which stops the script under $ErrorActionPreference = "Stop".
    cmd /c "uv sync --extra captions 2>&1" | Tee-Object -Variable SyncOutput
    $SyncExit = $LASTEXITCODE
    if ($SyncExit -ne 0) {
        # The captions extra (faster-whisper/onnxruntime) has no wheel for some platforms, e.g.
        # Windows on ARM. Everything else works without it. Any other error (network, lockfile,
        # disk) is shown as is, since it isn't about the platform.
        $SyncText = ($SyncOutput | Out-String)
        if ($SyncText -match "wheel for the current platform|only has wheels for|has no wheels|no matching wheel") {
            Write-Host "Captions unavailable on this platform; installing without them (exports work with captions off)." -ForegroundColor Yellow
        } else {
            Write-Host "uv sync --extra captions failed (exit $SyncExit):" -ForegroundColor Yellow
            $SyncErrors = @($SyncOutput | Where-Object { "$_" -match "^\s*(error|caused by|hint)" } | Select-Object -Last 15)
            if ($SyncErrors.Count -eq 0) { $SyncErrors = @($SyncOutput | Select-Object -Last 15) }
            $SyncErrors | ForEach-Object { Write-Host "$_" }
            Write-Host "Trying again without captions (exports work with captions off)." -ForegroundColor Yellow
        }
        uv sync
        if ($LASTEXITCODE -ne 0) { Fail "uv sync failed." }
    }

    # Mock mode still needs FFmpeg (the backend renders sample videos); pipeline mode also
    # needs TwitchDownloaderCLI. Both are skipped quickly when already installed.
    if ($Mock) {
        Write-Step "Installing pinned FFmpeg if missing (autoclipper setup-tools --tool ffmpeg)"
        uv run autoclipper setup-tools --tool ffmpeg
    } else {
        Write-Step "Installing pinned FFmpeg and TwitchDownloaderCLI if missing (autoclipper setup-tools)"
        uv run autoclipper setup-tools
    }
    if ($LASTEXITCODE -ne 0) { Write-Host "setup-tools reported a problem; see the doctor output below." -ForegroundColor Yellow }

    Write-Step "Installing web dependencies (npm ci)"
    if (-not (Test-WebDepsStale)) {
        Write-Host "web\node_modules is up to date; skipping."
    } else {
        Push-Location (Join-Path $Root "web")
        try {
            npm ci
            if ($LASTEXITCODE -ne 0) { Fail "npm ci failed." }
        } finally { Pop-Location }
    }
} elseif (-not (Test-Path (Join-Path $Root ".venv")) -or -not (Test-Path (Join-Path $Root "web\node_modules"))) {
    Fail "-SkipInstall needs an existing .venv and web\node_modules. Run once without it."
} elseif (Test-WebDepsStale) {
    Write-Host "web\package-lock.json changed since the last npm ci; run once without -SkipInstall if the web app fails." -ForegroundColor Yellow
}

$WebEnv = Join-Path $Root "web\.env.local"
$ApiOrigin = "http://127.0.0.1:$ApiPort"
if (-not (Test-Path $WebEnv)) { Set-Content -Path $WebEnv -Value "" -Encoding ascii }
Set-EnvValue $WebEnv "NEXT_PUBLIC_API_ORIGIN" $ApiOrigin
# A leftover NEXT_PUBLIC_API_MODE (mock or sample) wins over the origin above, so the web app
# would quietly show fake data instead of talking to this backend.
$RemovedMode = Remove-EnvValue $WebEnv "NEXT_PUBLIC_API_MODE"
if ($RemovedMode) {
    Write-Host "Removed '$($RemovedMode -join "', '")' from web\.env.local: it made the web app show fake data instead of using the backend." -ForegroundColor Yellow
}

# 4. Health check ------------------------------------------------------------
Write-Step "Checking setup (autoclipper doctor)"
uv run autoclipper doctor --jobs $Jobs
if ($LASTEXITCODE -ne 0) { Write-Host "doctor reported problems (see above); continuing." -ForegroundColor Yellow }

# 5. Start -------------------------------------------------------------------
Write-Step "Starting the app"
$ChildPs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command")
# An open port must belong to AutoClipper; otherwise stop now instead of waiting 3 minutes.
# Both ports are checked before anything starts.
$ApiRunning = Test-Port $ApiPort
$WebRunning = Test-Port $WebPort
$health = $null
if ($ApiRunning) {
    try { $health = Get-UrlBody "$ApiOrigin/api/v1/health" 30 | ConvertFrom-Json } catch { }
    if ($null -eq $health -or $null -eq $health.job_runner) {
        Fail "Port $ApiPort is in use by another program (it does not answer as the AutoClipper backend). Stop that program or pick another port with -ApiPort N."
    }
}
if ($WebRunning) {
    $page = Get-UrlBody "http://localhost:$WebPort" 30
    if ($null -eq $page -or -not $page.Contains("AutoClipper")) {
        Fail "Port $WebPort is in use by another program (it does not answer as the AutoClipper web app). Stop that program or pick another port with -WebPort N."
    }
}
# A server from another folder (e.g. an older checkout) or in the other job mode would run the
# wrong code or settings: say what it is and offer to stop it. One from this folder is reused.
if ($ApiRunning) {
    $ApiProcs = @(Get-ServerProcesses $ApiPort)
    $Reasons = @()
    if (-not (Test-FromThisFolder $ApiProcs)) { $Reasons += "was started from another folder" }
    if ($health.job_runner -ne $Jobs) { $Reasons += "runs $($health.job_runner) jobs, not $Jobs" }
    if ($Reasons.Count -gt 0) { $ApiRunning = -not (Confirm-StopServer "backend" $ApiPort $ApiProcs ($Reasons -join " and ")) }
    if ($ApiRunning) { Write-Host "Port $ApiPort already has an AutoClipper backend; using it." -ForegroundColor Yellow }
}
if ($WebRunning) {
    $WebProcs = @(Get-ServerProcesses $WebPort)
    if (-not (Test-FromThisFolder $WebProcs)) {
        $WebRunning = -not (Confirm-StopServer "web app" $WebPort $WebProcs "was started from another folder")
    }
    if ($WebRunning) { Write-Host "Port $WebPort already has the AutoClipper web app; using it." -ForegroundColor Yellow }
}

# Each server window writes an exit marker when its server stops, so the wait below can stop
# early. Old markers are cleared, and the run id in the name keeps a window from an earlier run
# from ending this one.
$LogDir = Join-Path $Root "artifacts\demo-logs"
New-Item -ItemType Directory -Force $LogDir | Out-Null
Remove-Item (Join-Path $LogDir "*.exited") -ErrorAction SilentlyContinue
$RunId = [guid]::NewGuid().ToString("N").Substring(0, 8)
$Watched = @()
function Get-ExitMarkerCommand([string]$Marker, [string]$What) {
    # Single quotes only: Start-Process passes this on a command line, which drops double quotes.
    "; Set-Content -LiteralPath $(ConvertTo-Quoted $Marker) -Value `$LASTEXITCODE; Write-Host 'The $What stopped. Read the error above, then close this window.' -ForegroundColor Red"
}

if (-not $ApiRunning) {
    # The backend's default CORS origins only cover port 3000.
    $Cors = ""
    if ($WebPort -ne 3000 -and -not $env:AUTOCLIPPER_CORS_ORIGINS) {
        $Cors = "`$env:AUTOCLIPPER_CORS_ORIGINS = 'http://localhost:$WebPort,http://127.0.0.1:$WebPort'; "
    }
    $Marker = Join-Path $LogDir "backend-$RunId.exited"
    $Proc = Start-Process powershell -PassThru -ArgumentList ($ChildPs + @(
        "`$Host.UI.RawUI.WindowTitle = 'AutoClipper backend'; Set-Location $(ConvertTo-Quoted $Root); ${Cors}uv run autoclipper serve --port $ApiPort --jobs $Jobs$(Get-ExitMarkerCommand $Marker 'backend')"))
    $Watched += [pscustomobject]@{ Name = "backend"; Process = $Proc; Marker = $Marker }
}
if (-not $WebRunning) {
    # npx rather than `npm run dev -- --port`: Windows PowerShell 5.1 drops the `--` for npm.
    $Marker = Join-Path $LogDir "web-$RunId.exited"
    $Proc = Start-Process powershell -PassThru -ArgumentList ($ChildPs + @(
        "`$Host.UI.RawUI.WindowTitle = 'AutoClipper web'; Set-Location $(ConvertTo-Quoted (Join-Path $Root 'web')); npx --no-install next dev --port $WebPort$(Get-ExitMarkerCommand $Marker 'web app')"))
    $Watched += [pscustomobject]@{ Name = "web"; Process = $Proc; Marker = $Marker }
}

Write-Host "Waiting for the backend and web app (first start can take a minute)..."
$ready = $false
for ($i = 0; $i -lt 90; $i++) {
    try {
        Invoke-WebRequest -UseBasicParsing "$ApiOrigin/api/v1/health" -TimeoutSec 2 | Out-Null
        Invoke-WebRequest -UseBasicParsing "http://localhost:$WebPort" -TimeoutSec 10 | Out-Null
        $ready = $true
        break
    } catch { }
    # Stop as soon as a server we started exits instead of waiting out the 3 minutes.
    foreach ($w in $Watched) {
        if (Test-Path -LiteralPath $w.Marker) {
            Fail "The $($w.Name) stopped while starting. Read the error in the 'AutoClipper $($w.Name)' window."
        }
        if ($w.Process.HasExited) {
            Fail "The 'AutoClipper $($w.Name)' window was closed while starting. Run this again."
        }
    }
    Start-Sleep -Seconds 2
}
if (-not $ready) { Fail "The app did not come up in 3 minutes. Check the two AutoClipper windows for errors." }

# `next dev` compiles each page on its first visit, which is slow in the middle of a demo, so
# visit the demo path's pages once now. A placeholder job id still compiles the job pages.
Write-Host "Loading the main pages once so they open quickly (the first time takes a minute)..."
foreach ($WarmPath in @("/", "/new", "/library", "/jobs/warmup/results", "/jobs/warmup/results/warmup")) {
    try { Invoke-WebRequest -UseBasicParsing "http://localhost:$WebPort$WarmPath" -TimeoutSec 120 | Out-Null } catch { }
}

# A backend that was kept running may use the other job mode, so report what it says.
$RunningJobs = $Jobs
try {
    $health = Get-UrlBody "$ApiOrigin/api/v1/health" 10 | ConvertFrom-Json
    if ($health.job_runner) { $RunningJobs = $health.job_runner }
} catch { }

Start-Process "http://localhost:$WebPort"
$Copied = $true
try { Set-Clipboard $DemoVod } catch { $Copied = $false }
Write-Host "`nAutoClipper is running ($RunningJobs mode)." -ForegroundColor Green
Write-Host "  Web app:  http://localhost:$WebPort"
Write-Host "  API docs: $ApiOrigin/docs"
if ($Copied) {
    Write-Host "  Demo VOD: $DemoVod  (copied to clipboard; paste it on the start page)"
} else {
    Write-Host "  Demo VOD: $DemoVod  (paste it on the start page)"
}
Write-Host "Close the two AutoClipper windows to stop it."
if ($RunningJobs -eq "mock") {
    Write-Host ""
    Write-Host "  Running in MOCK mode: built-in fake jobs, no real analysis.  " -ForegroundColor Black -BackgroundColor Yellow
    if ($Jobs -eq "mock") {
        Write-Host "  -Mock was given. Run without it for real analysis." -ForegroundColor Yellow
    } else {
        Write-Host "  The backend you kept running uses mock jobs. Stop it and run this again for real analysis." -ForegroundColor Yellow
    }
}

if ($RunningJobs -eq "pipeline" -and -not $HasTwitch) {
    # Real analysis without Twitch keys: YouTube links work, Twitch links (the demo VOD too) don't.
    Write-Host ""
    Write-Host "  Twitch links need keys: add TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET to .env and run" -ForegroundColor Yellow
    Write-Host "  this again. YouTube links work now; -Mock shows the built-in sample jobs." -ForegroundColor Yellow
}
