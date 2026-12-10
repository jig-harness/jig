import { expect, test } from "bun:test";
import { failed, ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import type { HubEvent } from "../../core/observability.ts";
import { readJob } from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { MARKED_JOB, markedHandler } from "../../core/world-marked.ts";
import {
  listTargets,
  readWorldTargets,
  writeWorld,
  type TargetWrite,
} from "../../core/world-operations.ts";
import { worldReader, type WorldReader } from "../../core/world-reader.ts";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
import {
  ACTIVE_JOB,
  reconciliationHandler,
  SWEEP_JOB,
  SWEEP_MS,
} from "../../core/world-scheduling.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const REPOSITORY = "example/widgets";
const OTHER = "example/gadgets";

function fixture() {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const base = fakePorts(START);
  const events: HubEvent[] = [];
  const ports = {
    ...base,
    storage: createStorage(opened.value.db, opened.value),
    observability: {
      ...base.observability,
      event: (_context: UnitContext, event: HubEvent) => {
        events.push(event);
        return ok(undefined);
      },
    },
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
  const job = async (name: string) => {
    const held = await ports.storage.run(
      context(),
      DIRECTORY_PARTITION,
      readJob,
      { job: name },
    );
    if (!held.ok) throw new Error(held.failure.reason);
    return held.value;
  };
  return {
    ports,
    events,
    context,
    put,
    job,
    close: () => opened.value.close(),
  };
}

function pull(number: number, extra: Partial<TargetWrite> = {}): TargetWrite {
  return {
    target: `pull:${number}`,
    kind: "pull",
    open: { value: true, version: START },
    facts: [{ fact: "draft", value: false, version: START }],
    ...extra,
  };
}

const repoWrite = (target: string): TargetWrite => ({
  target,
  kind: "repo",
  facts: [],
});

/** The forge's answers for one open pull request whose reviews exceed the fact cap. */
function cappedForge(ports: ReturnType<typeof fixture>["ports"]) {
  let reads = 0;
  const forge = worldReader(
    {
      ...ports,
      outbound: {
        call: async (_unit, request) => {
          let body: unknown = [];
          if (request.path.endsWith("/pulls/1")) {
            body = {
              state: "open",
              labels: [],
              updated_at: isoFromMs(ports.clock.now()),
              draft: false,
              head: { sha: "a".repeat(40) },
            };
          } else if (request.path.includes("/check-runs?")) {
            // Once per pull read; the header is read again after the files.
            reads++;
            body = { check_runs: [] };
          } else if (request.path.includes("/reviews?")) {
            body = Array.from({ length: 500 }, (_, id) => ({
              id: id + 1,
              state: "APPROVED",
              submitted_at: isoFromMs(START),
            }));
          } else if (request.path === "/graphql") {
            body = {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: "1" },
                  },
                  closingIssuesReferences: {
                    nodes: [],
                    pageInfo: { hasNextPage: false },
                  },
                },
              },
            };
          }
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const reader: WorldReader = {
    ...NO_LINEAR_ROWS,
    ...forge,
    read: (unit, input) =>
      input.kind === "repo"
        ? Promise.resolve(
            ok({ writes: [repoWrite(input.target)], notModified: true }),
          )
        : forge.read(unit, input),
  };
  return { reader, reads: () => reads };
}

const setup = (repositories: readonly string[]) => ({
  github: true,
  queues: [],
  repositories: () => ok(repositories),
});

test("a pull request held over the fact cap does not leave the hourly sweep unfinished", async () => {
  const { close, context, events, job, ports, put } = fixture();
  try {
    expect((await put(REPOSITORY, [pull(1)])).ok).toBe(true);
    const { reader, reads } = cappedForge(ports);
    const sweep = reconciliationHandler(
      ports,
      reader,
      setup([REPOSITORY]),
      false,
    );
    const run = () =>
      sweep(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() });

    for (const hour of [0, 1, 2]) {
      ports.advance(START + hour * SWEEP_MS - ports.clock.now());
      const walkStart = ports.clock.now();
      expect(await run()).toEqual(ok(undefined));
      expect(reads()).toBe(hour + 1);
      expect((await job(SWEEP_JOB))?.finishedAt).toBe(walkStart);
      const copy = await ports.storage.run(
        context(),
        repositoryPartition(REPOSITORY),
        readWorldTargets,
        { targets: ["pull:1"] },
      );
      expect(copy).toMatchObject({
        ok: true,
        value: [
          {
            facts: {
              pullReadIncomplete: { value: expect.stringContaining("cap") },
            },
          },
        ],
      });
      // The walk is done for the hour: a later run inside it reads nothing.
      ports.advance(2_000);
      expect(await run()).toEqual(ok(undefined));
      expect(reads()).toBe(hour + 1);
    }
    expect(
      events.filter((e) => e.name === "hub.world.pull-read-held"),
    ).toHaveLength(3);
    expect(
      events.filter((e) => e.name === "hub.world.target-unreadable"),
    ).toEqual([]);
  } finally {
    close();
  }
});

test("a locked store mid-sweep yields the chunk and keeps its checkpointed progress", async () => {
  const { close, context, events, job, ports, put } = fixture();
  try {
    expect(
      (
        await put(
          REPOSITORY,
          Array.from({ length: 10 }, (_, i) => pull(i + 1)),
        )
      ).ok,
    ).toBe(true);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(input.target);
        return ok({
          writes: [
            input.kind === "repo"
              ? repoWrite(input.target)
              : pull(Number(input.target.slice(5))),
          ],
          notModified: true,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    // The second page of pulls meets a locked store once, as an answer;
    // the third meets a lock thrown from inside the step.
    const lock = new Error("database is locked");
    let listings = 0;
    const contended = {
      ...ports,
      storage: {
        ...ports.storage,
        thrownClass: (thrown: unknown) =>
          thrown === lock ? ("busy" as const) : null,
        run: (async (unit, partition, op, input) => {
          if (op === listTargets) {
            listings += 1;
            if (listings === 2)
              return failed("busy", "the fixture's store is locked");
            if (listings === 4) throw lock;
          }
          return ports.storage.run(unit, partition, op, input);
        }) as typeof ports.storage.run,
      },
    };
    const sweep = reconciliationHandler(
      contended,
      reader,
      setup([REPOSITORY]),
      false,
    );
    const run = () =>
      sweep(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() });

    expect(await run()).toEqual(ok(undefined));
    expect(reads).toEqual(["repo", "pull:1", "pull:10", "pull:2", "pull:3"]);
    const paused = await job(SWEEP_JOB);
    expect(paused?.finishedAt).toBeNull();
    expect(paused?.progress).toMatchObject({ phase: "sweep" });
    expect(events.map((e) => e.name)).toContain("hub.world.sweep-contended");

    // The yield released the job lease, so the next chunk runs at once and
    // goes on from the checkpoint without reading a pull again.
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(9);
    expect((await job(SWEEP_JOB))?.finishedAt).toBeNull();
    expect(await run()).toEqual(ok(undefined));
    expect(reads.slice(1).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `pull:${i + 1}`).sort(),
    );
    expect((await job(SWEEP_JOB))?.finishedAt).toBe(ports.clock.now());
  } finally {
    close();
  }
});

test("a marked target the forge does not find backs off while other due targets are read", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect(
      (
        await put(REPOSITORY, [
          pull(1, { mark: true }),
          pull(2, { mark: true }),
        ])
      ).ok,
    ).toBe(true);
    expect((await put(OTHER, [pull(3, { mark: true })])).ok).toBe(true);
    ports.advance(10_000);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(`${input.partition}/${input.target}`);
        if (input.target === "pull:1")
          return failed("not-found", "the forge answered 404");
        return ok({
          writes: [pull(Number(input.target.slice(5)))],
          notModified: true,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, () => ok([REPOSITORY, OTHER]));
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    const missing = `${repositoryPartition(REPOSITORY)}/pull:1`;
    const failedAt = ports.clock.now();

    expect(await run()).toEqual(ok(undefined));
    expect(reads.sort()).toEqual(
      [
        missing,
        `${repositoryPartition(REPOSITORY)}/pull:2`,
        `${repositoryPartition(OTHER)}/pull:3`,
      ].sort(),
    );
    // Not taken again when its 30-second claim lapses...
    for (const at of [31_000, 45_000, MINUTE - 1]) {
      ports.advance(failedAt + at - ports.clock.now());
      expect(await run()).toEqual(ok(undefined));
      expect(reads).toHaveLength(3);
    }
    // ...but after the first back-off, and then after twice as long.
    ports.advance(failedAt + MINUTE - ports.clock.now());
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(4);
    expect(reads.at(-1)).toBe(missing);
    const retriedAt = ports.clock.now();
    ports.advance(2 * MINUTE - 1);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(4);
    ports.advance(retriedAt + 2 * MINUTE - ports.clock.now());
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(5);
  } finally {
    close();
  }
});

