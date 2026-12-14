import { expect, test } from "bun:test";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { outboundFailure } from "../../../shared/outbound/failure.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import type { HubEvent } from "../../core/observability.ts";
import {
  readJob,
  releaseInFlightRead,
  takeInFlightRead,
} from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import {
  queueTarget,
  readWorldTargets,
  writeWorld,
  type TargetWrite,
} from "../../core/world-operations.ts";
import { readWithin, withWorldReadLease } from "../../core/world-read-lease.ts";
import type { WorldReader } from "../../core/world-reader.ts";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
import {
  reconciliationHandler,
  SWEEP_JOB,
  SWEEP_MS,
} from "../../core/world-scheduling.ts";
import { processScheduling } from "../../process/scheduling.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const LARGE = "example/a";
const SMALL = "example/z";

function fixture() {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const base = fakePorts(START);
  const ports = {
    ...base,
    storage: createStorage(opened.value.db, opened.value),
  };
  const context = (): UnitContext => ({
    unit: "test",
    deadlineAt: ports.clock.now() + MINUTE,
    signal: new AbortController().signal,
  });
  const put = (repository: string, writes: readonly TargetWrite[]) =>
    ports.storage.run(context(), repositoryPartition(repository), writeWorld, {
      writes,
      applied: [],
      now: ports.clock.now(),
      read: null,
    });
  const job = () =>
    ports.storage.run(context(), DIRECTORY_PARTITION, readJob, {
      job: SWEEP_JOB,
    });
  return { ports, context, put, job, close: () => opened.value.close() };
}

function pull(target: string): TargetWrite {
  return {
    target,
    kind: "pull",
    open: { value: true, version: START },
    facts: [{ fact: "draft", value: false, version: START }],
  };
}

test("a repository with hundreds of pulls leaves time for later repositories and queues", async () => {
  const { close, context, job, ports, put } = fixture();
  try {
    const targets = Array.from(
      { length: 420 },
      (_, index) => `pull:${index + 1}`,
    );
    expect((await put(LARGE, targets.map(pull))).ok).toBe(true);
    expect((await put(SMALL, [pull("pull:1")])).ok).toBe(true);
    let wave: Promise<void> | null = null;
    let pending = 0;
    let mostPending = 0;
    const reads: string[] = [];
    // Parallel reads share one network delay as the fixture's clock advances.
    const network = async () => {
      pending += 1;
      mostPending = Math.max(mostPending, pending);
      wave ??= new Promise<void>((complete) =>
        setTimeout(() => {
          wave = null;
          ports.advance(3_000);
          complete();
        }, 0),
      );
      await wave;
      pending -= 1;
    };
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(`${input.partition}/${input.target}`);
        await network();
        return ok({
          writes: [
            input.kind === "repo"
              ? { target: input.target, kind: "repo", facts: [] }
              : pull(input.target),
          ],
          notModified: true,
        });
      },
      inventory: async () => {
        reads.push("queue:HELP");
        await network();
        return ok({ writes: [], next: null });
      },
    };
    const sweep = reconciliationHandler(
      ports,
      reader,
      {
        github: true,
        queues: ["HELP"],
        repositories: () => ok([LARGE, SMALL]),
      },
      false,
    );
    const run = () =>
      sweep(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() });

    // Model an hourly scheduler, including its delay between chunks.
    for (const period of [0, SWEEP_MS]) {
      ports.advance(START + period - ports.clock.now());
      const walkStart = ports.clock.now();
      while (ports.clock.now() < walkStart + 15 * MINUTE) {
        expect(await run()).toEqual(ok(undefined));
        const held = await job();
        if (held.ok && (held.value?.finishedAt ?? 0) >= walkStart) break;
        ports.advance(2_000);
      }
      expect(ports.clock.now() - walkStart).toBeLessThan(12 * MINUTE);
      for (const [partition, selected] of [
        [repositoryPartition(LARGE), targets],
        [repositoryPartition(SMALL), ["pull:1"]],
        [DIRECTORY_PARTITION, [queueTarget("HELP")]],
      ] as const) {
        const held = await ports.storage.run(
          context(),
          partition,
          readWorldTargets,
          { targets: selected },
        );
        expect(held.ok && held.value.length).toBe(selected.length);
        expect(
          held.ok &&
            held.value.every(
              (target) => (target.confirmedAt ?? 0) >= walkStart,
            ),
        ).toBe(true);
      }
    }
    expect(reads.indexOf("queue:HELP")).toBeLessThan(
      reads.indexOf(`repo:${LARGE}/pull:99`),
    );
    expect(reads.indexOf(`repo:${SMALL}/pull:1`)).toBeLessThan(
      reads.indexOf(`repo:${LARGE}/pull:99`),
    );
    expect(mostPending).toBeGreaterThan(1);
    expect(mostPending).toBeLessThanOrEqual(4);
  } finally {
    close();
  }
});

