#!/usr/bin/env bash
# Failure isolation under load: bursts while QA2 is slow (T10), failing (T11) or dropping packets (T12).
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs" T10 T11 T12 "$@"
