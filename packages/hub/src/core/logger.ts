// Scope: the bounded, redacting logger (design/hub-observability.md, "From a typed event to
// an operator"; released caps: 5,000 buffered records, 1,000 per batch, 10 seconds per
// send). `log` projects the input, queues the record and returns: it never waits, never
// throws and never logs about itself. A drain loop writes batches to a writer port
// under a per-write timeout. A throwing, rejecting or hanging writer costs only its
// batch, counted locally; memory and queue work stay bounded by drop-oldest on overflow.
import { type HubClock, MAX_SLEEP_MS } from "./clock.ts";
import {
  type LogEntry,
  type LogEventRegistry,
  type LogInput,
  encodeEntry,
  projectLogRecord,
} from "./log-record.ts";

/** Where batches go: a stderr writer, LogTape or a collector's sender. Adapters implement it. */
export interface LogWriter {
  /** Write the batch. `signal` aborts when the write outlives its timeout. */
  write(entries: readonly LogEntry[], signal: AbortSignal): Promise<void>;
}

export interface LoggerLimits {
  /** Records held while the writer is busy. */
  readonly maxRecords: number;
  /** Encoded bytes held while the writer is busy. */
  readonly maxBytes: number;
  readonly batchRecords: number;
  /** The longest one write may take, in milliseconds. */
  readonly writeTimeoutMs: number;
  /** The pause after a failed or timed-out write before the next. */
  readonly failurePauseMs: number;
  /** Timed-out writes still pending before further batches are shed unwritten. */
  readonly maxAbandonedWrites: number;
}

const DEFAULT_LIMITS: LoggerLimits = {
  maxRecords: 5_000,
  maxBytes: 5_000 * 1_024,
  batchRecords: 1_000,
  writeTimeoutMs: 10_000,
  failurePauseMs: 1_000,
  maxAbandonedWrites: 2,
};

/** A limit that is a whole number within `[least, most]`; anything else takes its default. */
function limitOf(
  value: number | undefined,
  least: number,
  fallback: number,
  most = Number.MAX_SAFE_INTEGER,
): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= least &&
    value <= most
    ? value
    : fallback;
}

/** Local counters; they are read, never logged, so a failing writer cannot recurse. */
export interface LoggerStats {
  readonly queued: number;
  readonly queuedBytes: number;
  readonly written: number;
  /** Records dropped for room, oldest first. */
  readonly dropped: number;
  /** Records whose event name was invalid, so none was made. */
  readonly rejected: number;
  readonly droppedFields: number;
  /** Batches whose write threw or rejected. */
  readonly writeFailures: number;
  /** Batches whose write outlived its timeout. */
  readonly writeTimeouts: number;
  /** Records lost with a failed or timed-out batch. */
  readonly lostRecords: number;
}

export interface BoundedLogger {
  /** Project and queue one record. Never throws and never waits. */
  log(input: LogInput): void;
  /** Resolves once the queue is empty and no write is in flight. */
  idle(): Promise<void>;
  stats(): LoggerStats;
}

interface Queued {
  readonly entry: LogEntry;
  readonly bytes: number;
}

type WriteEnd = "written" | "failed" | "timeout";

const ENCODER = new TextEncoder();

