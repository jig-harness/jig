import { expect, test } from "bun:test";
import { isoFromMs } from "../../../shared/time.ts";
import { failed, ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
  writeReport,
} from "../../core/host-operations.ts";
import { readJob } from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import {
  completeDueRead,
  queueTarget,
  readWorldTargets,
  takeDueRead,
  writeWorld,
  type TargetWrite,
} from "../../core/world-operations.ts";
import { stepWorldInventory } from "../../core/world-inventory.ts";
import { withWorldReadLease } from "../../core/world-read-lease.ts";
import { MARKED_JOB, markedHandler } from "../../core/world-marked.ts";
import { worldReader, type WorldReader } from "../../core/world-reader.ts";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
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
        if (sample.name === "hub_world_drift") metrics.push(sample.value);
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

test("a stopped sweep resumes at its last completed pull batch", async () => {
  const { close, context, metrics, ports, put } = fixture();
  try {
    const targets = Array.from({ length: 220 }, (_, index) =>
      pull(index + 1, false),
    );
    expect((await put(targets)).ok).toBe(true);
    const reads: string[] = [];
    const halt = new AbortController();
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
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
      ...targets.slice(0, 8).map(({ target }) => target),
    ]);

    ports.advance(30_000);
    const first = await handler(context(), run);
    expect(first.ok).toBe(true);
    expect(reads.at(9)).toBe("pull:005");
    expect(reads).not.toContain("pull:220");
    expect((await handler(context(), run)).ok).toBe(true);
    expect(reads.slice(9)).toEqual(
      targets.slice(4).map(({ target }) => target),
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
      ...NO_LINEAR_ROWS,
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

test("the sweep re-reads a merged pull request the copy still holds, one whose merge webhook was lost among them, so its copy stays inside its bound, and neither a closed unmerged one nor the active re-validation does", async () => {
  const { close, context, ports, put } = fixture();
  try {
    const merged: TargetWrite = {
      ...pull(2, false),
      open: { value: false, version: START },
      facts: [{ fact: "merged", value: true, version: START }],
    };
    // Closed and never merged: nothing a host reads.
    const unmerged: TargetWrite = {
      ...pull(3, false),
      open: { value: false, version: START },
      facts: [
        { fact: "merged", value: false, version: START },
        { fact: "mergedAt", value: null, version: START },
      ],
    };
    // Merged while its merge webhook was lost: the copy keeps `merged: false`
    // from when it was open, and the merge listing wrote its merge time.
    const lost: TargetWrite = {
      ...pull(4, false),
      open: { value: false, version: START + 1 },
      facts: [
        { fact: "merged", value: false, version: START - 1 },
        { fact: "mergedAt", value: isoFromMs(START), version: START + 1 },
      ],
    };
    expect((await put([pull(1, false), merged, unmerged, lost])).ok).toBe(true);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_context, input) => {
        reads.push(input.target);
        const write =
          input.kind === "repo"
            ? { target: input.target, kind: "repo" as const, facts: [] }
            : ([merged, lost].find((one) => one.target === input.target) ??
              pull(1, false));
        return ok({ writes: [write], notModified: true });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const sweep = reconciliationHandler(ports, reader, setup, false);
    const active = reconciliationHandler(ports, reader, setup, true);
    expect((await sweep(context(), { job: SWEEP_JOB, dueAt: START })).ok).toBe(
      true,
    );
    expect(reads).toEqual(["repo", "pull:001", "pull:002", "pull:004"]);
    expect(
      (await active(context(), { job: ACTIVE_JOB, dueAt: START })).ok,
    ).toBe(true);
    expect(reads).toHaveLength(4);
  } finally {
    close();
  }
});

test("an unreachable target leaves the sweep stale while later targets are read, and the walk still finishes for the hour", async () => {
  const { close, context, metrics, ports, put } = fixture();
  try {
    expect((await put([pull(1, false), pull(2, false)])).ok).toBe(true);
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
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
    expect(held.ok && held.value?.finishedAt).toBe(START);
    ports.advance(2_000);
    expect(
      await handler(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() }),
    ).toEqual(ok(undefined));
  } finally {
    close();
  }
});

async function enroll(
  f: ReturnType<typeof fixture>,
  host: string,
  code: string,
) {
  const { ports, context } = f;
  const scope = { repositories: [REPOSITORY], queues: [] };
  const request = {
    ...scope,
    name: host,
    user: host,
    machineId: host,
    version: "0.1.0",
    releaseAt: START,
    publicKey: "test-key",
  };
  const expiresAt = START + SWEEP_MS;
  const at = ports.clock.now();
  const grant = `grant-${host}`;
  expect(
    (
      await ports.storage.run(context(), DIRECTORY_PARTITION, openJoin, {
        code,
        request,
        expiresAt,
        pollHash: host,
        address: "127.0.0.1",
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await ports.storage.run(context(), DIRECTORY_PARTITION, approveJoin, {
        code,
        now: at,
        actor: "admin",
        grant,
        refused: false,
        scope,
        fingerprint: host,
      })
    ).ok,
  ).toBe(true);
  expect(
    await ports.storage.run(context(), DIRECTORY_PARTITION, redeemJoin, {
      code,
      now: at,
      grant,
      host,
      request,
      scope,
      credentialHash: host,
      watchHash: `${host}-watch`,
      expiresAt,
    }),
  ).toEqual(ok(true));
}

test("active reconciliation uses the current running ledger regardless of the last report's age", async () => {
  const f = fixture();
  const { close, context, ports } = f;
  try {
    await enroll(f, "first", "ABCD2345");
    await enroll(f, "second", "ABCD2346");
    const report = async (
      host: string,
      incarnation: string,
      states: readonly [number, number, "running" | "stopped"][],
    ) =>
      expect(
        (
          await ports.storage.run(context(), hostPartition(host), writeReport, {
            incarnation,
            now: ports.clock.now(),
            records: states.map(([pull, generation, state], index) => ({
              repository: REPOSITORY,
              kind: "drive-ledger",
              key: String(pull),
              generation,
              revision: index + 1,
              body: { driver: { state } },
            })),
          })
        ).ok,
      ).toBe(true);

    await report("first", "first-v1", [
      [1, 1, "running"],
      [2, 1, "running"],
    ]);
    ports.advance(3 * ACTIVE_INTERVAL_MS);
    await report("second", "second-v1", [[2, 2, "stopped"]]);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_context, input) => {
        reads.push(input.target);
        expect(input.active).toBe(true);
        return ok({
          writes: [{ target: input.target, kind: "pull", facts: [] }],
          notModified: true,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = reconciliationHandler(ports, reader, setup, true);
    expect(
      (await handler(context(), { job: ACTIVE_JOB, dueAt: ports.clock.now() }))
        .ok,
    ).toBe(true);
    expect(reads).toEqual(["pull:1"]);

    // First host replaces its report incarnation, retiring pull 1's only live ledger.
    ports.advance(ACTIVE_INTERVAL_MS);
    await report("first", "first-v2", [[2, 1, "running"]]);
    expect(
      (await handler(context(), { job: ACTIVE_JOB, dueAt: ports.clock.now() }))
        .ok,
    ).toBe(true);
    expect(reads).toEqual(["pull:1"]);
  } finally {
    close();
  }
});

test("a host read-through resumes a sweep's inventory without repeating a page", async () => {
  const { close, context, ports } = fixture();
  try {
    const seen: (string | null)[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async () => ok({ writes: [], notModified: true }),
      inventory: async (_context, _team, cursor) => {
        seen.push(cursor);
        if (cursor === null) ports.advance(12_000);
        return ok({ writes: [], next: cursor === null ? "page-2" : null });
      },
    };
    const handler = reconciliationHandler(
      ports,
      reader,
      { ...setup, github: false, queues: ["ENG"] },
      false,
    );
    const run = { job: SWEEP_JOB, dueAt: START };
    expect((await handler(context(), run)).ok).toBe(true);
    expect(seen).toEqual([null]);

    ports.advance(1);
    const taken = await withWorldReadLease(
      ports,
      context(),
      DIRECTORY_PARTITION,
      queueTarget("ENG"),
      (unit) => stepWorldInventory(ports, reader, unit, "ENG"),
    );
    expect(taken).toEqual(ok({ taken: true, value: { done: true } }));
    expect((await handler(context(), run)).ok).toBe(true);
    expect(seen).toEqual([null, "page-2"]);
  } finally {
    close();
  }
});

test("a marked read that fails stays due, and is taken again once its claim lapses", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    ports.advance(10_000);
    let refuse = true;
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_context, input) => {
        reads.push(input.target);
        if (refuse) return failed("unreachable", "the fixture refused a read");
        return ok({ writes: [pull(1, false)], notModified: true });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, () => ok([REPOSITORY]));
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    await run();
    expect(reads).toEqual(["pull:001"]);
    // The failed read's claim holds the mark until it lapses.
    ports.advance(1_000);
    await run();
    expect(reads).toEqual(["pull:001"]);
    ports.advance(30_000);
    refuse = false;
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toEqual(["pull:001", "pull:001"]);
    // A read that succeeded completes its mark.
    ports.advance(60_000);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(2);
  } finally {
    close();
  }
});

test.each(["facts", "threads"])(
  "a pull over its %s cap waits for a new mark",
  async (cap) => {
    const { close, context, ports, put } = fixture();
    try {
      let capped = true;
      let reads = 0;
      let pages = 0;
      const forge = worldReader(
        {
          ...ports,
          outbound: {
            call: async (_unit, request) => {
              let body: unknown = [];
              if (request.path.endsWith("/pulls/1")) {
                body = {
                  state: "open",
                  labels: [{ name: "drive" }],
                  updated_at: isoFromMs(capped ? START : ports.clock.now()),
                  draft: false,
                  head: { sha: "a".repeat(40) },
                };
              } else if (request.path.includes("/check-runs?")) {
                // Once per pull read; the header is read again after the files.
                reads++;
                body = { check_runs: [] };
              } else if (
                request.path.includes("/reviews?") &&
                cap === "facts" &&
                capped
              ) {
                body = Array.from({ length: 500 }, (_, id) => ({
                  id: id + 1,
                  state: "APPROVED",
                  submitted_at: isoFromMs(START),
                }));
              } else if (request.path === "/graphql") {
                const more = cap === "threads" && capped;
                body = {
                  repository: {
                    pullRequest: {
                      reviewThreads: {
                        nodes: [],
                        pageInfo: {
                          hasNextPage: more,
                          endCursor: String(++pages),
                        },
                      },
                      closingIssuesReferences: {
                        nodes: [],
                        pageInfo: { hasNextPage: false },
                      },
                    },
                  },
                };
              }
              return ok({ body, status: 200, notModified: true });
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
            ? Promise.resolve(ok({ writes: [], notModified: true }))
            : forge.read(unit, input),
      };
      const handler = markedHandler(ports, reader, setup.repositories);
      const run = () =>
        handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
      const target = "pull:1";
      const mark = () =>
        put([
          {
            ...pull(1, true, START + 1),
            target,
            mark: true,
            driveLabel: { value: true, version: START },
          },
        ]);
      const readCopy = () =>
        ports.storage.run(context(), PARTITION, readWorldTargets, {
          targets: [target],
        });
      expect((await mark()).ok).toBe(true);
      ports.advance(10_000);
      expect(await run()).toEqual(ok(undefined));
      expect(reads).toBe(1);
      expect(await readCopy()).toMatchObject({
        ok: true,
        value: [
          {
            facts: {
              pullReadIncomplete: { value: expect.stringContaining("cap") },
            },
          },
        ],
      });
      ports.advance(120_000);
      expect(await run()).toEqual(ok(undefined));
      expect(reads).toBe(1);
      const active = reconciliationHandler(ports, reader, setup, true);
      expect(
        (await active(context(), { job: ACTIVE_JOB, dueAt: ports.clock.now() }))
          .ok,
      ).toBe(true);
      expect(reads).toBe(1);
      capped = false;
      if (cap === "facts") {
        expect((await mark()).ok).toBe(true);
        ports.advance(10_000);
        expect(await run()).toEqual(ok(undefined));
      } else {
        const sweep = reconciliationHandler(ports, reader, setup, false);
        expect(
          (await sweep(context(), { job: SWEEP_JOB, dueAt: ports.clock.now() }))
            .ok,
        ).toBe(true);
      }
      expect(reads).toBe(2);
      expect(await readCopy()).toMatchObject({
        ok: true,
        value: [{ facts: { pullReadIncomplete: { value: false } } }],
      });
    } finally {
      close();
    }
  },
);

test("marked upstream timeouts back off per target", async () => {
  const { close, context, ports, put } = fixture();
  try {
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (context, input) => {
        reads.push(input.target);
        expect(context.deadlineAt - ports.clock.now()).toBe(25_000);
        ports.advance(25_000);
        return reads.length <= 2
          ? failed("unreachable", "the upstream request timed out")
          : ok({ writes: [pull(1, false)], notModified: false });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, setup.repositories);
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    ports.advance(10_000);
    expect(await run()).toEqual(ok(undefined));
    ports.advance(59_999);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(1);
    ports.advance(1);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(2);
    ports.advance(119_999);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(2);
    ports.advance(1);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(3);
  } finally {
    close();
  }
});

test("a marked read the forge rate-limited defers to its reset, then backs off exponentially without one", async () => {
  const { close, context, ports, put } = fixture();
  try {
    const events: Array<{ name: string; code?: string; fields?: unknown }> = [];
    const observed = {
      ...ports,
      observability: {
        ...ports.observability,
        event: (unit: UnitContext, event: (typeof events)[number]) => {
          events.push(event);
          return ports.observability.event(unit, event as never);
        },
      },
    } as typeof ports;
    const until = START + 310_000;
    let reset: number | undefined = until;
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async () =>
        reset === undefined
          ? failed("rate-limited", "the fixture held its quota")
          : {
              ok: false,
              failure: {
                code: "rate-limited",
                reason: "the fixture held its quota",
                until: reset,
              },
            },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(observed, reader, () => ok([REPOSITORY]));
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    const due = async () => {
      const held = await ports.storage.run(
        context(),
        PARTITION,
        readWorldTargets,
        { targets: ["pull:001"] },
      );
      return held.ok ? (held.value[0]?.readDueAt ?? null) : "unreadable";
    };

    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    ports.advance(10_000);
    expect(await run()).toEqual(ok(undefined));
    expect(await due()).toBe(until);
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "hub.world.marked-read-failed",
        code: "rate-limited",
        fields: expect.objectContaining({ retryBudgetExpired: false }),
      }),
    );
    // The next due time is the reset, not the 30 s claim's expiry.
    ports.advance(until - ports.clock.now());
    expect(
      await ports.storage.run(context(), PARTITION, takeDueRead, {
        now: until - 1,
      }),
    ).toEqual(ok(null));
    expect(
      await ports.storage.run(context(), PARTITION, takeDueRead, {
        now: until,
        recoverAt: until + 30_000,
      }),
    ).toEqual(ok({ target: "pull:001", kind: "pull" }));

    // Without a reset time, the failure backs off like a timeout.
    reset = undefined;
    ports.advance(30_000);
    expect(await run()).toEqual(ok(undefined));
    expect(await due()).toBe(until + 90_000);
    expect(
      await ports.storage.run(context(), PARTITION, takeDueRead, {
        now: until + 89_999,
      }),
    ).toEqual(ok(null));
    expect(
      await ports.storage.run(context(), PARTITION, takeDueRead, {
        now: until + 90_000,
      }),
    ).toEqual(ok({ target: "pull:001", kind: "pull" }));
  } finally {
    close();
  }
});

test.each([310_000, undefined])(
  "a rate limit with reset offset %s defers a target marked during its read",
  async (resetOffset) => {
    const { close, context, ports, put } = fixture();
    try {
      const until = resetOffset === undefined ? undefined : START + resetOffset;
      const nextDue = until ?? START + 70_000;
      let marked = false;
      const reader: WorldReader = {
        ...NO_LINEAR_ROWS,
        read: async () => {
          // A comment delivery marks the target while the hub reads it.
          if (!marked) {
            marked = true;
            expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(
              true,
            );
          }
          return {
            ok: false,
            failure: {
              code: "rate-limited",
              reason: "the fixture held its quota",
              ...(until === undefined ? {} : { until }),
            },
          };
        },
        inventory: async () => ok({ writes: [], next: null }),
      };
      const handler = markedHandler(ports, reader, () => ok([REPOSITORY]));
      expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
      ports.advance(10_000);
      expect(
        await handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() }),
      ).toEqual(ok(undefined));
      const due = async () => {
        const held = await ports.storage.run(
          context(),
          PARTITION,
          readWorldTargets,
          { targets: ["pull:001"] },
        );
        return held.ok ? (held.value[0]?.readDueAt ?? null) : "unreadable";
      };
      // The delivery's mark does not leave the read at its claim's expiry.
      expect(await due()).toBe(nextDue);
      ports.advance(nextDue - ports.clock.now());
      expect(
        await ports.storage.run(context(), PARTITION, takeDueRead, {
          now: nextDue,
        }),
      ).toEqual(ok({ target: "pull:001", kind: "pull" }));
    } finally {
      close();
    }
  },
);

