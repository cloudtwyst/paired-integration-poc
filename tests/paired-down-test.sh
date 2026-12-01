#!/usr/bin/env bash
# Architecture gate: paired failing / unreachable / slow, and primary failing.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs" T03a T03b T04 T05 "$@"
