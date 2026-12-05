#!/usr/bin/env bash
# Seed idempotent test data across the running Altered local dev stack.
# Usage: ./seed.sh [--only=events,website,decks,collection,ownership] [--dry-run] [--help]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

is_help=false
for arg in "$@"; do
  if [[ "$arg" == "--help" || "$arg" == "-h" ]]; then
    is_help=true
    break
  fi
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (v20+) is required to run the seed script." >&2
  exit 1
fi

if [[ "$is_help" == false ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "Error: Docker CLI is required." >&2
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "Error: Docker is not running. Start the Aspire stack first (./run.sh)." >&2
    exit 1
  fi
fi

exec node "$SCRIPT_DIR/seed/seed-test-data.mjs" "$@"
