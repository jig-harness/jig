/**
 * The optional sinks, each wired or refused
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)):
 * an OTLP collector and an external heartbeat monitor, off unless the
 * settings name one. A sink that is set is a claim that the hub's signals
 * arrive there, so it is checked:
 *
 * - **When the hub starts and after each sweep**, the collector gets an
 *   export (a test record when nothing is buffered) and the monitor a
 *   heartbeat. The monitor alarms when the heartbeats stop, so a hub that
 *   stopped is noticed by something other than itself.
 * - **Between them**, the collector gets what was buffered every
 *   `FLUSH_MS`, at most `BATCH` records an export; a buffer past `BUFFER`
 *   drops its oldest records and counts them (`hub_telemetry_dropped`).
 * - **Each result** is kept (`states`), counted (`hub_sink_exports`) and
 *   handed to `onResult`; `health` is degraded while a set sink's last
 *   attempt failed, and `jig doctor hub` fails until one has succeeded.
 *
 * Every request goes through the governed transport
 * (`shared/outbound/http.ts`): a deadline, a closed failure class, the
 * destination's hold after a refusal, and a row in the hub's outbound cost
 * ledger, under a hash of the address and never the address itself.
 */
import type { HubPorts } from "../core/ports.ts";
import type { SinkName, SinkState } from "../core/health.ts";
import { METRIC } from "../core/signals.ts";
import type { UnitContext } from "../core/unit.ts";
import { withLedgerPath } from "../../shared/outbound/ledger.ts";
import { type HttpOutcome, sendHttp } from "../../shared/outbound/http.ts";
import {
  reportThrown,
  type TelemetryRecord,
  type TelemetryTap,
} from "./observability.ts";
import { otlpLogs, otlpMetrics } from "./otlp.ts";
import type { ObservabilitySettings } from "./settings-observability.ts";

/** How often the collector gets what was buffered. */
const FLUSH_MS = 30_000;
/** The most records the collector's buffer holds. */
const BUFFER = 5_000;
/** The most records one export carries. */
const BATCH = 1_000;
/** How long one export or heartbeat may take. */
const SEND_MS = 10_000;

