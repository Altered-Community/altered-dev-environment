#!/usr/bin/env pwsh
# Trust (or remove) the local Altered dev root CA for the current Windows user.
# Run manually by the user — never invoked automatically by the AppHost.
#
# Usage:
#   ./trust-ca.ps1           # Add .data\tls\ca.crt to CurrentUser Root store
#   ./trust-ca.ps1 -Remove   # Remove "Altered Local Dev CA" from CurrentUser Root store

param(
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$CaName = 'Altered Local Dev CA'
$CaPath = Join-Path $PSScriptRoot '.data\tls\ca.crt'

if ($Remove) {
    Write-Host "Removing '$CaName' from the current user's Trusted Root store..." -ForegroundColor Yellow
    certutil -user -delstore Root $CaName
    if ($LASTEXITCODE -ne 0) {
        Write-Error "certutil failed with exit code $LASTEXITCODE."
    }
    Write-Host "Done. Restart your browser to pick up the change." -ForegroundColor Green
    exit 0
}

if (-not (Test-Path -LiteralPath $CaPath)) {
    Write-Error "Local CA certificate not found at '$CaPath'. Start the AppHost once (with Tls:Enabled=true) to generate it."
}

Write-Host "Adding '$CaPath' to the current user's Trusted Root store..." -ForegroundColor Cyan
certutil -user -addstore Root $CaPath
if ($LASTEXITCODE -ne 0) {
    Write-Error "certutil failed with exit code $LASTEXITCODE."
}

Write-Host ""
Write-Host "Trusted '$CaName' for the current Windows user." -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  - Restart Chrome / Edge / browsers so they reload the OS trust store."
Write-Host "  - For Node.js tools, optionally set: `$env:NODE_EXTRA_CA_CERTS = '$CaPath'"
Write-Host "  - For Firefox (uses its own NSS store), import '$CaPath' in Settings > Privacy & Security > View Certificates."
Write-Host "  - To remove it later: ./trust-ca.ps1 -Remove"
