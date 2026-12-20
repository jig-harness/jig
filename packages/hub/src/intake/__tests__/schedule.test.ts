import { expect, test } from "bun:test";
import {
  createScriptedClock,
  type ScriptedClock,
} from "../../core/__tests__/scripted-clock.ts";
import { type ConfiguredSource, configuredSource } from "../bound-scope.ts";
import type { DeliveryRepairOutcome } from "../delivery-repair.ts";
import type { ScanResult } from "../inventory-scan.ts";
import { type ScheduleOptions, startSourceSchedule } from "../schedule.ts";

const MINUTE_MS = 60_000;
const source = (repoId: string): ConfiguredSource => {
  const { subject, scans } = configuredSource({
    kind: "repository",
    forgeId: "forge-1",
    ownerId: "owner-1",
    repoId,
  });
  return { subject, scans: scans.slice(0, 1) };
};
const [BUSY, QUIET] = [source("busy"), source("quiet")];
const COMPLETED: ScanResult = {
  kind: "completed",
  scanBoundaryId: "scan-1",
  pages: 1,
  deleted: [],
  kept: [],
};

/** A schedule over parts that only say when they were asked. */
async function open(
  parts: {
    read?: (partition: string) => Promise<void>;
    scan?: (partition: string, clock: ScriptedClock) => Promise<ScanResult>;
    check?: (repoId: string) => Promise<void>;
    repair?: () => Promise<DeliveryRepairOutcome>;
    sources?: ConfiguredSource[];
  } = {},
) {
  const clock = createScriptedClock();
  const startedAtMs = clock.monotonicMs();
  const asked: [what: string, atMs: number][] = [];
  const note = (what: string) =>
    asked.push([what, clock.monotonicMs() - startedAtMs]);
  const { repair } = parts;
  const schedule = startSourceSchedule({
    clock,
    nowMs: clock.wallMs,
    sources: parts.sources ?? [BUSY, QUIET],
    scope: {
      async check({ repoId }: { repoId: string }) {
        await parts.check?.(repoId);
        return { kind: "served", authorityGeneration: 1 };
      },
    },
    storage: { nextSourceInvalidation: () => undefined },
    refresher: {
      async refreshPending(partition: string) {
        note(`read ${partition}`);
        await parts.read?.(partition);
        return [];
      },
    },
    scanner: {
      async scan({ partition }: { partition: string }) {
        note(`scan ${partition}`);
        return (await parts.scan?.(partition, clock)) ?? COMPLETED;
      },
    },
    recover: () => Promise.resolve(),
    ...(repair === undefined
      ? {}
      : {
          repair: {
            async repairOnce() {
              note("repair");
              return await repair();
            },
          },
        }),
    onDefect: ({ cause }: { cause: string }) => note(`defect ${cause}`),
  } as unknown as ScheduleOptions);
  // Let it bind the sources and begin every loop.
  await clock.advance(0);
  const times = (what: string) =>
    asked.filter(([name]) => name === what).map(([, atMs]) => atMs);
  return { clock, schedule, times };
}

const partitionOf = ({ scans }: ConfiguredSource) => scans[0]?.partition ?? "";

test("a partition whose reads take long holds up no other", async () => {
  const held = Promise.withResolvers<void>();
  const { clock, schedule, times } = await open({
    read: (partition) =>
      partition === partitionOf(BUSY) ? held.promise : Promise.resolve(),
  });
  await clock.advance(15_000);
  schedule.wake();
  await clock.advance(0);
  expect(times(`read ${partitionOf(BUSY)}`)).toEqual([0]);
  expect(times(`read ${partitionOf(QUIET)}`)).toEqual([0, 15_000]);
  held.resolve();
  await schedule[Symbol.asyncDispose]();
});

test("a source whose registry is slow holds up no other", async () => {
  const held = Promise.withResolvers<void>();
  const { clock, schedule, times } = await open({
    check: (repoId) => (repoId === "busy" ? held.promise : Promise.resolve()),
  });
  expect(times(`read ${partitionOf(QUIET)}`)).toEqual([0]);
  expect(times(`scan ${partitionOf(QUIET)}`)).toEqual([0]);
  await clock.advance(5_000);
  expect(times(`read ${partitionOf(BUSY)}`)).toEqual([]);
  held.resolve();
  await clock.advance(0);
  expect(times(`read ${partitionOf(BUSY)}`)).toEqual([5_000]);
  expect(times(`scan ${partitionOf(BUSY)}`)).toEqual([5_000]);
  await schedule[Symbol.asyncDispose]();
});

