import { expect, test } from "bun:test";
import { failed, ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { readJob } from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { writeWorld, type TargetWrite } from "../../core/world-operations.ts";
import type { WorldReader } from "../../core/world-reader.ts";
import { ACTIVE_INTERVAL_MS } from "../../core/world-refresh.ts";
import {
  ACTIVE_JOB,
  reconciliationHandler,
  SWEEP_JOB,
  SWEEP_MS,
} from "../../core/world-scheduling.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const REPOSITORY = "example/widgets";
const PARTITION = repositoryPartition(REPOSITORY);
const START = 1_800_000_000_000;

function fixture() {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  const ports = fakePorts(START);
  const metrics: number[] = [];
  const wired = {
    ...ports,
    storage: createStorage(sqlite.db, sqlite),
    observability: {
      ...ports.observability,
      metric: (
        _context: UnitContext,
        sample: { name: string; value: number },
      ) => {
        if (sample.name === "hub.world.drift") metrics.push(sample.value);
        return ok(undefined);
      },
    },
  };
  const context = (signal = new AbortController().signal) => ({
    unit: "test",
    deadlineAt: ports.clock.now() + 60_000,
    signal,
  });
  const put = (writes: readonly TargetWrite[]) =>
    wired.storage.run(context(), PARTITION, writeWorld, {
      writes,
      applied: [],
      now: ports.clock.now(),
      read: null,
    });
  return { ports: wired, context, metrics, put, close: () => sqlite.close() };
}

function pull(number: number, draft: boolean, version = START): TargetWrite {
  return {
    target: `pull:${String(number).padStart(3, "0")}`,
    kind: "pull",
    open: { value: true, version },
    facts: [{ fact: "draft", value: draft, version }],
  };
}

const setup = {
  github: true,
  queues: [],
  repositories: () => ok([REPOSITORY]),
};

test("a stopped sweep resumes at its last successful target across 50-target chunks", async () => {
  const { close, context, metrics, ports, put } = fixture();
  try {
    const targets = Array.from({ length: 100 }, (_, index) =>
      pull(index + 1, false),
    );
    expect((await put(targets)).ok).toBe(true);
    const reads: string[] = [];
    const halt = new AbortController();
    const reader: WorldReader = {
      read: async (_context, input) => {
        reads.push(input.target);
        expect(input.active).toBe(false);
        if (input.target === "pull:007" && !halt.signal.aborted) halt.abort();
        const write = targets.find((target) => target.target === input.target);
        return ok({
          writes: [write ?? { target: input.target, kind: "repo", facts: [] }],
          notModified: true,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = reconciliationHandler(ports, reader, setup, false);
    const run = { job: SWEEP_JOB, dueAt: START };
    const interrupted = await handler(context(halt.signal), run);
    expect(interrupted.ok ? null : interrupted.failure.code).toBe("aborted");
    expect(reads).toEqual([
      "repo",
      ...targets.slice(0, 7).map(({ target }) => target),
    ]);

    ports.advance(30_000);
    const first = await handler(context(), run);
    expect(first.ok).toBe(true);
    expect(reads.slice(8)).toEqual(
      targets.slice(6, 56).map(({ target }) => target),
    );
    expect((await handler(context(), run)).ok).toBe(true);
    expect(reads.slice(58)).toEqual(
      targets.slice(56).map(({ target }) => target),
    );
    expect(metrics).toEqual([]);
    const done = await ports.storage.run(
      context(),
      DIRECTORY_PARTITION,
      readJob,
      { job: SWEEP_JOB },
    );
    expect(done.ok && done.value?.finishedAt).toBe(START + 30_000);
  } finally {
    close();
  }
});

test("dropped active and inactive changes are found on their own cadence and count as drift", async () => {
  const { close, context, metrics, ports, put } = fixture();
  try {
    expect(
      (
        await put([
          { ...pull(1, false), driveLabel: { value: true, version: START } },
          pull(2, false),
        ])
      ).ok,
    ).toBe(true);
    let activeDraft = false;
    let inactiveDraft = false;
    const readers: string[] = [];
    const reader: WorldReader = {
      read: async (_context, input) => {
        readers.push(input.target);
        if (input.kind === "repo")
          return ok({
            writes: [{ target: input.target, kind: "repo", facts: [] }],
            notModified: true,
          });
        const draft = input.active ? activeDraft : inactiveDraft;
        return ok({
          writes: [pull(input.active ? 1 : 2, draft, ports.clock.now())],
          notModified: !draft,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const active = reconciliationHandler(ports, reader, setup, true);
    const sweep = reconciliationHandler(ports, reader, setup, false);
    const current = (job: string) => ({ job, dueAt: ports.clock.now() });
    expect((await active(context(), current(ACTIVE_JOB))).ok).toBe(true);
    expect((await sweep(context(), current(SWEEP_JOB))).ok).toBe(true);
    expect(readers).toEqual(["pull:001", "repo", "pull:002"]);
    expect(metrics).toEqual([]);

    activeDraft = true;
    inactiveDraft = true;
    ports.advance(ACTIVE_INTERVAL_MS - 1);
    expect((await active(context(), current(ACTIVE_JOB))).ok).toBe(true);
    expect((await sweep(context(), current(SWEEP_JOB))).ok).toBe(true);
    expect(readers).toHaveLength(3);
    ports.advance(1);
    expect((await active(context(), current(ACTIVE_JOB))).ok).toBe(true);
    expect(readers.at(-1)).toBe("pull:001");
    expect(metrics).toEqual([1]);

    ports.advance(SWEEP_MS - ACTIVE_INTERVAL_MS);
    expect((await sweep(context(), current(SWEEP_JOB))).ok).toBe(true);
    expect(readers.slice(-2)).toEqual(["repo", "pull:002"]);
    expect(metrics).toEqual([1, 1]);
  } finally {
    close();
  }
});

test("an unreachable target leaves the sweep stale while later targets are read", async () => {
  const { close, context, metrics, ports, put } = fixture();
  try {
    expect((await put([pull(1, false), pull(2, false)])).ok).toBe(true);
    const reader: WorldReader = {
      read: async (_context, input) => {
        if (input.target === "pull:001")
          return failed("unreachable", "the fixture refused one target");
        return ok({
          writes: [
            input.kind === "repo"
              ? { target: input.target, kind: "repo", facts: [] }
              : pull(2, true, START + 1),
          ],
          notModified: input.kind === "repo",
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = reconciliationHandler(ports, reader, setup, false);
    const result = await handler(context(), { job: SWEEP_JOB, dueAt: START });
    expect(result.ok ? null : result.failure.code).toBe("stale");
    expect(metrics).toEqual([1]);
    const held = await ports.storage.run(
      context(),
      DIRECTORY_PARTITION,
      readJob,
      { job: SWEEP_JOB },
    );
    expect(held.ok && held.value?.finishedAt).toBeNull();
  } finally {
    close();
  }
});
