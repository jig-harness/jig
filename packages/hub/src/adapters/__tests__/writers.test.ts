import { afterEach, describe, expect, test } from "bun:test";
import type { LogEntry } from "../../core/log-record.ts";
import { createBoundedLogger } from "../../core/logger.ts";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import { createJsonLinesWriter } from "../json-lines-writer.ts";
import { createLogTapeWriter, type LogTapeWriter } from "../logtape-writer.ts";

const TRACE_A = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACE_B = "00000000000000000000000000000001";
const SPAN_A = "00f067aa0ba902b7";
const SPAN_B = "00f067aa0ba902b8";

const entries: LogEntry[] = [
  {
    atMs: 1,
    level: "warn",
    event: "hub.job.failed",
    traceId: TRACE_A,
    spanId: SPAN_A,
    fields: { code: "unreachable" },
  },
  {
    atMs: 2,
    level: "info",
    event: "hub.job.done",
    traceId: TRACE_B,
    spanId: SPAN_B,
    fields: { count: 2, ok: true },
  },
  { atMs: 3, level: "error", event: "hub.job.defect", fields: {} },
  { atMs: 4, level: "debug", event: "hub.job.tick", fields: {} },
];

function collector() {
  const lines: string[] = [];
  return {
    lines,
    out: (text: string) => {
      lines.push(...text.split("\n").filter((line) => line !== ""));
      return Promise.resolve();
    },
  };
}

const expected = entries.map((entry) => ({
  atMs: entry.atMs,
  level: entry.level,
  event: entry.event,
  ...(entry.traceId === undefined ? {} : { traceId: entry.traceId }),
  ...(entry.spanId === undefined ? {} : { spanId: entry.spanId }),
  fields: entry.fields,
}));

describe("JSON-lines writer", () => {
  test("writes one JSON record per line", async () => {
    const { lines, out } = collector();
    await createJsonLinesWriter(out).write(
      entries,
      new AbortController().signal,
    );
    expect(lines.map((line) => JSON.parse(line))).toEqual(expected);
  });

  test("an empty batch writes nothing and a failing output rejects for the logger to count", async () => {
    const { lines, out } = collector();
    await createJsonLinesWriter(out).write([], new AbortController().signal);
    expect(lines).toEqual([]);
    const failing = createJsonLinesWriter(() =>
      Promise.reject(new Error("pipe closed")),
    );
    await expect(
      failing.write(entries, new AbortController().signal),
    ).rejects.toThrow();
  });
});

describe("LogTape writer", () => {
  let writer: LogTapeWriter | undefined;
  afterEach(() => {
    writer?.dispose();
    writer = undefined;
  });

  test("emits the same records as the JSON-lines writer, each with its own trace and span identifiers", async () => {
    const { lines, out } = collector();
    writer = createLogTapeWriter(out);
    await writer.write(entries, new AbortController().signal);
    expect(lines.map((line) => JSON.parse(line))).toEqual(expected);
  });

  test("keeps interleaved requests' identifiers apart", async () => {
    const { lines, out } = collector();
    writer = createLogTapeWriter(out);
    const first = writer.write(
      [entries[0] as LogEntry],
      new AbortController().signal,
    );
    const second = writer.write(
      [entries[1] as LogEntry],
      new AbortController().signal,
    );
    await Promise.all([second, first]);
    const byEvent = new Map(
      lines.map((line) => [JSON.parse(line).event, JSON.parse(line)]),
    );
    expect(byEvent.get("hub.job.failed")).toMatchObject({
      traceId: TRACE_A,
      spanId: SPAN_A,
    });
    expect(byEvent.get("hub.job.done")).toMatchObject({
      traceId: TRACE_B,
      spanId: SPAN_B,
    });
  });

  test("a throwing output becomes one constant diagnostic and a counter, never the error or the record", async () => {
    const lines: string[] = [];
    let calls = 0;
    writer = createLogTapeWriter((text) => {
      calls += 1;
      if (calls === 1)
        throw new Error(
          "private ghp_0123456789abcdefghijklmnopqrstuvwxyz1234 /home/someone/secret",
        );
      lines.push(text);
      return Promise.resolve();
    });
    await expect(
      writer.write(entries.slice(0, 2), new AbortController().signal),
    ).rejects.toThrow();
    expect(writer.libraryWarnings()).toBe(1);
    const joined = lines.join("");
    expect(joined).not.toContain("ghp_");
    expect(joined).not.toContain("/home/someone");
    expect(lines.filter((line) => line.includes("logging-failed"))).toEqual([
      '{"event":"logging-failed"}\n',
    ]);
    expect(lines.filter((line) => line.includes("hub.job.done"))).toHaveLength(
      1,
    );
  });

  test("a synchronous output failure rejects the batch so the bounded logger counts the loss", async () => {
    const clock = createScriptedClock();
    let calls = 0;
    writer = createLogTapeWriter(() => {
      calls += 1;
      if (calls === 1) throw new Error("pipe closed");
      return Promise.resolve();
    });
    const logger = createBoundedLogger({
      clock,
      writer,
      events: {
        "hub.job.failed": { code: { codes: ["unreachable"] } },
      },
    });
    logger.log({
      level: "warn",
      event: "hub.job.failed",
      fields: { code: "unreachable" },
    });
    await clock.advance(0);
    await clock.advance(1_000);
    await logger.idle();
    expect(logger.stats()).toMatchObject({
      writeFailures: 1,
      lostRecords: 1,
      written: 0,
    });
    expect(writer.libraryWarnings()).toBe(1);
  });

  test("writes nothing to the default console", async () => {
    const { out } = collector();
    writer = createLogTapeWriter(out);
    const logged: unknown[][] = [];
    const original = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
      debug: console.debug,
    };
    for (const method of Object.keys(original) as (keyof typeof original)[])
      console[method] = (...args: unknown[]) => {
        logged.push(args);
      };
    try {
      await writer.write(entries, new AbortController().signal);
    } finally {
      Object.assign(console, original);
    }
    expect(logged).toEqual([]);
  });

  test("works under the bounded logger end to end, free of private data", async () => {
    const { lines, out } = collector();
    writer = createLogTapeWriter(out);
    const clock = createScriptedClock();
    const logger = createBoundedLogger({
      clock,
      writer,
      events: {
        "hub.lease.renewal-failed": {
          code: { codes: ["unreachable"] },
        },
      },
    });
    logger.log({
      level: "warn",
      event: "hub.lease.renewal-failed",
      traceId: TRACE_A,
      spanId: SPAN_A,
      fields: {
        code: "unreachable",
        prompt: "summarize the private diff",
        detail:
          "/home/someone/work ghp_0123456789abcdefghijklmnopqrstuvwxyz1234",
      },
    });
    await logger.idle();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      traceId: TRACE_A,
      spanId: SPAN_A,
      fields: { code: "unreachable" },
    });
    expect(lines[0]).not.toMatch(/ghp_|\/home\/|private diff/);
  });
});