test("a chunk blocked only by a held read lease yields without a job failure", async () => {
  const { close, context, job, ports, put } = fixture();
  try {
    expect((await put(LARGE, [pull("pull:1")])).ok).toBe(true);
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        if (input.kind !== "repo")
          return failed("invalid", "the pull must remain held");
        ports.advance(12_000);
        return ok({
          writes: [{ target: input.target, kind: "repo", facts: [] }],
          notModified: true,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const sweep = reconciliationHandler(
      ports,
      reader,
      {
        github: true,
        queues: [],
        repositories: () => ok([LARGE]),
      },
      false,
    );
    const events: HubEvent[] = [];
    const reported = Promise.withResolvers<HubEvent>();
    const runs: Promise<Outcome<void>>[] = [];
    const scheduler = processScheduling({
      ports: {
        ...ports,
        observability: {
          ...ports.observability,
          event: (_context, event) => {
            events.push(event);
            if (event.name === "hub.job.failed") reported.resolve(event);
            return ok(undefined);
          },
        },
      },
      knownJobs: [SWEEP_JOB],
      runner: {
        run: (job, dueAt) => {
          const running = sweep(context(), { job, dueAt });
          runs.push(running);
          return running;
        },
      },
    });
    const run = async () => {
      expect((await scheduler.runSoon(context(), SWEEP_JOB)).ok).toBe(true);
      return (
        runs.pop() ?? failed("invalid", "the scheduler did not start a chunk")
      );
    };
    expect(await run()).toEqual(ok(undefined));
    const saved = await job();
    expect(saved.ok && saved.value?.finishedAt).toBeNull();
    expect(saved.ok && saved.value?.progress).not.toBeNull();
    expect(events).toEqual([]);

    expect(
      (
        await ports.storage.run(
          context(),
          repositoryPartition(LARGE),
          takeInFlightRead,
          {
            target: "pull:1",
            holder: "another-reader",
            now: ports.clock.now(),
          },
        )
      ).ok,
    ).toBe(true);
    // A lease another reader holds is transient: the chunk saves its
    // checkpoint and yields, and logs no job failure for it.
    expect(await run()).toEqual(ok(undefined));
    expect(events).toEqual([]);
    const paused = await job();
    expect(paused.ok && paused.value?.finishedAt).toBeNull();
    expect(paused.ok && paused.value?.progress).not.toBeNull();

    ports.advance(15 * MINUTE);
    expect(await run()).toMatchObject({
      ok: false,
      failure: { code: "stale", reason: expect.stringContaining(LARGE) },
    });
    expect(await reported.promise).toMatchObject({
      name: "hub.job.failed",
      code: "stale",
      fields: { reason: expect.stringContaining(LARGE) },
    });
    expect(events).toHaveLength(1);
    scheduler.stop();
  } finally {
    close();
  }
});

test("an individual read can expire and release its lease within the parent time slice", async () => {
  const { close, context, ports } = fixture();
  try {
    const target = "pull:1";
    const partition = repositoryPartition(LARGE);
    const parent = context();
    const expired = await withWorldReadLease(
      ports,
      parent,
      partition,
      target,
      (unit) =>
        readWithin(
          ports,
          unit,
          1,
          (bounded) =>
            new Promise<Outcome<void, "unreachable">>((resolve) => {
              bounded.signal.addEventListener(
                "abort",
                () => resolve(failed("unreachable", "stopped")),
                { once: true },
              );
            }),
        ),
    );
    expect(expired).toMatchObject({
      ok: false,
      failure: { code: "deadline-passed" },
    });
    expect(parent.signal.aborted).toBe(false);
    expect(
      await withWorldReadLease(ports, parent, partition, target, async () =>
        ok("confirmed"),
      ),
    ).toEqual(ok({ taken: true, value: "confirmed" }));
  } finally {
    close();
  }
});

test("a timed-out read reports a failed lease release from the actual boundaries", async () => {
  const { close, context, ports } = fixture();
  try {
    const partition = repositoryPartition(LARGE);
    const releaseFailure = {
      ...ports,
      storage: {
        ...ports.storage,
        run: (async (unit, storedPartition, op, input) => {
          if (op === releaseInFlightRead)
            return failed("busy", "the fixture's store is locked");
          return ports.storage.run(unit, storedPartition, op, input);
        }) as typeof ports.storage.run,
      },
    };
    const result = await withWorldReadLease(
      releaseFailure,
      context(),
      partition,
      "pull:1",
      (unit) =>
        readWithin(
          releaseFailure,
          unit,
          1,
          (bounded) =>
            new Promise<Outcome<void, "unreachable">>((resolve) => {
              bounded.signal.addEventListener(
                "abort",
                () => resolve(failed("unreachable", "stopped")),
                { once: true },
              );
            }),
        ),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: {
        code: "deadline-passed",
        cause: { release: { code: "busy" } },
      },
    });
  } finally {
    close();
  }
});

test("the sweep retries rate-limited pulls and queue pages after reset while other work continues", async () => {
  const { close, context, job, ports, put } = fixture();
  try {
    expect(
      (
        await put(
          LARGE,
          Array.from({ length: 10 }, (_, index) => pull(`pull:${index + 1}`)),
        )
      ).ok,
    ).toBe(true);
    expect((await put(SMALL, [pull("pull:1")])).ok).toBe(true);
    const resetAt = START + 2 * MINUTE;
    const calls: string[] = [];
    const hold = () => ({
      ok: false as const,
      failure: outboundFailure("rate-limited", "fixture reset", {
        until: resetAt,
      }),
    });
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        const label = `${input.partition}/${input.target}`;
        calls.push(label);
        if (label === `repo:${LARGE}/pull:1` && ports.clock.now() < resetAt)
          return hold();
        return ok({
          writes: [
            input.kind === "repo"
              ? { target: input.target, kind: "repo", facts: [] }
              : pull(input.target),
          ],
          notModified: true,
        });
      },
      inventory: async () => {
        calls.push("queue:HELP");
        return ports.clock.now() < resetAt
          ? hold()
          : ok({ writes: [], next: null });
      },
    };
    const handler = reconciliationHandler(
      ports,
      reader,
      {
        github: true,
        queues: ["HELP"],
        repositories: () => ok([LARGE, SMALL]),
      },
      false,
    );
    const run = () =>
      handler(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() });
    expect(await run()).toEqual(ok(undefined));
    const attempted = calls.length;
    expect(calls).toContain(`repo:${SMALL}/pull:1`);
    expect(calls).toContain(`repo:${LARGE}/pull:9`);
    ports.advance(2_000);
    expect(await run()).toEqual(ok(undefined));
    expect(calls).toHaveLength(attempted);
    const held = await job();
    expect(held.ok && held.value?.finishedAt).toBeNull();

    ports.advance(resetAt - ports.clock.now());
    expect(await run()).toEqual(ok(undefined));
    expect(calls.slice(attempted).sort()).toEqual(
      [`repo:${LARGE}/pull:1`, "queue:HELP"].sort(),
    );
    const finished = await job();
    expect(finished.ok && finished.value?.finishedAt).toBe(resetAt);
  } finally {
    close();
  }
});

