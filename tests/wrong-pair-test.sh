#!/usr/bin/env bash
# Pair isolation: QA traffic never reaches UAT/UAT2 and vice versa; a key with no environment is rejected.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs" T06 T09 "$@"
