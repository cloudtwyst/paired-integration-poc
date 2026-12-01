#!/usr/bin/env bash
# Mirroring: normal paths, isolation and duplicate behaviour.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs" T01 T02 T06 T08 "$@"