test("only a few sources are asked about at one time", async () => {
  const names = Array.from({ length: 10 }, (_, at) => `repo-${at}`);
  const waiting: (() => void)[] = [];
  let most = 0;
  let asking = 0;
  const { clock, schedule, times } = await open({
    sources: names.map(source),
    async check() {
      asking += 1;
      most = Math.max(most, asking);
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push(resolve);
      await promise;
      asking -= 1;
    },
  });
  for (let round = 0; round < names.length; round += 1) {
    for (const answer of waiting.splice(0)) answer();
    await clock.advance(0);
  }
  expect(most).toBe(4);
  for (const name of names)
    expect(times(`scan ${partitionOf(source(name))}`)).toEqual([0]);
  await schedule[Symbol.asyncDispose]();
});

test("deliveries close together lead to one more read", async () => {
  const { clock, schedule, times } = await open();
  for (let second = 1; second <= 9; second += 1) {
    await clock.advance(1_000);
    schedule.wake();
  }
  await clock.advance(2_000);
  expect(times(`read ${partitionOf(QUIET)}`)).toEqual([0, 10_000]);
  await schedule[Symbol.asyncDispose]();
});

test("a scan is due an hour after the last one began, however long any takes", async () => {
  const { clock, schedule, times } = await open({
    scan: async (partition, clock) => {
      const minutes = partition === partitionOf(BUSY) ? 20 : 1;
      await clock.sleep(minutes * MINUTE_MS);
      return COMPLETED;
    },
  });
  await clock.advance(125 * MINUTE_MS);
  for (const each of [BUSY, QUIET])
    expect(times(`scan ${partitionOf(each)}`)).toEqual([
      0,
      60 * MINUTE_MS,
      120 * MINUTE_MS,
    ]);
  const stopped = schedule[Symbol.asyncDispose]();
  await clock.advance(20 * MINUTE_MS);
  await stopped;
});

test("a scan that stopped waits for the hold its source named", async () => {
  const { clock, schedule, times } = await open({
    async scan(partition, clock) {
      const named = partition === partitionOf(BUSY);
      // The hold ends at its own time, however long the scan took.
      if (named) await clock.sleep(4 * MINUTE_MS);
      return {
        kind: "interrupted",
        reason: "budget-exhausted",
        ...(named ? { holdUntilAtMs: clock.wallMs() + 36 * MINUTE_MS } : {}),
      };
    },
  });
  await clock.advance(41 * MINUTE_MS);
  expect(times(`scan ${partitionOf(BUSY)}`)).toEqual([0, 40 * MINUTE_MS]);
  expect(times(`scan ${partitionOf(QUIET)}`).slice(0, 3)).toEqual([
    0,
    5 * MINUTE_MS,
    10 * MINUTE_MS,
  ]);
  const stopped = schedule[Symbol.asyncDispose]();
  await clock.advance(4 * MINUTE_MS);
  await stopped;
});

test("delivery repair runs on startup, continues after a partial pass, respects wake cooldown and held backoffs, and runs every ten minutes", async () => {
  const outcomes: DeliveryRepairOutcome[] = [
    { kind: "partial", scanned: 60, redelivered: 50, remaining: true },
    { kind: "complete", scanned: 10, redelivered: 10, remaining: false },
    {
      kind: "held",
      code: "budget-exhausted",
      waitMs: 120_000,
      scanned: 1,
      redelivered: 0,
    },
    { kind: "complete", scanned: 1, redelivered: 1, remaining: false },
  ];
  const { clock, schedule, times } = await open({
    repair: async () =>
      outcomes.shift() ?? {
        kind: "complete",
        scanned: 0,
        redelivered: 0,
        remaining: false,
      },
  });
  // Startup pass (partial) at t=0 -> continues after 10s -> complete at t=10s.
  await clock.advance(10_000);
  expect(times("repair")).toEqual([0, 10_000]);
  // Wake at t=15s -> 15s cooldown from t=10s -> runs at t=25s (and returns held 120s).
  await clock.advance(5_000);
  schedule.wakeRepair();
  await clock.advance(0);
  await clock.advance(9_999);
  expect(times("repair")).toEqual([0, 10_000]);
  await clock.advance(1);
  expect(times("repair")).toEqual([0, 10_000, 25_000]);
  // Wake during held 120s backoff does NOT preempt the hold.
  await clock.advance(5_000);
  schedule.wakeRepair();
  await clock.advance(114_999);
  expect(times("repair")).toEqual([0, 10_000, 25_000]);
  await clock.advance(1);
  expect(times("repair")).toEqual([0, 10_000, 25_000, 145_000]);
  // Steady-state periodic pass 10 minutes later.
  await clock.advance(10 * MINUTE_MS);
  expect(times("repair")).toEqual([
    0,
    10_000,
    25_000,
    145_000,
    145_000 + 10 * MINUTE_MS,
  ]);
  await schedule[Symbol.asyncDispose]();
});
