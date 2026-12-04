<#
.SYNOPSIS
    Set up and start AutoClipper (backend + web app) for a demo, from any clone of the repo.

.DESCRIPTION
    Run from anywhere:  powershell -ExecutionPolicy Bypass -File scripts\demo.ps1
    (scripts/demo.sh is the macOS/Linux equivalent.)
    It installs dependencies, fills in what .env and web\.env.local need, checks tools,
    starts `autoclipper serve` and the Next.js dev server in their own windows, waits for
    both, and opens the browser. Re-running it is safe: finished steps are skipped.

    Without Twitch credentials in .env it starts the backend in mock mode (built-in sample
    jobs, no Twitch access), so the UI can always be shown.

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
.PARAMETER Packaged
    Run from the Windows download. Offer first-run setup, build the production web app
    and keep both servers running until the user presses Enter.
#>
[CmdletBinding()]
param(
    [switch]$Mock,
    [switch]$SkipInstall,
    [string]$DemoVod = "https://www.twitch.tv/videos/2941757172",
    [int]$ApiPort = 8000,
    [int]$WebPort = 3000,
    [switch]$Packaged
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

function Wait-ForApp([Diagnostics.Process[]]$Servers) {
    Write-Host "Waiting for the backend and web app..."
    $deadline = (Get-Date).AddMinutes(3)
    while ((Get-Date) -lt $deadline) {
        if ($Servers | Where-Object { $_.HasExited }) { return $false }
        if ((Get-UrlBody "$ApiOrigin/api/v1/health" 2) -and (Get-UrlBody $WebUrl 8)) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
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

function Get-Setting([string]$Name) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if (-not [string]::IsNullOrWhiteSpace($value)) { return $value.Trim() }
    Get-EnvValue $EnvFile $Name
}

function Set-EnvValue([string]$Path, [string]$Name, [string]$Value) {
    $lines = @(Get-Content -Encoding UTF8 $Path)
    $found = $false
    $entry = "$Name=$Value"
    # @() keeps a one-line result an array, so += below appends a line instead of concatenating.
    $lines = @($lines | ForEach-Object {
        if (-not $found -and $_ -match "^\s*$Name\s*=") { $found = $true; $entry } else { $_ }
    })
    if (-not $found) { $lines += "$Name=$Value" }
    # UTF-8 without BOM, LF endings, so python-dotenv reads it the same everywhere.
    [IO.File]::WriteAllText($Path, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
}

function Install-Prerequisite([string]$Name, [string]$PackageId) {
    $installArgs = @("install", "--id", $PackageId, "--exact", "--source", "winget")
    $command = "winget " + ($installArgs -join " ")
    if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
        Fail "$Name is required. Install App Installer to enable winget, then run '$command', or install $Name manually. Then reopen AutoClipper."
    }
    Write-Host "$Name is required. AutoClipper can run:"
    Write-Host "  $command"
    if ((Read-Host "Install $Name now? [y/N]") -notmatch '^y(es)?$') {
        Fail "Install $Name with the command above, then reopen AutoClipper."
    }
    & winget.exe @installArgs
    if ($LASTEXITCODE -ne 0) {
        Fail "winget could not install $Name. Run '$command' in a terminal, then reopen AutoClipper."
    }
    # The current launcher did not inherit any PATH changes made by winget.
    $env:Path = (@(
        [Environment]::GetEnvironmentVariable("Path", "Machine")
        [Environment]::GetEnvironmentVariable("Path", "User")
        $env:Path
    ) -join ";")
}

function Test-NodeLts([string]$Major) {
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue) -or
        -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { return $false }
    $installed = & node.exe -p "process.release.lts ? process.versions.node.split('.')[0] : ''"
    $LASTEXITCODE -eq 0 -and $installed -eq $Major
}

function Request-TwitchCredentials {
    Write-Host "AutoClipper uses a Twitch app Client ID and Client Secret to look up real VODs. Get them at https://dev.twitch.tv/console."
    $clientId = Get-Setting "TWITCH_CLIENT_ID"
    $secret = Get-Setting "TWITCH_CLIENT_SECRET"
    $saveId = -not $clientId
    $saveSecret = -not $secret
    if ($saveId) { $clientId = (Read-Host "Twitch Client ID (press Enter for sample mode)").Trim() }
    if (-not $clientId) { return }
    if ($saveSecret) {
        $inputSecret = Read-Host "Twitch Client Secret (press Enter for sample mode)" -AsSecureString
        $secretPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($inputSecret)
        try { $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secretPointer).Trim() }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secretPointer) }
    }
    if (-not $secret) { return }
    if ($clientId -notmatch '^[a-zA-Z0-9_-]+$' -or $secret -notmatch '^[a-zA-Z0-9_-]+$') {
        Write-Host "The Twitch credentials contain unexpected characters. Check them and edit .env to enable real analysis." -ForegroundColor Yellow
        return
    }
    if ($saveId) { Set-EnvValue $EnvFile "TWITCH_CLIENT_ID" $clientId }
    if ($saveSecret) { Set-EnvValue $EnvFile "TWITCH_CLIENT_SECRET" $secret }
}

