import {
  mergeabilityViews,
  watchBaseMergeability,
} from "../base-mergeability.ts";
import { expect, test } from "bun:test";
import {
  createScriptedClock,
  type ScriptedClock,
} from "../../core/__tests__/scripted-clock.ts";
import { type ConfiguredSource, configuredSource } from "../bound-scope.ts";
import type { ScanResult } from "../inventory-scan.ts";
import type { ListingResult } from "../issue-listing.ts";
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
    list?: (clock: ScriptedClock) => ListingResult;
    sources?: ConfiguredSource[];
    confirm?: (scanBoundaryId: string) => Promise<void>;
  } = {},
) {
  const clock = createScriptedClock();
  const startedAtMs = clock.monotonicMs();
  const asked: [what: string, atMs: number][] = [];
  const note = (what: string) =>
    asked.push([what, clock.monotonicMs() - startedAtMs]);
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
      async confirmMissing({ scanBoundaryId }: { scanBoundaryId: string }) {
        note(`confirm ${scanBoundaryId}`);
        await parts.confirm?.(scanBoundaryId);
      },
    },
    lister: {
      async list(repositoryId: string) {
        note(`list ${repositoryId}`);
        return parts.list?.(clock) ?? { read: 0, holdUntilAtMs: null };
      },
    },
    recover: () => Promise.resolve(),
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

