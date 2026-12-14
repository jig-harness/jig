/**
 * The process adapter's observability port: one JSON line per event,
 * metric, span or defect on standard error, where the resident job's
 * scheduler keeps it (the systemd journal, launchd's log file), and the
 * taps that keep the metrics `health` serves and buffer what an OTLP
 * collector receives when one is set
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 *
 * Every line goes through the telemetry check (`core/telemetry-safe.ts`)
 * before it leaves: the local log keeps a failure's reason, scrubbed and
 * cut short, and a defect's message and stack, scrubbed; a tap receives the
 * export form, which carries neither.
 */
import type { DropReporter } from "../../shared/dropped.ts";
import { Defect, failed, ok } from "../../shared/outcome.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  type Field,
  type HubEvent,
  type HubEventName,
  isHubEventName,
  type MetricSample,
  type ObservabilityPort,
  type Span,
} from "../core/observability.ts";
import {
  safeFields,
  safeLabels,
  safeName,
  scrubText,
} from "../core/telemetry-safe.ts";
import { METRIC } from "../core/signals.ts";
import type { UnitContext } from "../core/unit.ts";

/** Where a line goes; standard error unless a test collects them. */
export type LineWriter = (line: string) => void;

const toStderr: LineWriter = (line) => {
  process.stderr.write(`${line}\n`);
};

/** The longest defect message or stack the local log keeps. */
const DEFECT_TEXT = 4_000;

/** One record in the form it leaves the process for a collector. */
export type TelemetryRecord = (
  | { readonly kind: "event"; readonly name: HubEventName }
  | { readonly kind: "metric" | "span" | "defect"; readonly name: string }
) & {
  readonly unit: string;
  readonly at: number;
  readonly code?: string;
  /** An event's or a span's fields; a defect's boundary. */
  readonly fields?: Readonly<Record<string, Field>>;
  /** A metric's value and labels. */
  readonly value?: number;
  readonly labels?: Readonly<Record<string, string>>;
  /** A span's start; `at` is its end. */
  readonly startedAt?: number;
};

/** What hears each record after the local log: the metric windows, a collector's buffer. */
export type TelemetryTap = (record: TelemetryRecord) => void;

/** The code an event under a name the registry does not declare is refused with. */
export const UNDECLARED_EVENT = "undeclared-event";

/**
 * Why an event is refused: its name, which the type says is declared, is
 * not. A cast got it past the type checker, so it is read as a string.
 */
function undeclaredReason(name: string): string {
  return `an event under the undeclared name ${safeName(name)}`;
}

/** An event whose name is declared; the declared names are codes, so none needs scrubbing. */
function eventRecord(unit: string, event: HubEvent): TelemetryRecord {
  return {
    kind: "event",
    unit: safeName(unit),
    name: event.name,
    at: event.at,
    ...(event.code === undefined ? {} : { code: safeName(event.code) }),
    fields: safeFields(event.fields, "export"),
  };
}

function metricRecord(unit: string, sample: MetricSample): TelemetryRecord {
  return {
    kind: "metric",
    unit: safeName(unit),
    name: safeName(sample.name),
    at: sample.at,
    value: Number.isFinite(sample.value) ? sample.value : 0,
    labels: safeLabels(sample.labels),
  };
}

function spanRecord(unit: string, span: Span): TelemetryRecord {
  return {
    kind: "span",
    unit: safeName(unit),
    name: safeName(span.name),
    at: span.endedAt,
    startedAt: span.startedAt,
    ...(span.code === undefined ? {} : { code: safeName(span.code) }),
    fields: safeFields(span.fields, "export"),
  };
}

/** A defect leaves as its class and code only, and the boundary that caught it. */
function defectRecord(unit: string, at: number): TelemetryRecord {
  const boundary = unit.split(":", 1)[0] ?? unit;
  return {
    kind: "defect",
    unit: safeName(unit),
    name: "hub.defect",
    at,
    code: "defect",
    fields: { boundary: safeName(boundary) },
  };
}

/**
 * Reports what a piece of the adapter threw, outside any unit: a defect
 * through `port`, with its stack, counted under `hub_defects` by its
 * `boundary`. A port that throws in turn has nowhere further to report.
 * A thrown value that cannot be converted to text (a null-prototype
 * object, a throwing `toString`) is named by a constant, as the core's
 * `runUnit` names it: this must not throw reporting a throw.
 */
