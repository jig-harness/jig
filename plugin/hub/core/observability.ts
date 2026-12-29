/**
 * The observability port: typed events, metrics and spans
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 *
 * The core emits; the adapter exports (structured logs and the metrics
 * `health` serves, the platform's own logs, OTLP when a collector is set).
 * What telemetry carries is codes, ids, counts, durations, target names
 * and versions, so a field is a string, a number or a boolean: never a
 * request's or a delivery's body, a header, a token or comment text, and a
 * failure travels as its code, never its `reason` or `cause`. A defect is
 * the one exception: its stack goes to the adapter's own error log.
 */
import type { Defect, Outcome } from "../../shared/outcome.ts";
import type { UnitContext } from "./unit.ts";

/** A telemetry field's value: a code, an id, a count, a duration. */
export type Field = string | number | boolean;

/**
 * The closed set of the hub's event names. The type checker refuses any
 * other name wherever an event is built, the process adapter refuses one
 * at run time that a type assertion got past (`isHubEventName`), and the
 * telemetry gate (scripts/check-hub-telemetry.ts) holds the set equal to
 * what telemetry/event-schema.yaml declares.
 */
export const HUB_EVENT_NAMES = [
  "hub.webhook.admitted",
  "hub.webhook.admitted-reread",
  "hub.webhook.duplicate-id",
  "hub.webhook.replayed-body",
  "hub.webhook.departure",
  "hub.webhook.ping",
  "hub.webhook.filtered",
  "hub.webhook.owner-not-served",
  "hub.webhook.refused",
  "hub.webhook.rate-limited",
  "hub.webhook.unavailable",
  "hub.webhook.secrets-unavailable",
  "hub.webhook.apply-not-scheduled",
  "hub.webhook.redrive-not-configured",
  "hub.webhook.redrive-expired",
  "hub.webhook.redelivery-refused",
  "hub.webhook.redelivered",
  "hub.webhook.redrive-page-unreadable",
  "hub.webhook.redrive-given-up",
  "hub.world.marked-read-failed",
  "hub.world.read-through-late",
  "hub.world.target-unreadable",
  "hub.world.read-lease-release-deferred",
  "hub.world.pull-read-held",
  "hub.world.sweep-contended",
  "hub.changes.release-failed",
  "hub.trim.partition-skipped",
  "hub.job.failed",
  "hub.schedule.unsaved",
  "hub.report.line-skipped",
  "hub.report.line-refused",
  "hub.hello.budgets-unread",
  "hub.claims.quarantine-started",
  "hub.owner.control",
  "hub.health.sources-unreadable",
  "hub.health.unwritable",
  "hub.sink.failed",
  "hub.sink.test",
  "hub.dropped",
  "hub.defect",
] as const;

export type HubEventName = (typeof HUB_EVENT_NAMES)[number];

const DECLARED_EVENTS: ReadonlySet<string> = new Set(HUB_EVENT_NAMES);

/**
 * Whether `name` is one of the hub's declared event names. An emission
 * site that asserts its name (`as HubEventName`, `any`) gets past the type
 * checker; the adapter checks each event's name here before it writes or
 * exports the event.
 */
export function isHubEventName(name: string): name is HubEventName {
  return DECLARED_EVENTS.has(name);
}

/** One typed event: a name the hub's event registry declares, and its fields. */
export interface HubEvent {
  readonly name: HubEventName;
  readonly at: number;
  /** The failure's code, when the event reports one. */
  readonly code?: string;
  readonly fields: Readonly<Record<string, Field>>;
}

/** One sample of a metric the hub's metric registry declares. */
export interface MetricSample {
  readonly name: string;
  readonly value: number;
  readonly at: number;
  readonly labels: Readonly<Record<string, string>>;
}

/** One finished span: what ran, from when to when, and how it ended. */
export interface Span {
  readonly name: string;
  readonly startedAt: number;
  readonly endedAt: number;
  /** The failure's code; absent when it succeeded. */
  readonly code?: string;
  readonly fields: Readonly<Record<string, Field>>;
}

/**
 * Emitting never waits: an adapter buffers or drops, and says it dropped
 * through its own metrics. A failed outcome is the export refused, which
 * the core does not retry.
 */
export interface ObservabilityPort {
  event(context: UnitContext, event: HubEvent): Outcome<void>;
  metric(context: UnitContext, sample: MetricSample): Outcome<void>;
  span(context: UnitContext, span: Span): Outcome<void>;
  /** A defect a unit's boundary caught, for the adapter's error log with its stack. */
  defect(context: UnitContext, defect: Defect): Outcome<void>;
}
