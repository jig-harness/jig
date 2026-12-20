import { describe, expect, test } from "bun:test";
import type { HubClock } from "../clock.ts";
import type { LogEntry, LogEventRegistry, LogInput } from "../log-record.ts";
import { type LogWriter, createBoundedLogger } from "../logger.ts";
import { createScriptedClock } from "./scripted-clock.ts";

const TRACE_A = "1".repeat(32);
const TRACE_B = "2".repeat(32);
const SPAN_A = "a".repeat(16);
const SPAN_B = "b".repeat(16);

const EVENTS: LogEventRegistry = {
  "hub.test.event": { index: "finite" },
  "hub.x": { count: "finite" },
  "hub.lease.renewed": { renewal: "finite" },
};

function event(index: number, extra: Partial<LogInput> = {}): LogInput {
  return {
    level: "info",
    event: "hub.test.event",
    fields: { index },
    ...extra,
  };
}

/** A writer a test controls: it records batches and answers as scripted. */
function scriptedWriter(mode: "ok" | "throw" | "reject" | "hang" = "ok") {
  const batches: LogEntry[][] = [];
  const signals: AbortSignal[] = [];
  const writer: LogWriter = {
    write(entries, signal) {
      batches.push([...entries]);
      signals.push(signal);
      if (mode === "throw")
        throw new Error("private ghp_0123456789abcdefghijklmnopqrstuvwxyz1234");
      if (mode === "reject")
        return Promise.reject(new Error("/home/someone/secret"));
      if (mode === "hang") return new Promise<void>(() => undefined);
      return Promise.resolve();
    },
  };
  return { writer, batches, signals };
}

function indexes(batch: readonly LogEntry[] | undefined): number[] {
  return (batch ?? []).map((entry) => Number(entry.fields.index));
}

