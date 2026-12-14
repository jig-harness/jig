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
 *   An export that failed has not delivered its batch: a failure a later
 *   attempt can clear (the transport's retryable classes) puts the batch
 *   back for the next flush, and one it cannot is counted as dropped. A
 *   200 whose body reports rejected records or points (OTLP's partial
 *   success) is a failed export too, and its rejected records are counted
 *   as dropped, never re-sent: the accepted portion of that answer
 *   already reached the collector.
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
import {
  outboundFailure,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { swallow } from "../../shared/errors.ts";
import { ok } from "../../shared/outcome.ts";
import {
  answerFailure,
  type HttpOutcome,
  type HttpRequest,
  type HttpResult,
  readHttp,
  sendHttp,
} from "../../shared/outbound/http.ts";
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

/** Failure classes a later attempt can clear: a batch that met one goes back for the next flush. */
const RETRYABLE: ReadonlySet<string> = new Set([
  "rate-limited",
  "local-contention",
  "unreachable",
  "server-fault",
]);

/** What `settle` reads of one attempt: whether it succeeded, and its failure. */
type AttemptOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: OutboundFailure };

/** What one collector export learned: its failure, if any, and how many of its records and points the collector rejected. */
interface ExportResult {
  readonly failure: HttpOutcome | null;
  readonly rejected: number;
}

/**
 * Reads an OTLP answer's body, which `sendHttp` never sees: a 200 can
 * carry a partial success reporting rejected log records or metric
 * points ([OTLP](https://opentelemetry.io/docs/specs/otlp/#partial-success)),
 * which must not advance the sink's last success. `0` for a body that
 * names no partial success or does not parse.
 */
async function rejectedBy(response: Response): Promise<number> {
  const held = await attemptParse(response);
  const partial = held?.partialSuccess;
  if (partial === undefined) return 0;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : 0;
  return count(partial.rejectedLogRecords) + count(partial.rejectedDataPoints);
}

async function attemptParse(response: Response): Promise<{
  partialSuccess?: {
    rejectedLogRecords?: unknown;
    rejectedDataPoints?: unknown;
  };
} | null> {
  try {
    return (await response.json()) as {
      partialSuccess?: {
        rejectedLogRecords?: unknown;
        rejectedDataPoints?: unknown;
      };
    };
  } catch (error) {
    // A body that is not JSON names no partial success; a plain 2xx answer
    // from a collector that reports none is `{}`.
    swallow(error, "read the OTLP answer's body");
    return null;
  }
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

  /**
   * Sends one OTLP export and reads its answer's body, so a partial
   * success — a 200 whose body reports rejected log records or metric
   * points — is a failure of the export, not a success of it.
   */
  const exportOne = async (
    endpoint: string,
    operation: string,
    path: "/v1/logs" | "/v1/metrics",
    headers: Record<string, string>,
    body: string,
  ): Promise<HttpResult<{ rejected: number }>> => {
    const url = `${endpoint}${path}`;
    const request: HttpRequest = {
      system: "otlp",
      operation,
      url,
      destination: "the OTLP collector",
      timeoutMs: SEND_MS,
      method: "POST",
      headers,
      body,
      ...(setup.fetchImpl === undefined ? {} : { fetchImpl: setup.fetchImpl }),
    };
    return withLedgerPath(setup.ledger, () =>
      readHttp(request, url, async (response, tookMs) => {
        const failure = answerFailure(request, response, tookMs);
        if (failure !== null) {
          response.body?.cancel().catch(() => undefined);
          return { ok: false, failure };
        }
        return ok({ rejected: await rejectedBy(response) });
      }),
    );
  };

  const settle = (
    sink: SinkName,
    results: readonly AttemptOutcome[],
    rejected = 0,
  ): HttpOutcome | null => {
    const at = ports.clock.now();
    const found = results.find((result) => !result.ok);
    const failure =
      found === undefined || found.ok
        ? rejected > 0
          ? outboundFailure(
              "invalid",
              `the OTLP collector rejected ${rejected} of the export's records and points`,
            )
          : null
        : found.failure;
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
    return failure === null ? null : { ok: false, failure };
  };

  const exportBatch = async (
    records: readonly TelemetryRecord[],
  ): Promise<ExportResult> => {
    if (collector === null) return { failure: null, rejected: 0 };
    const { endpoint } = collector;
    const headers = {
      "content-type": "application/json",
      ...collector.headers,
    };
    const logs = records.some((record) => record.kind !== "metric");
    const metrics = records.some((record) => record.kind === "metric");
    const results: AttemptOutcome[] = [];
    let rejected = 0;
    const keep = (sent: HttpResult<{ rejected: number }>) => {
      rejected += sent.ok ? sent.value.rejected : 0;
      results.push(sent.ok ? { ok: true } : sent);
    };
    if (logs)
      keep(
        await exportOne(
          endpoint,
          "export logs",
          "/v1/logs",
          headers,
          JSON.stringify(otlpLogs(records, setup.version)),
        ),
      );
    if (metrics)
      keep(
        await exportOne(
          endpoint,
          "export metrics",
          "/v1/metrics",
          headers,
          JSON.stringify(otlpMetrics(records, setup.version)),
        ),
      );
    // A partial rejection is a failure of the export even over a 2xx, and
    // its rejected records are dropped, never re-sent: the accepted
    // portion of that answer already reached the collector.
    return { failure: settle("collector", results, rejected), rejected };
  };

  /**
   * An export that failed has not delivered its batch: what a later
   * attempt can clear goes back for the next flush, the buffer still
   * bounding it, and what it cannot is counted as dropped, never lost
   * silently. Records the collector rejected are counted as dropped, not
   * re-sent: the accepted portion of that answer already reached it.
   */
  const undelivered = (
    batch: readonly TelemetryRecord[],
    sent: ExportResult,
  ) => {
    if (batch.length === 0 || sent.failure === null) return;
    const code = sent.failure.ok ? null : sent.failure.failure.code;
    if (code !== null && RETRYABLE.has(code)) {
      buffer.unshift(...batch);
      if (buffer.length > BUFFER) {
        const over = buffer.length - BUFFER;
        buffer.splice(0, over);
        dropped += over;
      }
      return;
    }
    dropped += sent.rejected > 0 ? sent.rejected : batch.length;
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
    const sent = await exportBatch(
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
    undelivered(batch, sent);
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