export function reportThrown(
  port: ObservabilityPort,
  unit: string,
  boundary: string,
  thrown: unknown,
  now: () => number = currentMs,
): void {
  const context: UnitContext = {
    unit,
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const message = (() => {
    try {
      return thrown instanceof Error ? thrown.message : String(thrown);
    } catch {
      return "a value that cannot be converted to text";
    }
  })();
  const defect =
    thrown instanceof Defect
      ? thrown
      : new Defect(`${unit} threw: ${message}`, { cause: thrown });
  try {
    port.defect(context, defect);
    port.metric(context, {
      name: METRIC.defects,
      value: 1,
      at: now(),
      labels: { boundary },
    });
  } catch {
    // The port is the last place a defect can go.
  }
}

/**
 * Calls `port` and then each tap with the record's export form. A tap that
 * throws is the tap's defect: reported through `port` alone, so no tap
 * hears it, counted under `hub_defects` as the boundary `tap`, and the
 * other taps still run. An event whose name the registry does not declare
 * (an emission site asserted it past the type checker) reaches neither
 * `port` nor a tap: it is refused, and reported through the tapped port
 * as a defect of the boundary `event`, so `health` counts it.
 */
export function tappedObservability(
  port: ObservabilityPort,
  taps: readonly TelemetryTap[],
  now: () => number = currentMs,
): ObservabilityPort {
  const tell = (record: TelemetryRecord) => {
    for (const tap of taps)
      try {
        tap(record);
      } catch (thrown) {
        reportThrown(port, "hub:tap", "tap", thrown, now);
      }
  };
  const tapped: ObservabilityPort = {
    event: (context, event) => {
      if (!isHubEventName(event.name)) {
        const reason = undeclaredReason(event.name);
        reportThrown(tapped, context.unit, "event", new Defect(reason), now);
        return failed(UNDECLARED_EVENT, reason);
      }
      const written = port.event(context, event);
      tell(eventRecord(context.unit, event));
      return written;
    },
    metric: (context, sample) => {
      const written = port.metric(context, sample);
      tell(metricRecord(context.unit, sample));
      return written;
    },
    span: (context, span) => {
      const written = port.span(context, span);
      tell(spanRecord(context.unit, span));
      return written;
    },
    defect: (context, defect) => {
      const written = port.defect(context, defect);
      tell(defectRecord(context.unit, now()));
      return written;
    },
  };
  return tapped;
}

export function processObservability(
  write: LineWriter = toStderr,
  now: () => number = currentMs,
): ObservabilityPort {
  const line = (context: UnitContext, kind: string, body: object) => {
    write(
      JSON.stringify({
        ...body,
        at: isoFromMs(now()),
        kind,
        unit: safeName(context.unit),
      }),
    );
    return ok(undefined);
  };
  return {
    event: (context, event) => {
      if (!isHubEventName(event.name)) {
        const reason = undeclaredReason(event.name);
        line(context, "defect", { message: reason, stack: null });
        return failed(UNDECLARED_EVENT, reason);
      }
      return line(context, "event", {
        name: event.name,
        ...(event.code === undefined ? {} : { code: safeName(event.code) }),
        fields: safeFields(event.fields, "local"),
      });
    },
    metric: (context, sample) => {
      const { unit: _unit, ...record } = metricRecord(context.unit, sample);
      return line(context, "metric", { ...record });
    },
    span: (context, span) =>
      line(context, "span", {
        name: safeName(span.name),
        startedAt: span.startedAt,
        endedAt: span.endedAt,
        ...(span.code === undefined ? {} : { code: safeName(span.code) }),
        fields: safeFields(span.fields, "local"),
      }),
    defect: (context, defect: Defect) =>
      line(context, "defect", {
        message: scrubText(defect.message, DEFECT_TEXT),
        stack:
          defect.stack === undefined
            ? null
            : scrubText(defect.stack, DEFECT_TEXT),
      }),
  };
}

/** The unit a dropped error is reported under: it belongs to no unit's run. */
const DROPPED_UNIT: UnitContext = {
  unit: "hub:dropped",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

/** The kind of a dropped error, never its message: telemetry carries no text a failure holds. */
function errorKind(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** The error's own code, when it carries one as a string. */
function errorCode(err: unknown): string | undefined {
  const code =
    typeof err === "object" && err !== null
      ? (err as { code?: unknown }).code
      : undefined;
  return typeof code === "string" ? code : undefined;
}

/**
 * The reporter `dropped()` hands each error the hub drops on purpose to:
 * one `hub.dropped` event through `port`, with the reason the caller gave,
 * the error's kind and its code when it has one.
 */
export function dropReporter(
  port: ObservabilityPort,
  now: () => number = currentMs,
): DropReporter {
  return (err, reason) => {
    const code = errorCode(err);
    port.event(DROPPED_UNIT, {
      name: "hub.dropped",
      at: now(),
      ...(code === undefined ? {} : { code }),
      fields: { reason, error: errorKind(err) },
    });
  };
}