describe("bounded logger", () => {
  test("writes records in order with their own trace and span identifiers", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter();
    const logger = createBoundedLogger({ clock, writer, events: EVENTS });
    logger.log(event(1, { traceId: TRACE_A, spanId: SPAN_A }));
    logger.log(event(2, { traceId: TRACE_B, spanId: SPAN_B }));
    logger.log(event(3));
    await logger.idle();
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((entry) => [entry.traceId, entry.spanId])).toEqual([
      [TRACE_A, SPAN_A],
      [TRACE_B, SPAN_B],
      [undefined, undefined],
    ]);
    expect(logger.stats()).toMatchObject({ written: 3, queued: 0, dropped: 0 });
  });

  test("splits a backlog into batches of the configured size", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter();
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: { batchRecords: 1_000, maxRecords: 5_000 },
    });
    for (let index = 0; index < 2_500; index += 1) logger.log(event(index));
    await logger.idle();
    expect(batches.map((batch) => batch.length)).toEqual([1_000, 1_000, 500]);
  });

  test("drops the oldest record when the count limit is exceeded and counts the loss locally", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter("hang");
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: { maxRecords: 3, batchRecords: 1 },
    });
    for (let index = 0; index < 10; index += 1) logger.log(event(index));
    expect(logger.stats()).toMatchObject({ queued: 3, dropped: 7 });
    expect(logger.stats().queuedBytes).toBeGreaterThan(0);
    // The oldest went; the newest three are what the writer gets, one per batch, and the first hangs.
    await clock.advance(0);
    expect(indexes(batches[0])).toEqual([7]);
  });

  test("bounds encoded bytes too", async () => {
    const clock = createScriptedClock();
    const { writer } = scriptedWriter("hang");
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: { maxRecords: 1_000, maxBytes: 600, batchRecords: 1 },
    });
    for (let index = 0; index < 50; index += 1) logger.log(event(index));
    const stats = logger.stats();
    expect(stats.queuedBytes).toBeLessThanOrEqual(600);
    expect(stats.dropped).toBeGreaterThan(0);
    expect(stats.queued + stats.dropped).toBe(50);
  });

  test("a throwing writer is counted, never reaches the caller and does not stop later records", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter("throw");
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: { failurePauseMs: 1_000 },
    });
    expect(() => logger.log(event(1))).not.toThrow();
    logger.log(event(2));
    await clock.advance(0);
    await clock.advance(1_000);
    logger.log(event(3));
    await clock.advance(0);
    await clock.advance(1_000);
    await logger.idle();
    expect(logger.stats()).toMatchObject({
      writeFailures: 2,
      lostRecords: 3,
      written: 0,
      queued: 0,
    });
    expect(batches.flat()).toHaveLength(3);
  });

  test("a rejecting writer is counted and its error text goes nowhere", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter("reject");
    const logger = createBoundedLogger({ clock, writer, events: EVENTS });
    logger.log(event(1));
    await clock.advance(0);
    await clock.advance(1_000);
    await logger.idle();
    expect(logger.stats()).toMatchObject({ writeFailures: 1, lostRecords: 1 });
    // The logger never logs about itself: the only record any writer saw is the caller's.
    expect(batches.flat().map((entry) => entry.event)).toEqual([
      "hub.test.event",
    ]);
  });

  test("a hanging writer is timed out, aborted and counted", async () => {
    const clock = createScriptedClock();
    const { writer, signals } = scriptedWriter("hang");
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: { writeTimeoutMs: 10_000, failurePauseMs: 1_000 },
    });
    logger.log(event(1));
    await clock.advance(0);
    await clock.advance(9_999);
    expect(signals[0]?.aborted).toBe(false);
    await clock.advance(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(logger.stats()).toMatchObject({ writeTimeouts: 1, lostRecords: 1 });
    await clock.advance(1_000);
    await logger.idle();
    expect(clock.pendingSleeps()).toBe(0);
  });

  test("writers that never answer do not pile up batches in memory", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter("hang");
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: {
        writeTimeoutMs: 1_000,
        failurePauseMs: 100,
        maxAbandonedWrites: 2,
        batchRecords: 1,
      },
    });
    for (let step = 0; step < 30; step += 1) {
      logger.log(event(step));
      await clock.advance(1_100);
    }
    await logger.idle();
    expect(batches.length).toBe(2);
    expect(logger.stats().lostRecords).toBe(30);
    expect(logger.stats().queued).toBe(0);
  });

  test("a log call neither throws nor waits on any input", () => {
    const clock = createScriptedClock();
    const { writer } = scriptedWriter("hang");
    const logger = createBoundedLogger({ clock, writer, events: EVENTS });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const input of [
      {} as LogInput,
      { level: "info", event: 5 } as unknown as LogInput,
      {
        level: "info",
        event: "hub.x",
        fields: circular,
      } as unknown as LogInput,
      { level: "info", event: "hub.x", fields: null } as unknown as LogInput,
    ])
      expect(() => logger.log(input)).not.toThrow();
    expect(logger.stats().rejected).toBeGreaterThan(0);
  });

  test("counts an invalid event and dropped fields locally, writing nothing for the first", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter();
    const logger = createBoundedLogger({ clock, writer, events: EVENTS });
    logger.log({ level: "info", event: "Not A Token" });
    logger.log({
      level: "info",
      event: "hub.x",
      fields: { prompt: "text", count: 1 },
    });
    await logger.idle();
    expect(logger.stats()).toMatchObject({
      rejected: 1,
      droppedFields: 1,
      written: 1,
    });
    expect(batches[0]?.[0]?.fields).toEqual({ count: 1 });
  });

  test("rejects a level outside the four allowed literals without echoing it", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter();
    const logger = createBoundedLogger({ clock, writer, events: EVENTS });
    logger.log({
      level: "password=hunter2" as unknown as LogInput["level"],
      event: "hub.x",
      fields: { count: 1 },
    });
    await logger.idle();
    expect(logger.stats()).toMatchObject({ rejected: 1, written: 0 });
    expect(batches).toHaveLength(0);
  });

  test("a single record larger than the byte cap is dropped instead of exceeding it", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter();
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: { maxBytes: 10, batchRecords: 1 },
    });
    logger.log(event(1));
    expect(logger.stats()).toMatchObject({
      queued: 0,
      queuedBytes: 0,
      dropped: 1,
    });
    await logger.idle();
    expect(batches).toHaveLength(0);
  });

  test("invalid limits are clamped at construction", async () => {
    const clock = createScriptedClock();
    const { writer, batches } = scriptedWriter();
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: {
        batchRecords: 0,
        maxRecords: -1,
        maxBytes: 0,
        writeTimeoutMs: -5,
        failurePauseMs: -1,
        maxAbandonedWrites: -1,
      },
    });
    logger.log(event(1));
    await logger.idle();
    expect(batches.map((batch) => batch.length)).toEqual([1]);
    expect(logger.stats().written).toBe(1);
  });

  test("writeTimeoutMs and failurePauseMs above the 32-bit timer maximum are refused at construction", async () => {
    const clock = createScriptedClock();
    const { writer, signals } = scriptedWriter("hang");
    const overLimit = 2_147_483_648;
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: {
        writeTimeoutMs: overLimit,
        failurePauseMs: overLimit,
        batchRecords: 1,
      },
    });
    logger.log(event(1));
    await clock.advance(0);
    await clock.advance(9_999);
    expect(signals[0]?.aborted).toBe(false);
    // Clamped to default writeTimeoutMs (10_000), not the over-limit duration.
    await clock.advance(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(logger.stats()).toMatchObject({ writeTimeouts: 1, lostRecords: 1 });
    // Clamped to default failurePauseMs (1_000), so idle completes after 1_000 ms.
    await clock.advance(1_000);
    await logger.idle();
    expect(clock.pendingSleeps()).toBe(0);
  });

  test("abandoned-write count stays exact when a write settles in the same tick its timeout fires", async () => {
    const baseClock = createScriptedClock();
    let onTimeoutWake: (() => void) | null = null;
    const clock: HubClock = {
      wallMs: () => baseClock.wallMs(),
      monotonicMs: () => baseClock.monotonicMs(),
      sample: () => baseClock.sample(),
      sleep(ms, signal) {
        const out = Promise.withResolvers<"elapsed" | "aborted">();
        void baseClock.sleep(ms, signal).then((end) => {
          out.resolve(end);
          if (end === "elapsed") {
            const cb = onTimeoutWake;
            onTimeoutWake = null;
            cb?.();
          }
        });
        return out.promise;
      },
    };
    const batches: LogEntry[][] = [];
    let nearTieRemaining = 4;
    const writer: LogWriter = {
      write(entries) {
        batches.push([...entries]);
        if (nearTieRemaining > 0) {
          nearTieRemaining -= 1;
          const gate = Promise.withResolvers<void>();
          onTimeoutWake = () => gate.resolve();
          return gate.promise;
        }
        return Promise.resolve();
      },
    };
    const logger = createBoundedLogger({
      clock,
      writer,
      events: EVENTS,
      limits: {
        writeTimeoutMs: 1_000,
        failurePauseMs: 100,
        maxAbandonedWrites: 2,
        batchRecords: 1,
      },
    });
    for (let step = 0; step < 4; step += 1) {
      logger.log(event(step));
      await baseClock.advance(0);
      await baseClock.advance(1_000);
      await baseClock.advance(100);
    }
    logger.log(event(99));
    await baseClock.advance(0);
    await baseClock.advance(100);
    await logger.idle();
    expect(logger.stats()).toMatchObject({
      writeTimeouts: 4,
      lostRecords: 4,
      written: 1,
      queued: 0,
    });
    expect(indexes(batches.at(-1))).toEqual([99]);
  });
});

