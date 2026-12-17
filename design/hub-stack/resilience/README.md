# Can two callers recover the same dependency?

The [hub breaker](../../hub-resilience.md) must keep a wait across a
restart and reject a late success after another caller takes over.
These design experiments run independently of the shipped plugin.

## Explore the lease decisions

From the repository root run `bun tools/design/verify-hub-stack.ts --resilience`.
The [model](check.ts) explores one registered key, initially open and due.
It enumerates the distinct states reachable through nine transitions by
breadth-first search. Callers A and B may return in any order. The model
retains old replies for replay, including after a reported failure.
A lease lasts two ticks, a new wait one tick. Time starts at zero and
advances one tick per clock step. A process restart abandons a lease
until expiry. One independent restore may advance the epoch and reset
the generation. A validated close ends a trace.

On Bun 1.4.4 the model reached 4,931 nonterminal states, including
a successful path after restart, expiry and a new grant. No live lease
was overwritten. Only the latest grant before expiry could close.
Each deliberate fault must produce a counterexample.

| Omitted check | Shortest witness |
| --- | --- |
| Existing lease | A receives another grant immediately |
| Recovery epoch | A gets a grant, restore, wait, A gets the same generation, old success |
| Generation | A gets a grant, failure, wait, A gets the next generation, old success |
| Expiry | A gets a grant, two ticks, success at expiry |

The model assumes serialized durable grants, verified time, available
budget and a fenced restore. It abstracts the handoff to a single
permit. It cannot establish physical request counts, durable storage
behavior, unbounded safety or eventual recovery. Replay these cases
at the adapters under the [verification plan](../../hub-verification.md).

## Compare time and ownership

With repository dependencies installed, run the following from the root.
Resolve the pinned Bun before leaving the checkout. The trial installs
only exact releases in a fresh temporary directory. Neither package
had transitive runtime dependencies in this run. Keep the temporary
lockfile with any report comparing a different resolution.

```sh
(
  set -eu
  runtime=$(bun -e 'console.log(process.execPath)')
  trial=$(mktemp -d)
  cp design/hub-stack/resilience/templates/clock.ts "$trial/clock.ts"
  cp design/hub-stack/resilience/templates/control.ts "$trial/control.test.ts"
  printf '%s\n' '{"private":true,"dependencies":{"effect":"4.2.1","cockatiel":"4.0.0"}}' > "$trial/package.json"
  (cd "$trial" && "$runtime" install --ignore-scripts --minimum-release-age=259200)
  node_modules/.bin/tsc --ignoreConfig --skipLibCheck --noEmit --target esnext \
    --module preserve --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes \
    --types bun "$trial"/*.ts design/hub-stack/resilience/check.ts
  (cd "$trial" && "$runtime" test ./control.test.ts && "$runtime" clock.ts)
)
```

On 2026-12-17 with Bun 1.4.4 both trials passed.

- [Cockatiel 4.0.0](templates/control.ts) opened on one failure.
  Moving system time by 100 milliseconds made a probe eligible while
  the retry still waited. Advancing fake timers by 100 milliseconds
  ran the retry and made a fresh breaker eligible. Each independent
  copy restored from the same serialized state began a probe before
  either completed. That is expected for process-local ownership.
- [Effect 4.2.1](templates/clock.ts) under `TestClock.layer()` kept a
  scheduled retry asleep at 49 milliseconds and woke it at 50. An
  interrupted sleeper never acted. Moving wall time from 50 back to
  10 left elapsed time at 50. The next 100 milliseconds advanced elapsed
  time to 150. This makes the test clock useful inside an Effect adapter.
  Test external timers, socket cancellation and independent clock skew
  separately. Keep the scheduler and time inputs explicit in the core.
