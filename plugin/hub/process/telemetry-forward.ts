/**
 * The worker thread's telemetry, carried to the serve process: the worker's
 * observability port posts each call as a message, and the serve process
 * hands it to its own port, so one adapter writes every line, keeps every
 * metric `health` reads and buffers everything a collector receives.
 */
import { Defect, ok } from "../../shared/outcome.ts";
import type {
  HubEvent,
  MetricSample,
  ObservabilityPort,
  Span,
} from "../core/observability.ts";
import type { UnitContext } from "../core/unit.ts";

/** One observability call, as a message between threads. */
export type TelemetryMessage =
  | {
      readonly kind: "telemetry";
      readonly call: "event";
      readonly unit: string;
      readonly payload: HubEvent;
    }
  | {
      readonly kind: "telemetry";
      readonly call: "metric";
      readonly unit: string;
      readonly payload: MetricSample;
    }
  | {
      readonly kind: "telemetry";
      readonly call: "span";
      readonly unit: string;
      readonly payload: Span;
    }
  | {
      readonly kind: "telemetry";
      readonly call: "defect";
      readonly unit: string;
      readonly payload: {
        readonly message: string;
        readonly stack: string | null;
      };
    };

/** The worker's port: every call posted to the serve process. */
export function forwardingObservability(
  post: (message: TelemetryMessage) => void,
): ObservabilityPort {
  return {
    event: (context, payload) => {
      post({ kind: "telemetry", call: "event", unit: context.unit, payload });
      return ok(undefined);
    },
    metric: (context, payload) => {
      post({ kind: "telemetry", call: "metric", unit: context.unit, payload });
      return ok(undefined);
    },
    span: (context, payload) => {
      post({ kind: "telemetry", call: "span", unit: context.unit, payload });
      return ok(undefined);
    },
    defect: (context, defect) => {
      post({
        kind: "telemetry",
        call: "defect",
        unit: context.unit,
        payload: { message: defect.message, stack: defect.stack ?? null },
      });
      return ok(undefined);
    },
  };
}

/** Hands one forwarded call to the serve process's port. */
export function receiveTelemetry(
  port: ObservabilityPort,
): (message: TelemetryMessage) => void {
  return (message) => {
    const context: UnitContext = {
      unit: message.unit,
      signal: new AbortController().signal,
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    switch (message.call) {
      case "event":
        port.event(context, message.payload);
        return;
      case "metric":
        port.metric(context, message.payload);
        return;
      case "span":
        port.span(context, message.payload);
        return;
      case "defect": {
        const defect = new Defect(message.payload.message);
        if (message.payload.stack !== null)
          defect.stack = message.payload.stack;
        port.defect(context, defect);
      }
    }
  };
}
