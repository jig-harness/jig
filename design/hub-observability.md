# Following a hosted request without exposing its contents

A dispatcher reports a failed renewal while another host succeeds. The
operator needs to find the right request, see whether the dependency was
reachable and know when a retry is safe. Copying a request or an error
message into a log can expose credentials or private work.

This [hosted hub study](hub-stack/README.md) proposes the following
boundaries for [the hub](control-plane.md) (retired plan item 49). The released
[observability port](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/observability.ts) already separates
the core from the process that writes the logs. Keep it across the
[installation split](hosted-hub.md#what-each-installation-includes).

## What crosses a boundary

Give each request, job, delivery or worker attempt one explicit immutable
context. Carry it into every child alongside the signal, deadline and
[clock source](../GLOSSARY.md#clock-source). Generate the trace and
[span](../GLOSSARY.md#trace-span) identifiers at the trusted boundary.
Keep stable logical message and work identifiers separate from the span
of each physical attempt. Never index a metric by any of these identifiers.

| Boundary | What the receiver can use |
| --- | --- |
| Incoming request | Validate the optional `traceparent` header as the [protocol](hub-protocol/README.md) requires. It is an unsigned hint. Link valid hints internally if policy permits. Never copy caller-selected text into diagnostic IDs or let it choose routing, sampling, authority or retry. |
| Reply | Set `meta.traceId` to the hub's nonzero lowercase hex identifier and `meta.spanId` to the serving span. Include `serverTimeMs`. Omit `requestId` unless the hub can supply a safe correlation token. On `/v1/*`, verify the signature, instance, nonce, operation, version, epoch and body binding before accepting metadata. Use the same trace ID for an error's optional `payload.traceId`. |
| Consumer | Show the verified trace ID to the operator. On viewer paths use the authenticated response under the viewer grant. Without usable metadata keep a local diagnostic ID. A trace never proves delivery, permission, deduplication or ownership. |
| Retry | Follow the [reply rule](hub-protocol/README.md) for a non-null signed `meta.retryMs`, including zero. Otherwise use the signed payload value if supplied. Reject disagreements and ignore unsigned delay headers on that channel. The [transport](hub-resilience.md) decides whether another send is safe. |

For a handled failure return [`Outcome`](../plugin/shared/outcome.ts) as
[ADR-0012](../docs/adr/ADR-0012-failures-as-values.md) requires.
Keep the [operation's closed failure codes and evidence](hub-reliability.md#what-a-caller-can-rely-on)
through supervision, including send uncertainty, reset time and who
interrupted. Convert a platform exception at its input or output adapter.
Exhaustively map internal codes to the operation's [coded failure catalog](hub-protocol/README.md#coded-failure-catalog)
at the listener. Construct a safe sentence there. Even
[`attempt`](../plugin/shared/outcome.ts) can append thrown text to a
reason, so never forward an arbitrary `reason` or `cause`.

An unexpected throw ends its own unit. Count one defect at its boundary,
return `internal-defect` with a trace ID where the protocol calls for it
and leave uncertain effects to reconciliation. Keep a bounded, sanitized
stack in a private local diagnostic stream only. Retain known frame names
and source-relative positions, dropping messages, absolute paths and
unrecognized frames. Never retry a defect.

## From a typed event to an operator

1. **Declare and check each signal.** Move the [event schema and metric
   registry](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/telemetry) and [emission checks](https://github.com/jig-harness/jig/blob/v0.442.5/scripts/check-hub-telemetry.ts)
   with their owners. Use per-event field types and runtime allowlists for
   names, codes, finite values, bounded identifiers and label domains.
   Forward validated fields only, including across worker boundaries.
   Reject and count a malformed event without echoing it. Keep
   [M11](../modules/M11-process-observability/README.md) coverage across
   real success, failure and cancellation paths.
2. **Project before logging.** Create fresh records for local logging,
   health and export. Never spread a request, configuration, library error
   or arbitrary field map into a logger. Omit bodies, headers, comments,
   prompts, diffs, arguments, URLs, paths, secret references and raw reasons.
   Apply [scrubbing](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/telemetry-safe.ts) again as a last
   check. The released [local log](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/observability.ts)
   permits scrubbed reasons. The hosted [redaction rule](hub-protocol/README.md)
   is stricter, as even a scrubbed reason can quote a private comment.
3. **Write locally.** Prefer [LogTape](../GLOSSARY.md#logtape) inside the
   process adapter. Use [explicit context](https://logtape.org/manual/contexts)
   and a dedicated [sink](https://logtape.org/manual/sinks) emitting one
   JSON record per line on standard error. Keep standard output exclusive
   to command results and worker messages. Route the logger's own warnings
   to a constant diagnostic and separate counter. Suppress default console
   output. No framework access logs, database query dumps or raw exception
   reporters may bypass the projection. Keep the existing JSON writer as
   fallback if the installed package or load checks fail.
4. **Count and export independently.** Preserve local metric windows and
   [health](../GLOSSARY.md#hub-health) without any collector. Adapt the
   same safe signals to [OpenTelemetry Protocol (OTLP)](../GLOSSARY.md#opentelemetry-and-otlp)
   through the existing [governed sender](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/sinks.ts).
   Keep one sender per process. A logging extension with its own network
   client, retry loop or unbounded queue would bypass
   [ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
   The [current encoder](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/otlp.ts) sends events, defects
   and spans as logs and samples as gauges. Carry trace fields as log
   attributes initially. Native trace export would need a separate
   [OTLP](https://opentelemetry.io/docs/specs/otlp/) mapping, parent links,
   sampling policy, cost accounting and collector test.

Keep the [released caps](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/sinks.ts) as the initial
ceiling of 5,000 buffered records, 1,000 per batch and 10 seconds per send.
Also cap encoded bytes, each destination's queue and shutdown drain.
Admit each attempt against its own destination budget, record requests,
bytes, time and result and respect [holds](hub-resilience.md). Drop oldest
on overflow and count lost records locally without logging recursively.
Decode partial rejection counts in both number and decimal-string form.
Count dropped items without resending the accepted portion. Unlike the
[current parser](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/sinks.ts), treat invalid answers
as uncertain and avoid crediting them as successes. Reserve
capacity for renewals and acknowledgements. A stopped collector must
degrade its configured health signal without blocking dispatch. A required
audit record still needs a durable commit independent of these lossy logs.

## Configuration and secrets

The released [collector settings](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/settings-observability.ts)
accept header values directly. For hosted processes use a closed,
versioned settings document per installation, read from an explicit
operator-owned location outside the workspace. Decode unknown input with
the [application's validators](hub-application.md) at startup before serving.
Reject unknown keys, duplicate fields, ambiguous overrides and unsafe
destinations. Limit command flags to selecting that location and documented
nonsecret options. Expose sanitized effective settings and revision for
diagnosis. Apply a complete validated revision atomically.

A [secret reference](../GLOSSARY.md#secret-reference) names one permitted
credential in a local resolver, for example `collector.authorizationRef`
selects the collector credential. Resolve only in the sending adapter,
scoped to the configured endpoint and purpose. Allow an owner-only file
under a protected directory or a secret service behind the same port.
Reject path traversal, links, wrong ownership and broad permissions.
Keep signing, source and export credentials separate. Pass no resolved
values to child environments, browser bundles, arguments or records.
Rotate by replacing the binding atomically and invalidating cached values.
Fail closed for unavailable required credentials. Disable a failed optional
export, report degraded health and never fall back to unauthenticated
delivery. An omitted collector remains off.

## Repeat the experiment

From the repository root with dependencies installed, run the
[isolated trial](hub-stack/observability/check.sh).

```sh
bash design/hub-stack/observability/check.sh
```

On Linux with Bun 1.4.4, the [trial](hub-stack/observability/templates/main.ts)
built LogTape 2.4.2 and Jig's existing failure values outside the checkout.
It pins direct dependencies, disables install scripts and resolves transitive
type dependencies at run time. The [checks](hub-stack/observability/check.ts)
observed correct IDs when the second unit finished first, exact JSON lines,
one constant diagnostic for a throwing sink and only the expected result
on standard output. Introducing a raw failure reason caused the exact output check
to fail on the planted private value. The plugin hub's tests in `main`'s
release exercise its log encoder, redaction, metric coverage and an
unreachable collector degrading health.

For the additional package comparison, append `--package-check` only when the
[study revision](https://github.com/jig-harness/jig/commit/e8b9fdecb762eaff8fbad3193c1157512c7eac4c)
is available in the local Git object database. Fetch that revision first when
a shallow clone or a squash merge has removed it from local history. The check
extracts that revision's verifier to the temporary directory. The explicit
context bundle passed static checks and isolated execution. Adding
`node:async_hooks` for ambient context failed the import check.

Before adoption, repeat against the assembled packages. Verify actual
signature and grant failures, forged IDs, hostile fields through every
framework logger, secret rotation and denied file access. Fill queues,
stall standard error, disconnect a collector, return partial success and
kill the process during drain. Check bounded memory and cost, counted drops,
reserved renewal capacity and no leakage in any output. The trial uses
fixed trusted IDs and synthetic failures. It does not exercise those paths.

## Review

On 2026-12-17 an independent reviewer examined the observability study at
`87ef05f4107e895a71a8617a499ce089d116c5f1`.
