#!/usr/bin/env pwsh
# Seed idempotent test data across the running Altered local dev stack.
# Usage: ./seed.ps1 ['--only=events,website,decks,collection,ownership'] [--dry-run] [--help]
$ErrorActionPreference = 'Stop'

# PowerShell parses unquoted commas (e.g. --only=events,website) as System.Object[].
# Re-join array arguments so both quoted and unquoted --only lists reach Node intact.
$forwardedArgs = @(foreach ($a in $args) {
    if ($a -is [System.Array]) { $a -join ',' } else { [string]$a }
})
$isHelp = ($forwardedArgs -contains '--help') -or ($forwardedArgs -contains '-h')

Push-Location -Path $PSScriptRoot
try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        [Console]::Error.WriteLine('Error: Node.js (v20+) is required to run the seed script.')
        exit 1
    }

    if (-not $isHelp) {
        if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
            [Console]::Error.WriteLine('Error: Docker CLI is required.')
            exit 1
        }

        # Guard native stderr under PS 5.1 (and PS 7.4+ native error pref) so warnings or
        # redirection (`2>&1`) do not raise terminating NativeCommandError exceptions.
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            & docker info *> $null
            $dockerExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($dockerExit -ne 0) {
            [Console]::Error.WriteLine('Error: Docker is not running. Start Docker Desktop and the Aspire stack first (./run.ps1).')
            exit 1
        }
    }

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & node "$PSScriptRoot/seed/seed-test-data.mjs" @forwardedArgs
        $nodeExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($nodeExit -ne 0) {
        exit $nodeExit
    }
} finally {
    Pop-Location
}