test("a late reset leaves a newer marked read claim in place", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    ports.advance(10_000);
    const claim = (now: number, recoverAt: number) =>
      ports.storage.run(context(), PARTITION, takeDueRead, { now, recoverAt });
    const firstExpiry = ports.clock.now() + 30_000;
    const secondExpiry = firstExpiry + 30_000;
    const target = "pull:001";
    expect(await claim(ports.clock.now(), firstExpiry)).toEqual(
      ok({ target, kind: "pull" }),
    );
    ports.advance(30_000);
    expect(await claim(firstExpiry, secondExpiry)).toEqual(
      ok({ target, kind: "pull" }),
    );
    expect(
      await ports.storage.run(context(), PARTITION, completeDueRead, {
        target,
        recoverAt: firstExpiry,
        notBefore: secondExpiry + 300_000,
      }),
    ).toEqual(ok({ completed: false }));
    expect(
      await ports.storage.run(context(), PARTITION, completeDueRead, {
        target,
        recoverAt: secondExpiry,
      }),
    ).toEqual(ok({ completed: true }));
  } finally {
    close();
  }
});

test("a burst of slow marked reads yields before the job deadline and resumes", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect(
      (
        await put(
          [1, 2, 3].map((number) => ({ ...pull(number, false), mark: true })),
        )
      ).ok,
    ).toBe(true);
    ports.advance(10_000);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (unit, input) => {
        reads.push(input.target);
        ports.advance(unit.deadlineAt - ports.clock.now());
        return failed("unreachable", "the upstream request timed out");
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, setup.repositories);
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toEqual(["pull:001"]);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toEqual(["pull:001", "pull:002"]);
  } finally {
    close();
  }
});

