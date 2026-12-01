#!/usr/bin/env bash
# Repeated traffic (T07_COUNT, default 100; T07_CONCURRENCY, default 10).
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs" T07 "$@"
