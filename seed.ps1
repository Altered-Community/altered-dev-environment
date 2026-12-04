#!/usr/bin/env pwsh
# Seed idempotent test data across the running Altered local dev stack.
# Usage: ./seed.ps1 [--only=events,website,decks,collection,ownership] [--dry-run]
$ErrorActionPreference = 'Stop'
Push-Location -Path $PSScriptRoot
try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Error "Node.js (v20+) is required to run the seed script."
        exit 1
    }
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        Write-Error "Docker CLI is required."
        exit 1
    }
    try { docker info *> $null } catch { }
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Docker is not running. Start Docker Desktop and the Aspire stack first (./run.ps1)."
        exit 1
    }

    node "$PSScriptRoot/seed/seed-test-data.mjs" @args
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
} finally {
    Pop-Location
}
