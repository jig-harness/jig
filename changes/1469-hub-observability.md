---
release: minor
---

### Added

- The hub says how it is doing. `health` answers each scheduled job's class (green, degraded, red, stale or running), each webhook source's and enrolled host's feed age, each budget, each threshold the design sets (apply lag, webhook acknowledgement, host-protocol and change-feed latency, change-to-host latency, the read-through share, drift, a budget's remaining share, spend against one host's baseline, a late sweep or re-validation) and its optional sinks' last results, with an overall class. Hosts read it with `POST /v1/health`, the feed listener serves `GET /health`, and the hub keeps it in `health.json` beside its database. See [Observing it](../plugin/hub/README.md#observing-it).
- The hub's events, metrics and job cadences are declared in `plugin/hub/telemetry/`, after [M11](../modules/M11-process-observability/README.md)'s event schema, metric registry and cadence registry, and the hub emits the signals the design names: webhook intake per source, the sweep and re-validation, reads per host, the change feed, change-to-host latency, quota per credential, repository and operation, host report ages, host-protocol latency and coded failures, and defects per boundary. A job's runs in the worker thread now reach the serve process's log and metrics.
- Optional `observability` settings: an OTLP collector (`collector.endpoint` and `headers`) that receives the hub's logs and metrics, an external heartbeat monitor (`monitor.url`) pinged when the hub starts and after each sweep, and `spend_baseline`, one host's GitHub requests a day per repository. Each is off by default, sent through the governed transport, and checked when set: `health` is degraded while its last attempt failed.
- `jig doctor hub` checks what the running hub observed: its health, each sink that is set (failing until one export or heartbeat has succeeded), the sweep's progress, the change feed's subscriptions, and whether admitted deliveries are being applied.

### Changed

- Every hub log line goes through one check before it is written or exported: a field that holds a body, a header, a token or comment text is dropped, a secret is redacted and prose becomes `[text]`. A failure's reason stays in the local log, scrubbed; an export carries only its code. The world view's drift metric is now named `hub_world_drift`.