test("the sweep reconciles each Linear team's queue inventory, rows inventory, and visible teams", async () => {
  const { close, context, ports } = fixture();
  try {
    const order: string[] = [];
    const reader: WorldReader = {
      read: async () => ok({ writes: [], notModified: true }),
      inventory: async (_unit, team) => {
        order.push(`inventory:${team}`);
        return ok({ writes: [], next: null });
      },
      rows: async (_unit, team) => {
        order.push(`rows:${team}`);
        return ok({ writes: [], next: null });
      },
      states: async (_unit, team) => {
        order.push(`states:${team}`);
        return ok({ Todo: "unstarted" });
      },
      teams: async () => {
        order.push("teams");
        return ok(["team-eng"]);
      },
    };
    const handler = reconciliationHandler(
      ports,
      reader,
      { github: false, queues: ["ENG"], repositories: () => ok([]) },
      false,
    );
    expect(
      await handler(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() }),
    ).toEqual(ok(undefined));
    expect(order).toContain("inventory:ENG");
    expect(order).toContain("rows:ENG");
    expect(order).toContain("states:ENG");
    expect(order).toContain("teams");
    expect(order.indexOf("inventory:ENG")).toBeLessThan(
      order.indexOf("rows:ENG"),
    );
  } finally {
    close();
  }
});
