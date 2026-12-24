import { expect, test } from "bun:test";
import { createBoundedLogger } from "../../core/logger.ts";
import type { LogEntry, LogInput } from "../../core/log-record.ts";
import {
  createStartupLog,
  STARTUP_LOG_EVENTS,
  STARTUP_STEPS,
} from "../startup-log.ts";

function recorder() {
  let now = 100;
  const entries: LogEntry[] = [];
  const clock = {
    wallMs: () => 1_000 + now,
    monotonicMs: () => now,
    sleep: async () => "elapsed" as const,
    sample: () => 0,
  };
  const log = (input: LogInput) =>
    entries.push({
      atMs: clock.wallMs(),
      level: input.level,
      event: input.event,
      fields: input.fields ?? {},
    });
  const startup = createStartupLog({ clock, log, sinceMs: 100 });
  return {
    entries,
    startup,
    spend: (ms: number) => {
      now += ms;
    },
  };
}

test("records every step with its name and elapsed time, including zero", async () => {
  const { entries, startup, spend } = recorder();
  expect(await startup.step("startup.verify", () => "ready")).toBe("ready");
  expect(
    await startup.step("startup.recovery", async () => {
      spend(12);
      await Promise.resolve();
      spend(8);
      return 3;
    }),
  ).toBe(3);
  startup.complete();
  expect(entries).toEqual([
    {
      atMs: 1_100,
      level: "info",
      event: "hub.start-step",
      fields: { name: "startup.verify", milliseconds: 0 },
    },
    {
      atMs: 1_120,
      level: "info",
      event: "hub.start-step",
      fields: { name: "startup.recovery", milliseconds: 20 },
    },
    {
      atMs: 1_120,
      level: "info",
      event: "hub.started",
      fields: { milliseconds: 20 },
    },
  ]);
});

test("records a step that throws and a span that ends early", async () => {
  const { entries, startup, spend } = recorder();
  await expect(
    startup.step("startup.admission", () => {
      spend(7);
      throw new Error("refused");
    }),
  ).rejects.toThrow("refused");
  expect(() => {
    using _span = startup.span("startup.handlers");
    spend(5);
    throw new Error("broken");
  }).toThrow("broken");
  expect(entries.map(({ event, fields }) => [event, fields])).toEqual([
    ["hub.start-step", { name: "startup.admission", milliseconds: 7 }],
    ["hub.start-step", { name: "startup.handlers", milliseconds: 5 }],
  ]);
});

test("every recorded step passes the logger's closed event schema", async () => {
  const written: LogEntry[] = [];
  const clock = {
    wallMs: () => 1,
    monotonicMs: () => 0,
    sleep: async () => "elapsed" as const,
    sample: () => 0,
  };
  const logger = createBoundedLogger({
    clock,
    events: STARTUP_LOG_EVENTS,
    writer: {
      write: async (batch) => {
        written.push(...batch);
      },
    },
  });
  const startup = createStartupLog({
    clock,
    log: (input) => logger.log(input),
    sinceMs: 0,
  });
  for (const name of STARTUP_STEPS) await startup.step(name, () => undefined);
  startup.complete();
  await logger.idle();
  expect(written.map(({ event, fields }) => [event, fields])).toEqual([
    ...STARTUP_STEPS.map((name) => [
      "hub.start-step",
      { name, milliseconds: 0 },
    ]),
    ["hub.started", { milliseconds: 0 }],
  ]);
  expect(logger.stats().rejected).toBe(0);
  expect(logger.stats().droppedFields).toBe(0);
});
