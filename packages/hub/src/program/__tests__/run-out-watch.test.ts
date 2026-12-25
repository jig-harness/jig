import { expect, test } from "bun:test";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import { type LogInput, projectLogRecord } from "../../core/log-record.ts";
import type { DiskSpace, RunOutWarning } from "../../storage/run-out.ts";
import {
  databaseDisk,
  readRunOutLeads,
  RUN_OUT_LOG_EVENTS,
  runOutLogged,
  startRunOutWatch,
} from "../run-out-watch.ts";

const HOUR = 3_600_000;
const warning: RunOutWarning = {
  subject: {
    kind: "account",
    provider: "other",
    name: "example one",
    hostId: null,
    nth: 0,
    window: "weekly",
    group: null,
  },
  state: "open",
  atMs: 5,
  forecast: { earliestMs: 10, latestMs: 20, readings: 7, sinceMs: 1 },
};

test("the watch reads every ten minutes, tells of warnings and goes on after a fault", async () => {
  const clock = createScriptedClock();
  const spaces: (DiskSpace | undefined)[] = [];
  const logged: LogInput[] = [];
  const stored = { ...warning, revision: 1, told: false };
  const told: RunOutWarning[] = [];
  let reads = 0;
  const watch = startRunOutWatch(
    {
      runOutLeads: readRunOutLeads(),
      storage: { databasePath: "/hub.sqlite" },
    },
    {
      async recordRunOut(space) {
        spaces.push(space);
        return spaces.length === 1
          ? { ok: true, changed: true, untold: [stored] }
          : { ok: true, changed: false, untold: [] };
      },
      async toldOfRunOut(warnings) {
        // The log had it before.
        expect(logged).toEqual([runOutLogged(warning)]);
        told.push(...warnings);
        return { ok: true, changed: true };
      },
    },
    clock,
    (input) => logged.push(input),
    async (databasePath) => {
      expect(databasePath).toBe("/hub.sqlite");
      reads += 1;
      if (reads === 2) throw new Error("unreadable");
      return { freeBytes: 1, totalBytes: 2 };
    },
  );
  await clock.advance(60_000);
  await clock.advance(600_000);
  await clock.advance(600_000);
  const space = { freeBytes: 1, totalBytes: 2 };
  // The accounts are still recorded when the disk cannot be read.
  expect(spaces).toEqual([space, undefined, space]);
  expect(told).toEqual([stored]);
  expect(logged).toEqual([
    runOutLogged(warning),
    expect.objectContaining({
      level: "error",
      fields: { state: "failed", fault: expect.any(String) },
    }),
  ]);
  // A clock that was just set stores nothing.
  clock.stepWall(HOUR);
  await clock.advance(600_000);
  expect(spaces).toHaveLength(3);
  await watch[Symbol.asyncDispose]();
  expect(clock.pendingSleeps()).toBe(0);
});

test("the leads have a default and refuse what is no number of hours", () => {
  expect(readRunOutLeads()).toEqual({ diskMs: 24 * HOUR, accountMs: 6 * HOUR });
  expect(readRunOutLeads({ diskHours: 48 })).toEqual({
    diskMs: 48 * HOUR,
    accountMs: 6 * HOUR,
  });
  for (const wrong of [
    null,
    [],
    { diskHours: 0 },
    { diskHours: 169 },
    { accountHours: 1.5 },
    { accountHours: "6" },
    { hours: 6 },
  ])
    expect(() => readRunOutLeads(wrong)).toThrow();
});

test("the disk is that of the database", async () => {
  const { freeBytes, totalBytes } = await databaseDisk(import.meta.path);
  expect(freeBytes).toBeGreaterThanOrEqual(0);
  expect(totalBytes).toBeGreaterThan(freeBytes);
});

test("the log says what runs out, when, on what that rests and what helps", () => {
  const logged = (given: RunOutWarning) =>
    projectLogRecord(runOutLogged(given), 1, RUN_OUT_LOG_EVENTS);
  expect(logged(warning)).toMatchObject({
    droppedFields: 0,
    entry: {
      level: "warn",
      fields: {
        state: "open",
        kind: "account",
        provider: "other",
        account: "example-one",
        subject: expect.stringMatching(/^[0-9a-f]{12}$/),
        window: "weekly",
        earliestMs: 10,
        latestMs: 20,
        readings: 7,
        sinceMs: 1,
        act: "use-another-account",
      },
    },
  });
  const disk = { kind: "disk", machine: "hub" } as const;
  expect(logged({ ...warning, subject: disk, state: "ended" })).toMatchObject({
    droppedFields: 0,
    entry: { level: "info", fields: { state: "ended", kind: "disk" } },
  });
});

test("two subjects that read alike in the log have different marks", () => {
  const mark = (name: string, nth = 0) =>
    runOutLogged({
      ...warning,
      subject: { ...warning.subject, name, nth } as RunOutWarning["subject"],
    }).fields?.subject;
  const marks = [
    mark("example one"),
    mark("example-one"),
    mark("example one", 1),
  ];
  expect(new Set(marks).size).toBe(3);
  expect(mark("example one")).toBe(marks[0]);
});

test("a disk that never answers holds up neither the accounts nor a stop", async () => {
  const clock = createScriptedClock();
  const spaces: (DiskSpace | undefined)[] = [];
  const logged: LogInput[] = [];
  let reads = 0;
  const watch = startRunOutWatch(
    {
      runOutLeads: readRunOutLeads(),
      storage: { databasePath: "/hub.sqlite" },
    },
    {
      async recordRunOut(space) {
        spaces.push(space);
        return { ok: true, changed: false, untold: [] };
      },
      toldOfRunOut: async () => ({ ok: true, changed: false }),
    },
    clock,
    (input) => logged.push(input),
    () => {
      reads += 1;
      return new Promise(() => undefined);
    },
  );
  await clock.advance(60_000);
  await clock.advance(10_000);
  expect(spaces).toEqual([undefined]);
  expect(logged.map(({ fields }) => fields?.fault)).toEqual([
    "disk-unanswered",
  ]);
  await clock.advance(600_000);
  // The second pass waits for the same read.
  expect(reads).toBe(1);
  await watch[Symbol.asyncDispose]();
  expect(clock.pendingSleeps()).toBe(0);
});