test("connectors' scans are asked about one at a time, the last of each scope", async () => {
  const held = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let asked = 0;
  const { clock, schedule, times } = await open({
    confirm: () => held[asked++]?.promise ?? Promise.resolve(),
  });
  const list = (scanBoundaryId: string, namespace: string) =>
    schedule.confirmMissing({
      partition: "tracker:linear",
      scope: { kind: "issues", namespace },
      scanBoundaryId,
      grantRevision: 1,
      pages: 1,
    });
  for (const id of ["first", "second", "third"]) list(id, "team");
  list("other", "support");
  const done = async () => {
    await clock.advance(0);
    return ["first", "second", "third", "other"].filter(
      (id) => times(`confirm ${id}`).length > 0,
    );
  };
  expect(await done()).toEqual(["first"]);
  held[0]?.resolve();
  expect(await done()).toEqual(["first", "third"]);
  held[1]?.resolve();
  expect(await done()).toEqual(["first", "third", "other"]);
  // The next one starts again after a rest.
  list("second", "team");
  expect(await done()).toHaveLength(4);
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

test("the open issues of each repository are listed every five minutes", async () => {
  const { clock, schedule, times } = await open();
  await clock.advance(10 * MINUTE_MS);
  const at = [0, 5 * MINUTE_MS, 10 * MINUTE_MS];
  expect(times("list busy")).toEqual(at);
  expect(times("list quiet")).toEqual(at);
  await schedule[Symbol.asyncDispose]();
});

test("a listing that stopped waits for the hold its source named, for an hour at most", async () => {
  for (const [held, next] of [
    [1, 5],
    [20, 20],
    [600, 60],
  ] as const) {
    const { clock, schedule, times } = await open({
      list: ({ wallMs }) => ({
        read: 0,
        holdUntilAtMs: wallMs() + held * MINUTE_MS,
      }),
    });
    await clock.advance(next * MINUTE_MS);
    expect(times("list busy")).toEqual([0, next * MINUTE_MS]);
    await schedule[Symbol.asyncDispose]();
  }
});

test("a mergeability read refused before sending is not recorded as asked", async () => {
  const clock = createScriptedClock();
  const controller = new AbortController();
  let recorded: { askedAt: number | undefined; sent: boolean } | undefined;
  const watching = watchBaseMergeability(
    {
      clock,
      views: mergeabilityViews(),
      storage: {
        reconcilePublishedBaseMoves: () => ({ ok: true, changed: false }),
        captureMergeability: (partition) => [
          { partition, target: "7", number: 7, watermark: 1, due: true },
        ],
        recordMergeability: (_partition, _batch, askedAt, sent) => {
          recorded = { askedAt, sent: sent ?? true };
          return { ok: true, changed: false };
        },
      },
      reader: {
        async readMergeability() {
          return {
            ok: false,
            failure: {
              code: "budget-exhausted",
              holdUntilAtMs: null,
              sent: false,
            },
          };
        },
      },
      onDefect: (defect) => {
        throw new Error(JSON.stringify(defect));
      },
    },
    [{ partition: "0", repositoryId: "1", bound: () => true }],
    controller.signal,
  );
  try {
    await clock.advance(60_000);
    expect(recorded).toEqual({ askedAt: clock.wallMs(), sent: false });
  } finally {
    controller.abort();
    await watching;
  }
});

test("nine busy repositories share one governed query per owner slot", async () => {
  const clock = createScriptedClock();
  const controller = new AbortController();
  const repositories = Array.from({ length: 9 }, (_, i) => ({
    partition: String(i),
    repositoryId: String(i),
    bound: () => true,
  }));
  const counts: number[] = [];
  let due = false;
  const watching = watchBaseMergeability(
    {
      clock,
      views: mergeabilityViews(),
      storage: {
        reconcilePublishedBaseMoves: () => ({ ok: true, changed: false }),
        captureMergeability: (partition) =>
          Array.from({ length: 20 }, (_, i) => ({
            partition,
            target: String(i),
            number: i + 1,
            watermark: 1,
            due,
          })),
        recordMergeability: () => ({ ok: true, changed: false }),
      },
      reader: {
        async readMergeability(requests) {
          counts.push(
            requests.reduce((sum, { numbers }) => sum + numbers.length, 0),
          );
          return {
            ok: true,
            value: requests.map(({ numbers }) => numbers.map(() => null)),
          };
        },
      },
      onDefect: (defect) => {
        throw new Error(JSON.stringify(defect));
      },
    },
    repositories,
    controller.signal,
  );
  try {
    await clock.advance(0);
    expect(counts).toEqual([]);
    due = true;
    await clock.advance(59_999);
    expect(counts).toEqual([]);
    await clock.advance(1);
    expect(counts).toEqual([180]);
    await clock.advance(59 * 60_000);
    expect(counts).toEqual(Array(60).fill(180));
  } finally {
    controller.abort();
    await watching;
  }
});

test("a source is as old as its last listing that came through", async () => {
  let short = false;
  const { clock, schedule } = await open({
    sources: [BUSY],
    list: () => ({ read: 0, holdUntilAtMs: null, ...(short ? { short } : {}) }),
  });
  const first = schedule.readAt(BUSY);
  expect(first).toBe(clock.wallMs());
  short = true;
  await clock.advance(5 * MINUTE_MS);
  expect(schedule.short()).toEqual([BUSY]);
  expect(schedule.readAt(BUSY)).toBe(first);
  short = false;
  await clock.advance(5 * MINUTE_MS);
  expect(schedule.readAt(BUSY)).toBe(clock.wallMs());
  await schedule[Symbol.asyncDispose]();
});

test("a listing that fails outright leaves its source short, like a refused one", async () => {
  let fault = false;
  const { clock, schedule } = await open({
    sources: [BUSY],
    list: () => {
      if (fault) throw new Error("the listing broke");
      return { read: 0, holdUntilAtMs: null };
    },
  });
  const first = schedule.readAt(BUSY);
  expect(schedule.short()).toEqual([]);
  fault = true;
  await clock.advance(5 * MINUTE_MS);
  expect(schedule.short()).toEqual([BUSY]);
  expect(schedule.readAt(BUSY)).toBe(first);
  fault = false;
  await clock.advance(5 * MINUTE_MS);
  expect(schedule.short()).toEqual([]);
  await schedule[Symbol.asyncDispose]();
});

test("a tracker nothing lists is as old as its last whole scan", async () => {
  const TEAM = configuredSource({
    kind: "tracker",
    trackerInstanceId: "other.instance",
    trackerNamespace: "team",
  });
  let result: ScanResult = { kind: "refused", code: "busy" };
  const { clock, schedule } = await open({
    sources: [TEAM],
    scan: async () => result,
  });
  expect(schedule.readAt(TEAM)).toBeUndefined();
  expect(schedule.short()).toEqual([TEAM]);
  result = COMPLETED;
  await clock.advance(5 * MINUTE_MS);
  const read = schedule.readAt(TEAM);
  expect(read).toBe(clock.wallMs());
  expect(schedule.short()).toEqual([]);
  // A later scan that fails makes it short again, and its age stands still.
  result = { kind: "interrupted", reason: "incomplete-read" };
  await clock.advance(60 * MINUTE_MS);
  expect(schedule.short()).toEqual([TEAM]);
  expect(schedule.readAt(TEAM)).toBe(read);
  result = COMPLETED;
  await clock.advance(5 * MINUTE_MS);
  expect(schedule.short()).toEqual([]);
  await schedule[Symbol.asyncDispose]();
});