if ($ApiPort -lt 1 -or $ApiPort -gt 65535 -or $WebPort -lt 1 -or $WebPort -gt 65535 -or $ApiPort -eq $WebPort) {
    Fail "Choose different -ApiPort and -WebPort values between 1 and 65535."
}
$LauncherDir = Join-Path $Root ".launcher"
$ServersFile = Join-Path $LauncherDir "servers.pid"
if ($Packaged -and (Test-Path $ServersFile)) {
    # Servers a previous launch started but never stopped (its window was closed instead of
    # pressing Enter). Only the IDs this launcher wrote are stopped, and only uv/node/python ones.
    foreach ($line in Get-Content $ServersFile) {
        $id = 0
        if (-not [int]::TryParse($line.Trim(), [ref]$id)) { continue }
        $old = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($old -and $old.ProcessName -in @("uv", "node", "python")) {
            Write-Host "Stopping AutoClipper left running by an earlier window (process $id)."
            try { taskkill.exe /PID $id /T /F 2>$null | Out-Null } catch { }
        }
    }
    Remove-Item -Force $ServersFile -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
}
if ($Packaged -and ((Test-Port $ApiPort) -or (Test-Port $WebPort))) {
    Fail "Port $ApiPort or $WebPort is busy. Stop the other app or choose different ports with -ApiPort N and -WebPort N."
}

# 1. Prerequisites -----------------------------------------------------------
Write-Step "Checking prerequisites"
if ($Packaged) {
    if (-not (Get-Command uv.exe -ErrorAction SilentlyContinue)) {
        Install-Prerequisite "uv" "astral-sh.uv"
    }
    $NodeMajor = (Get-Content -Raw (Join-Path $Root "web\.nvmrc")).Trim()
    # web/package.json pins Node $NodeMajor.x; winget's "LTS" package can be a newer major.
    if (-not (Test-NodeLts $NodeMajor)) { Install-Prerequisite "Node.js $NodeMajor LTS" "OpenJS.NodeJS.$NodeMajor" }
    if (-not (Test-NodeLts $NodeMajor)) {
        Fail "Node.js $NodeMajor LTS with npm is required. Reopen AutoClipper or install this version from https://nodejs.org/."
    }
}
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Fail "uv is not installed. Install it: winget install astral-sh.uv  (then open a new terminal)"
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Fail "Node.js is not installed. Install it: winget install OpenJS.NodeJS.LTS  (then open a new terminal)"
}
Write-Host "uv and Node.js found."

# 2. .env --------------------------------------------------------------------
Write-Step "Preparing .env"
$EnvFile = Join-Path $Root ".env"
$FirstRun = -not (Test-Path $EnvFile)
if ($FirstRun) {
    Copy-Item (Join-Path $Root ".env.example") $EnvFile
    Write-Host "Created .env from .env.example."
}
if (-not (Get-EnvValue $EnvFile "AUTOCLIPPER_CHAT_HASH_SALT")) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    Set-EnvValue $EnvFile "AUTOCLIPPER_CHAT_HASH_SALT" (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
    Write-Host "Generated AUTOCLIPPER_CHAT_HASH_SALT (keeps chat and viewer clips enabled)."
}
if ($Packaged -and $FirstRun -and -not $Mock -and
    (-not (Get-Setting "TWITCH_CLIENT_ID") -or -not (Get-Setting "TWITCH_CLIENT_SECRET"))) {
    Request-TwitchCredentials
}
$HasTwitch = (Get-Setting "TWITCH_CLIENT_ID") -and (Get-Setting "TWITCH_CLIENT_SECRET")
if (-not $HasTwitch -and -not $Mock) {
    Write-Host "Starting in sample mode. Add your Twitch app Client ID and Client Secret to .env for real VODs (https://dev.twitch.tv/console)." -ForegroundColor Yellow
    $Mock = $true
}
$Jobs = if ($Mock) { "mock" } else { "pipeline" }

