#!/usr/bin/env bash
# Keep the model checker's output in scratch space and replay its actual traces.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
model="$root/formal/quint/delegatedMerge.qnt"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cd -- "$scratch"

verify() {
  bunx --package @informalsystems/quint@0.35.0 quint verify "$model" \
    --backend=apalache --apalache-version=0.62.4 --max-steps=8 --verbosity=0 "$@"
}

counterexample() {
  local name=$1 invariant=$2
  shift 2
  if verify --invariant="$invariant" --out-itf="$name.json" "$@"; then
    echo "Expected a counterexample for $name" >&2
    exit 1
  fi
  # The Bun tests also validate the states. A process failure without a trace
  # must fail the check rather than count as the expected invariant violation.
  test -s "$name.json"
}

verify --invariant=blocksUnverifiedMerge
counterexample send-before-intent blocksUnverifiedMerge --step=sendBeforeIntent
counterexample failed-pause-write blocksUnverifiedMerge --step=loseInterlockOnWriteFailure
counterexample late-hold noSendAfterHold

cd -- "$root"
JIG_QUINT_TRACE_DIR="$scratch" bun test tools/formal/delegated-merge-traces.test.ts