describe("renewals under a failing collector", () => {
  /** A lease renewal loop on the scripted clock: renew, log, wait, repeat. */
  async function renewals(
    clock: HubClock,
    logger: ReturnType<typeof createBoundedLogger>,
    stop: AbortSignal,
    times: number[],
  ) {
    while (!stop.aborted) {
      times.push(clock.wallMs());
      logger.log({
        level: "info",
        event: "hub.lease.renewed",
        fields: { renewal: times.length },
      });
      if ((await clock.sleep(5_000, stop)) === "aborted") break;
    }
  }

  for (const mode of ["hang", "throw", "reject"] as const)
    test(`keeps renewing on schedule while the writer ${mode}s`, async () => {
      const clock = createScriptedClock();
      const { writer } = scriptedWriter(mode);
      const logger = createBoundedLogger({
        clock,
        writer,
        events: EVENTS,
        limits: { writeTimeoutMs: 10_000, failurePauseMs: 1_000 },
      });
      const stop = new AbortController();
      const times: number[] = [];
      const loop = renewals(clock, logger, stop.signal, times);
      const start = clock.wallMs();
      for (let tick = 0; tick < 60; tick += 1) await clock.advance(5_000);
      stop.abort();
      await loop;
      expect(times).toHaveLength(61);
      expect(times.map((time) => time - start)).toEqual(
        Array.from({ length: 61 }, (_, index) => index * 5_000),
      );
      expect(logger.stats().queued).toBeLessThanOrEqual(5_000);
      expect(logger.stats().written).toBe(0);
    });
});