# 3. Dependencies and tools --------------------------------------------------
$SyncArgs = @()
$RunArgs = @()
if ($Packaged) {
    $SyncArgs = @("--locked", "--no-dev")
    $RunArgs = @("--no-sync")
}
if (-not $SkipInstall) {
    Write-Step "Installing Python dependencies (uv sync --extra captions)"
    # cmd merges uv's stderr into stdout itself: Windows PowerShell 5.1 would wrap each stderr
    # line in an error record, which stops the script under $ErrorActionPreference = "Stop".
    cmd /c "uv sync $SyncArgs --extra captions 2>&1" | Tee-Object -Variable SyncOutput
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
        uv sync @SyncArgs
        if ($LASTEXITCODE -ne 0) { Fail "uv sync failed." }
    }

    # Mock mode still needs FFmpeg (the backend renders sample videos); pipeline mode also
    # needs TwitchDownloaderCLI. Both are skipped quickly when already installed.
    if ($Mock) {
        Write-Step "Installing pinned FFmpeg if missing (autoclipper setup-tools --tool ffmpeg)"
        uv run @RunArgs autoclipper setup-tools --tool ffmpeg
    } else {
        Write-Step "Installing pinned FFmpeg and TwitchDownloaderCLI if missing (autoclipper setup-tools)"
        uv run @RunArgs autoclipper setup-tools
    }
    if ($LASTEXITCODE -ne 0) { Write-Host "setup-tools reported a problem; see the doctor output below." -ForegroundColor Yellow }

    Write-Step "Installing web dependencies (npm ci)"
    if (-not (Test-WebDepsStale)) {
        Write-Host "web\node_modules is up to date; skipping."
    } else {
        Push-Location (Join-Path $Root "web")
        try {
            npm.cmd ci
            if ($LASTEXITCODE -ne 0) { Fail "npm ci failed." }
        } finally { Pop-Location }
    }
} elseif (-not (Test-Path (Join-Path $Root ".venv")) -or -not (Test-Path (Join-Path $Root "web\node_modules"))) {
    Fail "-SkipInstall needs an existing .venv and web\node_modules. Run once without it."
} elseif (Test-WebDepsStale) {
    Write-Host "web\package-lock.json changed since the last npm ci; run once without -SkipInstall if the web app fails." -ForegroundColor Yellow
}

$ApiOrigin = "http://127.0.0.1:$ApiPort"
$WebUrl = "http://localhost:$WebPort"
if ($Packaged) {
    # The public API origin is inlined at build time. Rebuild when it changes.
    $env:NEXT_PUBLIC_API_ORIGIN = $ApiOrigin
    $env:NEXT_PUBLIC_API_MODE = "http"
    $env:NEXT_TELEMETRY_DISABLED = "1"
    $buildOrigin = Join-Path $Root "web\.next\autoclipper-api-origin"
    $buildId = Get-Item (Join-Path $Root "web\.next\BUILD_ID") -ErrorAction SilentlyContinue
    $webDeps = Get-Item (Join-Path $Root "web\node_modules\.package-lock.json") -ErrorAction SilentlyContinue
    if (-not $buildId -or ($webDeps -and $webDeps.LastWriteTimeUtc -gt $buildId.LastWriteTimeUtc) -or
        -not (Test-Path $buildOrigin) -or (Get-Content -Raw $buildOrigin).Trim() -ne $ApiOrigin) {
        Write-Step "Building the web app (first launch or setup change)"
        if (Test-Path -LiteralPath $buildOrigin) { Remove-Item -LiteralPath $buildOrigin }
        Push-Location (Join-Path $Root "web")
        try {
            npm.cmd run build
            if ($LASTEXITCODE -ne 0) { Fail "The web app build failed. See the output above." }
            Set-Content -LiteralPath $buildOrigin -Value $ApiOrigin -Encoding ascii
        } finally { Pop-Location }
    }
} else {
    $WebEnv = Join-Path $Root "web\.env.local"
    if (-not (Test-Path $WebEnv)) { Set-Content -Path $WebEnv -Value "" -Encoding ascii }
    Set-EnvValue $WebEnv "NEXT_PUBLIC_API_ORIGIN" $ApiOrigin
}

# 4. Health check ------------------------------------------------------------
Write-Step "Checking setup (autoclipper doctor)"
uv run @RunArgs autoclipper doctor --jobs $Jobs
if ($LASTEXITCODE -ne 0) { Write-Host "doctor reported problems (see above); continuing." -ForegroundColor Yellow }