const SINKS_UNIT: UnitContext = {
  unit: "hub:sinks",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

export interface SinkSetup {
  readonly settings: ObservabilitySettings;
  /** The hub's outbound cost ledger and budget file. */
  readonly ledger: string;
  readonly version: string;
  readonly ports: Pick<HubPorts, "observability" | "clock">;
  readonly fetchImpl?: typeof fetch;
  /** Hears each attempt's result, after it is kept. */
  readonly onResult?: () => void;
}

export interface HubSinks {
  /** Buffers each record for the collector, when one is set. */
  readonly tap: TelemetryTap;
  /** The start or a sweep's end: a test export and a heartbeat. */
  check(cause: "start" | "sweep"): Promise<void>;
  /** Sends what the collector's buffer holds. */
  flush(): Promise<void>;
  states(): SinkState[];
  /** Flushes every `FLUSH_MS` until `stop`. */
  start(): void;
  stop(): void;
}

interface Kept {
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastCode: string | null;
}

export function hubSinks(setup: SinkSetup): HubSinks {
  const { settings, ports } = setup;
  const collector = settings.collector;
  const monitor = settings.monitor;
  const kept: Record<SinkName, Kept> = {
    collector: { lastAttemptAt: null, lastSuccessAt: null, lastCode: null },
    monitor: { lastAttemptAt: null, lastSuccessAt: null, lastCode: null },
  };
  const buffer: TelemetryRecord[] = [];
  let dropped = 0;
  let flushing: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const send = (
    sink: SinkName,
    operation: string,
    url: string,
    init: {
      method: "POST" | "GET";
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<HttpOutcome> =>
    withLedgerPath(setup.ledger, () =>
      sendHttp({
        system: sink === "collector" ? "otlp" : "heartbeat",
        operation,
        url,
        destination:
          sink === "collector" ? "the OTLP collector" : "the heartbeat monitor",
        timeoutMs: SEND_MS,
        ...init,
        ...(setup.fetchImpl === undefined
          ? {}
          : { fetchImpl: setup.fetchImpl }),
      }),
    );

  const settle = (sink: SinkName, results: readonly HttpOutcome[]) => {
    const at = ports.clock.now();
    const found = results.find((result) => !result.ok);
    const failure = found === undefined || found.ok ? null : found.failure;
    const code = failure?.code ?? null;
    kept[sink] = {
      lastAttemptAt: at,
      lastSuccessAt: code === null ? at : kept[sink].lastSuccessAt,
      lastCode: code,
    };
    ports.observability.metric(SINKS_UNIT, {
      name: METRIC.sinkExports,
      value: 1,
      at,
      labels: { sink, result: code ?? "ok" },
    });
    if (failure !== null)
      ports.observability.event(SINKS_UNIT, {
        name: "hub.sink.failed",
        at,
        code: failure.code,
        // The reason stays in the local log, scrubbed; an export drops it.
        fields: { sink, reason: failure.reason },
      });
    setup.onResult?.();
  };

  const exportBatch = async (records: readonly TelemetryRecord[]) => {
    if (collector === null) return;
    const headers = {
      "content-type": "application/json",
      ...collector.headers,
    };
    const logs = records.some((record) => record.kind !== "metric");
    const metrics = records.some((record) => record.kind === "metric");
    const results: HttpOutcome[] = [];
    if (logs)
      results.push(
        await send(
          "collector",
          "export logs",
          `${collector.endpoint}/v1/logs`,
          {
            method: "POST",
            headers,
            body: JSON.stringify(otlpLogs(records, setup.version)),
          },
        ),
      );
    if (metrics)
      results.push(
        await send(
          "collector",
          "export metrics",
          `${collector.endpoint}/v1/metrics`,
          {
            method: "POST",
            headers,
            body: JSON.stringify(otlpMetrics(records, setup.version)),
          },
        ),
      );
    settle("collector", results);
  };

  const drain = async (test: boolean) => {
    if (collector === null) return;
    if (dropped > 0) {
      ports.observability.metric(SINKS_UNIT, {
        name: METRIC.telemetryDropped,
        value: dropped,
        at: ports.clock.now(),
        labels: { sink: "collector" },
      });
      dropped = 0;
    }
    const batch = buffer.splice(0, BATCH);
    if (batch.length === 0 && !test) return;
    await exportBatch(
      batch.length > 0
        ? batch
        : [
            {
              kind: "event",
              unit: SINKS_UNIT.unit,
              name: "hub.sink.test",
              at: ports.clock.now(),
              fields: { sink: "collector" },
            },
          ],
    );
  };

  /**
   * One drain at a time; a second asks after the first. The chain the next
   * drain waits on never rejects: a drain that failed is its caller's to
   * report, and the next one still runs.
   */
  const flushOnce = (test: boolean): Promise<void> => {
    const previous = flushing ?? Promise.resolve();
    const next = previous.then(() => drain(test));
    const settled: Promise<void> = next.then(clear, clear);
    function clear() {
      if (flushing === settled) flushing = null;
    }
    flushing = settled;
    return next;
  };
  const rejected = (thrown: unknown) =>
    reportThrown(ports.observability, "hub:sinks", "sinks", thrown, () =>
      ports.clock.now(),
    );

  const heartbeat = async () => {
    if (monitor === null) return;
    settle("monitor", [
      await send("monitor", "heartbeat", monitor.url, { method: "GET" }),
    ]);
  };

  return {
    tap: (record) => {
      if (collector === null) return;
      buffer.push(record);
      if (buffer.length > BUFFER) {
        const over = buffer.length - BUFFER;
        buffer.splice(0, over);
        dropped += over;
      }
    },
    check: async () => {
      await Promise.all([flushOnce(true), heartbeat()]);
    },
    flush: () => flushOnce(false),
    states: () =>
      (["collector", "monitor"] as const).map((sink) => ({
        sink,
        set: sink === "collector" ? collector !== null : monitor !== null,
        ...kept[sink],
      })),
    start: () => {
      if (collector === null || timer !== null) return;
      timer = setInterval(() => {
        flushOnce(false).catch(rejected);
      }, FLUSH_MS);
      timer.unref?.();
    },
    stop: () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}