test("marked reads leave excess work for the next pass through a partition", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect(
      (
        await put(
          Array.from({ length: 10 }, (_, index) => ({
            ...pull(index + 1, false),
            mark: true,
          })),
        )
      ).ok,
    ).toBe(true);
    ports.advance(10_000);
    const reads: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        reads.push(input.target);
        return ok({ writes: [], notModified: true });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, setup.repositories);
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toHaveLength(8);
    expect(await run()).toEqual(ok(undefined));
    expect(new Set(reads).size).toBe(10);
  } finally {
    close();
  }
});

test("marked reads yield before claiming a target that would get a shortened budget", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect(
      (
        await put(
          [1, 2].map((number) => ({ ...pull(number, false), mark: true })),
        )
      ).ok,
    ).toBe(true);
    ports.advance(10_000);
    const reads: [string, number][] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (unit, input) => {
        reads.push([input.target, unit.deadlineAt - ports.clock.now()]);
        if (input.target === "pull:001") ports.advance(24_900);
        return ok({ writes: [], notModified: true });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, setup.repositories);
    const run = () =>
      handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() });
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toEqual([["pull:001", 25_000]]);
    expect(await run()).toEqual(ok(undefined));
    expect(reads).toEqual([
      ["pull:001", 25_000],
      ["pull:002", 25_000],
    ]);
  } finally {
    close();
  }
});

test("marked reads preserve an authorization failure at the target deadline", async () => {
  const { close, context, ports, put } = fixture();
  try {
    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    ports.advance(10_000);
    const refusal = failed(
      "unauthorized",
      "the fixture refused its credential",
    );
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (unit) => {
        ports.advance(unit.deadlineAt - ports.clock.now());
        return refusal;
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, setup.repositories);
    expect(
      await handler(context(), { job: MARKED_JOB, dueAt: ports.clock.now() }),
    ).toMatchObject({ ok: false, failure: { code: "unauthorized" } });
  } finally {
    close();
  }
});
