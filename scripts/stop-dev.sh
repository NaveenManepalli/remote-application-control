#!/usr/bin/env bash
# stop-dev.sh — thin wrapper around the cross-platform Node port-freeing helper.
#
#   ./scripts/stop-dev.sh [--ports 4600,4700]
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$DIR/stop-dev.mjs" "$@"
