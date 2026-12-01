#!/usr/bin/env bash
# Smoke: primary routing + mirroring on both pairs.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs" T01 T02 "$@"