test("re-validation yields before a read could overrun its 30-second chunk", async () => {
  const { close, context, job, ports, put } = fixture();
  try {
    expect(
      (
        await put(
          REPOSITORY,
          Array.from({ length: 5 }, (_, i) =>
            pull(i + 1, { driveLabel: { value: true, version: START } }),
          ),
        )
      ).ok,
    ).toBe(true);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(input.target);
        ports.advance(6_000);
        return ok({
          writes: [
            pull(Number(input.target.slice(5)), {
              driveLabel: { value: true, version: START },
            }),
          ],
          notModified: true,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const active = reconciliationHandler(
      ports,
      reader,
      setup([REPOSITORY]),
      true,
    );
    const run = () =>
      active(context(), { job: ACTIVE_JOB, dueAt: ports.clock.now() });

    const chunks: number[] = [];
    while (reads.length < 5 && chunks.length < 10) {
      const before = reads.length;
      expect(await run()).toEqual(ok(undefined));
      chunks.push(reads.length - before);
      ports.advance(2_000);
    }
    expect(reads).toEqual(["pull:1", "pull:2", "pull:3", "pull:4", "pull:5"]);
    // Two six-second reads fit one chunk with a full read's budget left.
    expect(Math.max(...chunks)).toBeLessThanOrEqual(2);
    expect(await run()).toEqual(ok(undefined));
    expect((await job(ACTIVE_JOB))?.finishedAt).not.toBeNull();
  } finally {
    close();
  }
});

test("re-validation rechecks its settlement budget after listing a target", async () => {
  const { close, context, ports, put } = fixture();
  try {
    const drive = { driveLabel: { value: true, version: START } };
    expect((await put(REPOSITORY, [pull(1, drive)])).ok).toBe(true);
    const reads: string[] = [];
    const delayed = {
      ...ports,
      storage: {
        ...ports.storage,
        run: (async (unit, partition, op, input) => {
          const result = await ports.storage.run(unit, partition, op, input);
          if (op === listTargets) ports.advance(20_000);
          return result;
        }) as typeof ports.storage.run,
      },
    };
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(input.target);
        return ok({ writes: [], notModified: true });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const active = reconciliationHandler(
      delayed,
      reader,
      setup([REPOSITORY]),
      true,
    );
    expect(
      await active(context(), { job: ACTIVE_JOB, dueAt: ports.clock.now() }),
    ).toEqual(ok(undefined));
    expect(reads).toEqual([]);
  } finally {
    close();
  }
});

test("re-validation leaves a read that ran out of its own time for the next walk, unless its lease stayed held", async () => {
  const { close, context, events, job, ports, put } = fixture();
  try {
    const drive = { driveLabel: { value: true, version: START } };
    expect((await put(REPOSITORY, [pull(1, drive), pull(2, drive)])).ok).toBe(
      true,
    );
    const reads: string[] = [];
    let release = false;
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(input.target);
        if (input.target !== "pull:1")
          return ok({ writes: [pull(2, drive)], notModified: true });
        // What `readWithin` answers when the read's own 20-second timer
        // fires: the forge port never answers this code itself, and the
        // fixture's clock does not drive that real timer.
        const ranOut = release
          ? failed("deadline-passed", "the read ran out of time", {
              primary: undefined,
              release: { code: "busy", reason: "the store was locked" },
            })
          : failed("deadline-passed", "the read ran out of time");
        return ranOut as unknown as Awaited<ReturnType<WorldReader["read"]>>;
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const active = reconciliationHandler(
      ports,
      reader,
      setup([REPOSITORY]),
      true,
    );
    const run = () =>
      active(context(), { job: ACTIVE_JOB, dueAt: ports.clock.now() });

    expect(await run()).toMatchObject({
      ok: false,
      failure: { code: "stale" },
    });
    expect(reads).toEqual(["pull:1", "pull:2"]);
    expect((await job(ACTIVE_JOB))?.finishedAt).toBe(ports.clock.now());
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "hub.world.target-unreadable",
        code: "deadline-passed",
      }),
    );

    release = true;
    ports.advance(10 * MINUTE);
    expect(await run()).toMatchObject({
      ok: false,
      failure: { code: "deadline-passed" },
    });
    expect(reads).toEqual(["pull:1", "pull:2", "pull:1"]);
  } finally {
    close();
  }
});
