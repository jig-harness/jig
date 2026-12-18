#!/usr/bin/env bash
# Keep the model checker's output in scratch space and require each broken variant to fail.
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
  # A process failure without a trace must fail the check rather than count
  # as the expected invariant violation.
  test -s "$name.json"
}

# The trace must show the intended fault, not merely some violation: its event
# order, and the incident's flags at the listed state indexes (negative counts
# from the end).
trace_shows() {
  local name=$1 events=$2 states=$3
  TRACE="$name.json" EVENTS="$events" STATES="$states" bun -e '
    const trace = JSON.parse(await Bun.file(process.env.TRACE).text());
    const incidents = trace.states.map((state) => state.incident);
    const events = incidents.map((incident) => incident.event);
    const fail = (why) => {
      console.error(`${process.env.TRACE}: ${why}`);
      process.exit(1);
    };
    if (JSON.stringify(events) !== process.env.EVENTS)
      fail(`events ${JSON.stringify(events)}, expected ${process.env.EVENTS}`);
    for (const [index, expected] of JSON.parse(process.env.STATES)) {
      const actual = incidents.at(index) ?? {};
      for (const [key, value] of Object.entries(expected))
        if (actual[key] !== value)
          fail(`state ${index}: ${key} is ${actual[key]}, expected ${value}`);
    }
  '
}

verify --invariant=blocksUnverifiedMerge
counterexample send-before-intent blocksUnverifiedMerge --step=sendBeforeIntent
trace_shows send-before-intent \
  '["start","finalRead","send","crash","noIntent","otherSent"]' \
  '[[2,{"pending":false}],[-1,{"uncertain":true,"otherSent":true}]]'
counterexample failed-pause-write blocksUnverifiedMerge --step=loseInterlockOnWriteFailure
trace_shows failed-pause-write \
  '["start","finalRead","send","lostReply","pauseWriteFailed","otherSent"]' \
  '[[4,{"pending":false,"paused":false}],[-1,{"uncertain":true,"otherSent":true}]]'
counterexample late-hold noSendAfterHold
trace_shows late-hold \
  '["start","finalRead","holdArrived","send"]' \
  '[[-1,{"sentWithHold":true}]]'
