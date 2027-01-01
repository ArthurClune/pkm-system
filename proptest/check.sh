#!/usr/bin/env bash
# Property-check gate. Usage: proptest/check.sh [auto|server|web] [--seed N]
#   [--path P] [--replay-path R]   (web only: replay a fast-check failure)
#   [--file F]                     (web only: one suite, a vitest file filter)
#   [--test ID]                    (server only: one test, or one test file)
#   [--jobs N]                     (server only: how many tests run at once)
# Design: docs/superpowers/specs/2026-10-02-property-checks-server-design.md
set -euo pipefail
repo="$(git rev-parse --show-toplevel)"
cd "$repo/server"
TZ=Europe/London PYTHONPATH="$repo/server/tooling" exec uv run python -m proptest.run "$@"
