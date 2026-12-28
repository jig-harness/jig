# Technology choices before hosted hub implementation

A running hub must still renew leases while a dependency is down, tell
an operator what went wrong and keep private work out of diagnostics.
A dashboard reconnecting at the same time must display only the work
the viewer can still see. These requirements connect the runtime, wire
format, storage and browser choices in the [hosted hub](../hosted-hub.md).

Use these findings for the shared contracts in the
[build order](../hosted-hub.md#build-order). They apply to the proposed
cutover for [the hub](../control-plane.md) (retired plan item 49), the retired standalone dispatcher (retired plan item 33) and [plan item 42](../plan.md). The experiments add
no dependencies to installed products. Re-run them with the versions
selected for implementation.

## What to settle before writing handlers

| Boundary | Contract to keep | Recommendation and evidence |
| --- | --- | --- |
| [Diagnostics and errors](../hub-observability.md) | Explicit request context, typed failures and separate safe projections for local logs, health and export | Prefer [LogTape](../../GLOSSARY.md#logtape) for local structured logs. Interleaved messages retained their own IDs. Use the existing governed exporter. Keep the existing JSON writer available if the installed adapter cannot bound work. |
| [Time and recovery](../hub-resilience.md) | Persist the hold and one leased probe per dependency key. Separate wall time from elapsed time and wake-ups. Share one outbound budget across all attempts. | The bounded model catches stale probes. [Effect](../../GLOSSARY.md#effect)'s test clock exercised cancellation and rollback. Keep the runtime replaceable until supervision, resource cleanup and isolated builds pass together. |
| [Application interfaces](../hub-application.md) | A single [TypeBox](../../GLOSSARY.md#typebox) contract, separate client surfaces, byte verification before decoding and strict validation before action | [Elysia and Eden Treaty](../../GLOSSARY.md#elysia-and-eden-treaty) remain candidates. Explicit validation was necessary to reject extra fields and coerced numbers. Keep the browser package independent of host routes. |
| [Browser state](../hub-application.md) | Apply a whole authorized batch at a time, clear invalidated data and control retries above the presentation library | Exercise the [React](../../GLOSSARY.md#react) client against real reconnects. Require the [approved dashboard](../prototypes/relay-dashboard/README.md) and access checks on desktop and phone before adoption. |
| [Recovery log](../hub-application.md) | Fence stale writers, verify independent history and replay decisions without repeating sends | An isolated database survived loss of the hub database in the trial. Keep [SQLite at cutover](../hub-data.md#database-design). Test independent failure domains and restore procedures before using any recovery service. |

## How these choices fit the decisions

- [ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
  reopens the hosted concurrency choice while preserving portable core
  interfaces. Keep [ADR-0012](../../docs/adr/ADR-0012-failures-as-values.md)'s
  failure values across every service boundary, even if an adapter uses
  a library internally.
- [Time is Temporal](../../docs/adr/ADR-0018-time-is-temporal.md) governs
  dates and clock access. [ADR-0021](../../docs/adr/ADR-0021-outbound-calls-are-governed.md)
  governs each outbound attempt, including probes and telemetry. A timer,
  retry library or logger cannot independently send work.
- Preserve the [protocol generation rule](../../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md)
  and [evidence review](../hosted-hub.md#evidence-before-generating-validators).
  Carry the [Health projection](../hub-protocol/fixtures/accepted/health-holds.json)
  into the same versioned definitions and exercise every consumer. The
  examples here settle no delivery accounting or authority questions.

## Evidence still needed

Start with the individual experiments linked above. Then use an installed
hub, dispatcher and browser together. Hold a dependency open, restart
the probe owner, narrow a viewer grant and disconnect the collector.
Advance time through expiry and deliver the old success after the new
probe starts. Require one current probe, a charged attempt for each
send, no stale closure, no hidden dependency in Health, no leaked
credential and a renewal within its deadline. Restore from an older
snapshot and repeat across an epoch change.

Apply the [verification requirements](../hub-verification.md) to the
implemented transitions, including independent models, replay, hostile
messages, isolated installation and load. A passing experiment establishes
only the behavior it exercised. Adopt a library when its adapter passes
those checks, and record a change to a standing decision before relying
on different behavior.
