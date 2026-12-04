#!/usr/bin/env bash
# dev.sh — thin wrapper so the Playbook's `scripts/dev.sh` convention works.
# Forwards all arguments to the cross-platform Node orchestrator.
#
#   ./scripts/dev.sh [--postgres] [--admin-token <t>] [--project <path>] \
#                    [--relay-port 4700] [--runner-port 4600] [--help]
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$DIR/dev.mjs" "$@"
