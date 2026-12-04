#!/usr/bin/env bash
# Seed idempotent test data across the running Altered local dev stack.
# Usage: ./seed.sh [--only=events,website,decks,collection,ownership] [--dry-run]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (v20+) is required to run the seed script." >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "Error: Docker is not running. Start the Aspire stack first (./run.sh)." >&2
  exit 1
fi

exec node "$SCRIPT_DIR/seed/seed-test-data.mjs" "$@"
