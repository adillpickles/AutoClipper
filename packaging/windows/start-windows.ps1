[CmdletBinding()]
param(
    [int]$ApiPort,
    [int]$WebPort,
    [switch]$Mock
)

$ErrorActionPreference = "Stop"
$state = Join-Path (Split-Path -Parent $PSScriptRoot) ".launcher"
New-Item -ItemType Directory -Force -Path $state | Out-Null
try {
    # Keep a second double-click from changing the same .env, dependencies or build.
    $session = [IO.File]::Open((Join-Path $state "session.lock"), "OpenOrCreate", "ReadWrite", "None")
} catch [IO.IOException] {
    Write-Host "AutoClipper could not lock this folder. If its window is already open, use that window to stop it." -ForegroundColor Red
    exit 1
}

try {
    & (Join-Path $PSScriptRoot "demo.ps1") -Packaged @PSBoundParameters
    exit $LASTEXITCODE
} finally {
    $session.Dispose()
}