export function createBoundedLogger(options: {
  readonly clock: HubClock;
  readonly writer: LogWriter;
  /** The events this logger may emit, each with its allowed fields. */
  readonly events: LogEventRegistry;
  readonly limits?: Partial<LoggerLimits>;
}): BoundedLogger {
  const { clock, writer, events } = options;
  // Invalid limits are clamped to their defaults at construction, so a zero batch
  // size or a negative bound cannot defeat the queue's limits or loop forever.
  const limits: LoggerLimits = {
    maxRecords: limitOf(
      options.limits?.maxRecords,
      1,
      DEFAULT_LIMITS.maxRecords,
    ),
    maxBytes: limitOf(options.limits?.maxBytes, 1, DEFAULT_LIMITS.maxBytes),
    batchRecords: limitOf(
      options.limits?.batchRecords,
      1,
      DEFAULT_LIMITS.batchRecords,
    ),
    writeTimeoutMs: limitOf(
      options.limits?.writeTimeoutMs,
      1,
      DEFAULT_LIMITS.writeTimeoutMs,
      MAX_SLEEP_MS,
    ),
    failurePauseMs: limitOf(
      options.limits?.failurePauseMs,
      0,
      DEFAULT_LIMITS.failurePauseMs,
      MAX_SLEEP_MS,
    ),
    maxAbandonedWrites: limitOf(
      options.limits?.maxAbandonedWrites,
      0,
      DEFAULT_LIMITS.maxAbandonedWrites,
    ),
  };
  const queue: Queued[] = [];
  const counters = {
    queuedBytes: 0,
    written: 0,
    dropped: 0,
    rejected: 0,
    droppedFields: 0,
    writeFailures: 0,
    writeTimeouts: 0,
    lostRecords: 0,
  };
  let draining: Promise<void> | null = null;
  let abandoned = 0;

  function dropOldest(): void {
    const oldest = queue.shift();
    if (oldest === undefined) return;
    counters.queuedBytes -= oldest.bytes;
    counters.dropped += 1;
  }

  async function writeBatch(batch: readonly LogEntry[]): Promise<WriteEnd> {
    const controller = new AbortController();
    const timeout = new AbortController();
    let timedOut = false;
    let writeSettled = false;
    const write = (async (): Promise<WriteEnd> => {
      try {
        await writer.write(batch, controller.signal);
        return "written";
      } catch {
        return "failed";
      } finally {
        writeSettled = true;
        if (timedOut) abandoned -= 1;
      }
    })();
    const timer = clock
      .sleep(limits.writeTimeoutMs, timeout.signal)
      .then((end): WriteEnd => (end === "elapsed" ? "timeout" : "written"));
    const end = await Promise.race([write, timer]);
    timeout.abort();
    if (end === "timeout") {
      if (!writeSettled) {
        timedOut = true;
        abandoned += 1;
      }
      controller.abort();
    }
    return end;
  }

  async function drain(): Promise<void> {
    // Let a synchronous burst finish queueing, so it leaves in one batch.
    await Promise.resolve();
    while (queue.length > 0) {
      const taken = queue.splice(0, limits.batchRecords);
      for (const item of taken) counters.queuedBytes -= item.bytes;
      if (abandoned >= limits.maxAbandonedWrites) {
        // Writers that never answer must not pile up batches in memory: shed this one.
        counters.lostRecords += taken.length;
        await clock.sleep(limits.failurePauseMs);
        continue;
      }
      const end = await writeBatch(taken.map((item) => item.entry));
      if (end === "written") {
        counters.written += taken.length;
        continue;
      }
      counters.lostRecords += taken.length;
      if (end === "timeout") counters.writeTimeouts += 1;
      else counters.writeFailures += 1;
      await clock.sleep(limits.failurePauseMs);
    }
  }

  function ensureDraining(): void {
    if (draining !== null) return;
    draining = drain().finally(() => {
      draining = null;
      if (queue.length > 0) ensureDraining();
    });
  }

  return {
    log(input) {
      try {
        const projection = projectLogRecord(input, clock.wallMs(), events);
        counters.droppedFields += projection.droppedFields;
        if (projection.entry === null) {
          counters.rejected += 1;
          return;
        }
        const bytes = ENCODER.encode(encodeEntry(projection.entry)).byteLength;
        queue.push({ entry: projection.entry, bytes });
        counters.queuedBytes += bytes;
        while (
          queue.length > limits.maxRecords ||
          counters.queuedBytes > limits.maxBytes
        )
          dropOldest();
        ensureDraining();
      } catch {
        counters.rejected += 1;
      }
    },
    async idle() {
      while (draining !== null) await draining;
    },
    stats() {
      return { queued: queue.length, ...counters };
    },
  };
}