# 5. Start -------------------------------------------------------------------
Write-Step "Starting the app"
$Cors = ""
if ($WebPort -ne 3000 -and -not $env:AUTOCLIPPER_CORS_ORIGINS) {
    $Cors = "$WebUrl,http://127.0.0.1:$WebPort"
}
if ($Packaged) {
    # Own the two child processes so the launcher can stop both with one action.
    if ((Test-Port $ApiPort) -or (Test-Port $WebPort)) {
        Fail "Port $ApiPort or $WebPort is busy. Stop the other app or choose different ports with -ApiPort N and -WebPort N."
    }
    if ($Cors) { $env:AUTOCLIPPER_CORS_ORIGINS = $Cors }
    $Logs = $LauncherDir
    New-Item -ItemType Directory -Force -Path $Logs | Out-Null
    $Servers = @()
    try {
        $Servers += Start-Process uv.exe -ArgumentList @(
            "run", "--no-sync", "autoclipper", "serve", "--host", "127.0.0.1",
            "--port", $ApiPort, "--jobs", $Jobs
        ) -WorkingDirectory $Root -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $Logs "backend.log") -RedirectStandardError (Join-Path $Logs "backend-errors.log")
        $Servers += Start-Process node.exe -ArgumentList @(
            "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", $WebPort
        ) -WorkingDirectory (Join-Path $Root "web") -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $Logs "web.log") -RedirectStandardError (Join-Path $Logs "web-errors.log")
        # Remember the servers, so a launch after this window was closed can stop them.
        Set-Content -Path $ServersFile -Value ($Servers | ForEach-Object { $_.Id }) -Encoding ascii
        if (-not (Wait-ForApp $Servers)) { Fail "AutoClipper could not start. See the logs in $Logs." }
        Write-Host "`nAutoClipper is running ($Jobs mode) at $WebUrl." -ForegroundColor Green
        if ($Mock) { Write-Host "To try a sample, paste https://www.twitch.tv/videos/9000000001 on the start page." }
        try { Start-Process $WebUrl }
        catch { Write-Host "Open $WebUrl in your browser." }
        Write-Host "Press Enter in this window to stop AutoClipper."
        Read-Host | Out-Null
    } finally {
        foreach ($server in $Servers) {
            if (-not $server.HasExited) {
                try { taskkill.exe /PID $server.Id /T /F 2>$null | Out-Null } catch { }
            }
            $server.Dispose()
        }
        Remove-Item -Force $ServersFile -ErrorAction SilentlyContinue
    }
    exit 0
}

$ChildPs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command")
# An open port must belong to AutoClipper; otherwise stop now instead of waiting 3 minutes.
# Both ports are checked before anything starts.
$ApiRunning = Test-Port $ApiPort
$WebRunning = Test-Port $WebPort
if ($ApiRunning) {
    $health = $null
    try { $health = Get-UrlBody "$ApiOrigin/api/v1/health" 30 | ConvertFrom-Json } catch { }
    if ($null -eq $health -or $null -eq $health.job_runner) {
        Fail "Port $ApiPort is in use by another program (it does not answer as the AutoClipper backend). Stop that program or pick another port with -ApiPort N."
    }
    if ($health.job_runner -ne $Jobs) {
        Write-Host "The backend already on port $ApiPort runs $($health.job_runner) jobs, not $Jobs; stop it to switch." -ForegroundColor Yellow
    }
    Write-Host "Port $ApiPort already has an AutoClipper backend; using it." -ForegroundColor Yellow
}
if ($WebRunning) {
    $page = Get-UrlBody $WebUrl 30
    if ($null -eq $page -or -not $page.Contains("AutoClipper")) {
        Fail "Port $WebPort is in use by another program (it does not answer as the AutoClipper web app). Stop that program or pick another port with -WebPort N."
    }
    Write-Host "Port $WebPort already has the AutoClipper web app; using it." -ForegroundColor Yellow
}
if (-not $ApiRunning) {
    # The backend's default CORS origins only cover port 3000.
    $SetCors = if ($Cors) { "`$env:AUTOCLIPPER_CORS_ORIGINS = '$Cors'; " } else { "" }
    Start-Process powershell -ArgumentList ($ChildPs + @(
        "`$Host.UI.RawUI.WindowTitle = 'AutoClipper backend'; Set-Location $(ConvertTo-Quoted $Root); ${SetCors}uv run autoclipper serve --port $ApiPort --jobs $Jobs"))
}
if (-not $WebRunning) {
    # npx rather than `npm run dev -- --port`: Windows PowerShell 5.1 drops the `--` for npm.
    Start-Process powershell -ArgumentList ($ChildPs + @(
        "`$Host.UI.RawUI.WindowTitle = 'AutoClipper web'; Set-Location $(ConvertTo-Quoted (Join-Path $Root 'web')); npx --no-install next dev --port $WebPort"))
}

if (-not (Wait-ForApp @())) { Fail "The app did not come up in 3 minutes. Check the two new windows for errors." }

Start-Process $WebUrl
$Copied = $true
try { Set-Clipboard $DemoVod } catch { $Copied = $false }
Write-Host "`nAutoClipper is running ($Jobs mode)." -ForegroundColor Green
Write-Host "  Web app:  $WebUrl"
Write-Host "  API docs: $ApiOrigin/docs"
if ($Copied) {
    Write-Host "  Demo VOD: $DemoVod  (copied to clipboard; paste it on the start page)"
} else {
    Write-Host "  Demo VOD: $DemoVod  (paste it on the start page)"
}
Write-Host "Close the two AutoClipper windows to stop it."
