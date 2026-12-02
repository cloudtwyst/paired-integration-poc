#!/usr/bin/env bash
# All acceptance tests T01-T12.
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/acceptance.mjs"  "$@"
