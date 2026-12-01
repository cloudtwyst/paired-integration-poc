#!/usr/bin/env bash
# Correlate a past run's request IDs in Application Insights (APIM requests + paired-replication
# traces + mock-receipt traces). Run a few minutes after the tests; ingestion lags.
# Usage: tests/telemetry-check.sh [tests/results/run-<id>.json]   (default: latest run)
set -euo pipefail
DIR="$(dirname "${BASH_SOURCE[0]}")"
FILE="${1:-$(ls -t "$DIR"/results/run-*.json 2>/dev/null | grep -v telemetry | head -1)}"
[[ -n "$FILE" ]] || { echo "no results file found" >&2; exit 1; }
exec node "$DIR/acceptance.mjs" --telemetry "$FILE"
