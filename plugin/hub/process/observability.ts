/**
 * The process adapter's observability port: one JSON line per event,
 * metric, span or defect on standard error, where the resident job's
 * scheduler keeps it (the systemd journal, launchd's log file). An
 * exporter to a collector is a later step.
 */
import type { DropReporter } from "../../shared/dropped.ts";
import type { Defect } from "../../shared/outcome.ts";
import { ok } from "../../shared/outcome.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import type { ObservabilityPort } from "../core/observability.ts";
import type { UnitContext } from "../core/unit.ts";

/** Where a line goes; standard error unless a test collects them. */
export type LineWriter = (line: string) => void;

const toStderr: LineWriter = (line) => {
  process.stderr.write(`${line}\n`);
};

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
        unit: context.unit,
      }),
    );
    return ok(undefined);
  };
  return {
    event: (context, event) => line(context, "event", event),
    metric: (context, sample) => line(context, "metric", sample),
    span: (context, span) => line(context, "span", span),
    defect: (context, defect: Defect) =>
      line(context, "defect", {
        message: defect.message,
        stack: defect.stack ?? null,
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
