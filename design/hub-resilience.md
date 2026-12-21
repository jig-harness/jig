# How the hub tries a failed dependency again

A tracker outage should cost a limited number of reads. Restarting the
hub during the outage must leave the wait intact. A late reply to an old
read must never let a queue of calls through.

For the [hosted hub](hosted-hub.md), keep the
[circuit breaker](../GLOSSARY.md#circuit-breaker) in Jig. Give its
decisions to the same writer that owns the shared quota. The current
[dispatcher hold](../plugin/shared/outbound/hold.ts) stays local to the
tick. Its file is a hint, any answer can release it and a failed read
of the file loses the hold. The hub needs durable ownership and evidence
of recovery. This design changes no shipped behavior.

## What time a decision uses

Extend the [portable ports](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/ports.ts) with a
[clock source](../GLOSSARY.md#clock-source), cancellable waits and
a source of random samples. Pass them to every transport and supervisor.
Keep platform APIs and libraries in adapters.

| Input | Meaning | Use |
| --- | --- | --- |
| `wallMs()` | Hub time in integer milliseconds since the epoch | Store deadlines, waits, lease expiry and observations. Read again under the writer lock. |
| `monotonicMs()` | Elapsed time in this process | Charge queueing, work, retries and cleanup to one deadline. Never persist or compare across restarts. |
| `sleep(ms, signal)` | Wake on elapsed delay or interruption | Clear the losing timer or listener. Recheck cancellation, clocks, budget and ownership on wake. |
| `sample()` | Independent draw in `[0,1)` | Vary a delay. Use a scripted sequence in tests. Credentials and lease identities have separate secure randomness. |

At entry bound the elapsed deadline by the smallest remaining allowance,
including lease, grant and evidence lifetimes. On every subsequent check
take the smaller of the remaining elapsed and wall allowances. A clock
correction cannot extend a live call. Stop admitting probes on untrusted
time, including unexplained clock steps outside the accepted skew.
Require verified wall time and reconstructed durable state at startup.
A timed wake is only a reason to check.

For a hold use the transport's positive base delay and cap. Double the
base per consecutive exhausted failure with saturating arithmetic up to
the cap. Choose a whole millisecond in the upper half of that interval
using the sample, then take the later of that due time and every trusted
server or quota floor. Persist the result once. A restart, replay or
losing contender draws no replacement delay. Overflow or an unverifiable
floor requires operator attention.

## One permit per probe

Register a bounded set of keys per [instance](../GLOSSARY.md#hub-instance).
Each key names one destination, quota owner and fixed operation family.
For each, register a cheap authenticated, read-only recovery check of the
same dependency or declare that none exists. Exclude arbitrary paths and
caller identifiers. Reuse valid observations and combine equivalent reads
inside their authorized scope before requesting a send.

Use the [storage decision](hub-storage/README.md#outbound-holds) for each
transition. SQLite takes the gated writer with `BEGIN IMMEDIATE`.
PostgreSQL locks the existing work partition head and rereads the latest
revision. Both apply the same external recovery append and local commit
before granting a send. No dependency call runs under that lock.

| Current state and event | Decision under the lock |
| --- | --- |
| Closed, normal attempt | Check authority and shared quota before each send, including retries. Bind results to this closed revision and epoch. |
| Closed, exhausted remote `unreachable` or `server-fault` | On the first such call open the hold. Record cause, start and due time. For a key without a safe check require operator action. Ignore late results from an earlier revision. |
| Open or half-open, ordinary call | Return the held failure class immediately with `unsent`, zero requests and a wait when known. Do not count this refusal again. |
| Open, scheduler finds a due check | Verify authority, deadline, current revision and budget. On refusal keep the hold and respect any longer wait. On success reserve the cost, advance the per-key probe generation and enter half-open with one owner and a bounded expiry. |
| Half-open, current validated success | Close the hold and reset backoff. Preserve the generation. Retry pending work only after normal admission. |
| Half-open, failure, cancellation or expiry | Reopen with a fresh delay, retaining the original hold age and trusted floors. Increase backoff only on an exhausted remote failure. Stop automatic probes on a permanent refusal, invalid check or defect. |

Only the original winner may use the committed permit, once. Recheck its
fence and remaining time just before handing off. Bypass answer caches,
request sharing, automatic redirects and retries for this one read. Match
the key, independent recovery epoch, generation, owner and coordinator
fence again at settlement. Require half-open and `wallMs() < expiry` at
the decision point and a timely, uninterrupted response matching the
registered check. Stale callbacks may settle their own cost once. They
cannot change the breaker or publish observations. Record elapsed time,
send evidence and cost even for failures. A lost send acknowledgement
leaves the reservation charged until reconciled.

A restart loses the right to send. Wait out any existing lease, then
reopen. On a restore fence prior writers, replay and advance the epoch
under the [restore rules](hub-storage/README.md#restore-and-transfer).
Reopen inherited probes with a new wait respecting prior floors. Never
reuse a generation in an epoch or wrap a counter. A single valid lease
does not guarantee an expired packet has stopped travelling. This is
why a probe can only read. An operator can repair or register a safe
check through controlled configuration. Only its validated probe may
close the hold. Configuration takes effect at a start, so a new process
makes a key due again that an earlier one stopped probing.

Keep the [closed failure policies](hub-reliability.md#when-to-call-again).
Check local interruption before interpreting transport codes. Quota
waits, local contention, missing access, invalid replies and defects
cannot trip the breaker. A held branch write or launch with uncertain
send evidence keeps its exclusive claim. Neither a probe nor an expired
lease authorizes a replay. Retain the last authorized observation with
its age, remove unverified commands and pause admissions on loss of hub
authority. Keep renewals and acknowledgements running independently.

## What an operator sees

The [Health contract](hub-protocol/catalog-identity-and-sources.md)
shows which hub calls are held, for how long and whether to wait for
a probe, inspect a running one or intervene. Keep host observations
separate. Compare the [active probe](hub-protocol/fixtures/accepted/health-holds.json)
with a [partial snapshot](hub-protocol/fixtures/accepted/viewer-snapshot-reply.json).
Only a fresh, complete, authorized replacement can establish recovery.
Test a grant narrowing during serialization, overflow after filtering,
an expired probe while disconnected and a late delta after reset.

## Decision evidence and remaining checks

In a Bun 1.4.4 comparison with Cockatiel 4.0.0, changing system time
advanced half-open eligibility while retry timers still waited.
Replacing timers too advanced both. Two policies restored from the
same state each let a probe through. Controlling time alone cannot
coordinate independent owners. Keep the durable transition in Jig even
when an adapter supplies clock and timer services.

The [bounded model and Effect trial](hub-stack/resilience/README.md)
exercise ownership and scheduling separately. Before cutover, follow
the [verification plan](hub-verification.md#which-rules-to-prove).
Prove uniqueness of live ownership and that only a current success
closes. Replay the counterexamples against both database adapters.
Race independent connections at equality with the deadline and across
an uncertain append, crash, restore and delayed response. Count actual
sends and quota debits. Require no retries for a probe. Inject clock
skew, a refusing budget, a malformed success and an aborted read
reported as unreachable. Then let a healthy check through. Progress
requires a running scheduler, trustworthy time, available quota,
working storage and a safe check that succeeds.

## Review

On 2026-12-17 an independent reviewer examined the resilience study at
`87ef05f4107e895a71a8617a499ce089d116c5f1`.
