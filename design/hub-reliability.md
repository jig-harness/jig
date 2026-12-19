# How the hosted hub handles failures

A slow tracker must leave room for a host to renew its lease. A lost
reply to a push must never cause a second push. This chapter of the
[hosted hub proposal](hosted-hub.md) defines what each operation can
do, how long it may wait and what remains safe when it fails.

## What a caller can rely on

Describe work as an [effect](../GLOSSARY.md#effect). Each operation
declares its success value, the failures its caller can handle and the
exact [ports](../GLOSSARY.md#port-and-adapter) it needs. For example,
this proposed read starts only when run with those services and a
[unit of work](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/unit.ts).

```ts
type Evidence = {
  send: "unsent" | "sent" | "unknown"
  until: number | null
  interruptedBy: "caller" | "shutdown" | "deadline" | null
}
type Result<A, F extends Failure> =
  | { ok: true, value: A }
  | { ok: false, failure: F & Evidence }
type Operation<A, F extends Failure, R> =
  (ports: R, unit: UnitContext) => Promise<Result<A, F>>
type RunResult<A, F extends Failure> =
  Result<A, F | Failure<"aborted" | "deadline-passed" | "defect">>

declare function loadAttempt(key: ValidatedAttemptKey): Operation<
  Attempt, Failure<"missing" | "unavailable" | "invalid-record">, Pick<HubPorts, "storage">
>
```

These results satisfy [`Outcome`](../plugin/shared/outcome.ts). Keep the
specific failure type through the runner so a caller can handle each
code and inspect [transport details](../plugin/shared/outbound/failure.ts)
including the reset time in epoch milliseconds, or null if unknown.
Record the interruption source before cancelling. Even if the runner
answers first, carry forward the evidence available at that point.
Only explicit proof that a send cannot have started or start later
permits `unsent`. A missing `sent` flag means `unknown`.

An unexpected throw ends only that request, delivery or job. Report the
defect once with a private, redacted stack. Never retry a defect.

Prefer Effect behind the [adapters](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/ports.ts) if it
can supervise concurrent work under these contracts. Reopen that choice
for the hosted workload under [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md).
Require the same cancellation and cleanup tests through
[Elysia and Eden Treaty](../GLOSSARY.md#elysia-and-eden-treaty) on
[Bun](../GLOSSARY.md), a portable core, reproducible
[independent packages](hosted-hub.md#what-each-installation-includes)
and [one error model](../docs/adr/ADR-0012-failures-as-values.md).
The contracts apply whichever runtime passes.

## Validate before use

Treat configuration, request parameters, headers, bodies, remote replies
(including errors), worker results and stored records, even on replay,
as unknown. Bound bytes while reading, including decompressed size.
Verify signed bytes before parsing. Decode against the
[versioned message definitions](hub-interfaces.md#one-definition-for-each-message)
or the source adapter's schema. Bound nesting, lists, strings and numeric
ranges. Reject ambiguous fields and unknown instructions. Check identities,
scope, revisions, expiry and relationships between fields against current
authority. A well-formed result for another attempt cannot settle this one.

Reject invalid input before acting or advancing a cursor. Keep the last
valid observation with its age where still authorized. Isolate a corrupt
record, block decisions depending on it and report its location and
failure code without its contents. Unverifiable policy grants nothing.

## Bound the whole operation

Set a deadline before queueing. Lock waits, connection setup,
body reads, validation, paging, backoff and cleanup share it. Pass the
signal and remaining time to every child. Cap each wait at the earliest
of its own timeout, the parent deadline and any lease, evidence or
permission expiry, reserving time for cleanup. A [30-second long poll](hub-interfaces.md#http-and-reconnects)
gets a longer request deadline. A normal empty reply is a success.

Each unit owns its children and resources. On disconnect, shutdown or
timeout, stop admitting children and signal cancellation. On every exit
close streams, clear timers and try to join children within the cleanup
allowance. Returning a timeout to the caller leaves the supervisor
responsible for surviving children. Isolate blocking or uncooperative
work in a terminable worker or process. Terminate it on cleanup expiry
and retain its locks and capacity until exit is verified. Quarantine
unverified work and alert the operator. Even a verified exit leaves
possibly sent writes to reconcile.

Already accepted jobs resume under their own deadline and lease from
[durable progress](control-plane.md#concurrency-and-failures).

Cap queues, concurrent work and bytes by caller and dependency. Reserve
capacity for renewals, urgent reports and acknowledgements apart from
held polls, refreshes and exports. At capacity refuse new work with a
retry delay before acceptance. Acknowledge only durable intake.

## When to call again

Use the system's [governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
Reuse valid answers and combine identical reads within scope. Admit
every send, including retries and probes, against the shared budget.
Bound and record cost and elapsed time per attempt. Only the transport
retries within a call, under its [failure policy](outbound-calls.md#failure-classes-and-their-policies).

| Result | Next safe action |
| --- | --- |
| `unreachable` or `server-fault` | Allow one read retry if the randomized delay, trusted wait and another attempt fit. Stop on local interruption. |
| `rate-limited` or `local-contention` | Wait for quota reset or defer on a busy local lock. Record a refusal before sending as zero requests. |
| `too-costly` | Halve a paged read within the same budget. Stop if the smallest page fails. For [spent model credit](outbound-calls.md#model-providers), park that account without retry until a person clears it. |
| `unauthorized`, `invalid` or `not-found` | Stop. Report access or contract errors without credentials. Treat absence as conclusive only where the source proves it. |
| Reply to a permission request was lost | Disable retries of `effect.consume`. Request status only. A replay or status response cannot authorize a launch or send. |
| Launch or write may have started, whatever the failure | Keep [exclusive ownership](hosted-hub.md#who-may-publish) even after a timeout, cancellation or lease expiry. Reconcile by identity at the runtime or source. Block replay and reassignment while uncertain. |

Honor `Retry-After` where the source transport trusts it. A
[hub client](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/host/client.ts) uses only the signed refusal's
`retryMs` and ignores the unsigned header.
Only the [delivery protocol](hub-interfaces.md#triggering-a-workflow-elsewhere)
may resubmit an external notification under its original identity and
within the receiver's deduplication window. Never use a write as a probe.

Use the [hub’s durable recovery rules](hub-resilience.md) to extend
the [transport hold](../plugin/shared/outbound/hold.ts) into a
[circuit breaker](../GLOSSARY.md#circuit-breaker) for repeated remote
calls. Key it by registered destination, quota owner and a fixed operation
family. Bound registrations and exclude caller-supplied paths and item
identifiers. Check interruption evidence before counting exhausted
connectivity and server failures. A [locally aborted call](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/outbound.ts)
can report `unreachable`. Exclude it, quota waits and refusals.

Persist the open hold with its cause and next probe time. Refuse calls
immediately as unsent with zero spend. After a capped exponential delay
with jitter and any longer server wait, atomically lease one read-only
probe, with retries and cache hits disabled. Only a validated success
from the current probe closes the hold.
On failure or probe expiry reopen it. Without a safe probe require an
operator check. Keep unrelated destinations running. Show the affected
scope, delay and age in Health. Unverified readiness loses its command.
Loss of hub authority pauses new admissions. Keep
[already admitted operations](hosted-hub.md#who-may-publish) exclusive
until reconciled, even if a local handoff might still be pending.

## What would prove it works

With [separate clocks and a controlled scheduler](hub-resilience.md)
and failing ports, race callers through a restart
and count one probe, then deliver a late success from an expired probe.
Expect the hold to remain. At [target load](hub-data.md#deployment-and-acceptance),
stall the tracker and disconnect slow readers. Check that renewals and
acknowledgements still meet their deadlines and resources return to
baseline. Replay a malformed signed result and lose a successful write's
reply. Expect no cursor advance for the bad result and no second write.
Let a child ignore cancellation past cleanup. Expect a timely caller
timeout, forced termination, no capacity reuse until verified exit and
no breaker failure from the local abort.

## Review

On 2026-12-16 an independent Codex architecture reviewer examined
the reliability contract at `e985e886e365e469a349481667fbf0324c2591e2`.
