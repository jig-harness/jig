/**
 * The job helper and the trimming job on the real store (`bun:sqlite`):
 * a run resumes from the progress a stopped run stored, two runs of one
 * job never overlap, and the trimming job walks every partition and rule
 * in chunks.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { runJob } from "../../core/jobs.ts";
import {
  IN_FLIGHT_READ_MS,
  readInFlightRead,
  readJob,
  takeInFlightRead,
} from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { HubPorts } from "../../core/ports.ts";
import {
  RETENTION,
  RETENTION_RULES,
  scheduleTrimming,
  TRIM_EVERY_MS,
  TRIM_JOB,
  trimmingHandler,
} from "../../core/trimming.ts";
import type { UnitContext } from "../../core/unit.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

/** The in-flight reads' rule alone, for the tests that count trims per partition. */
const IN_FLIGHT_ONLY = [
  {
    table: "in_flight_reads",
    column: "deadline_at",
    keepMs: RETENTION.inFlightReadAfterDeadline,
  },
];

const scratch = mkdtempSync(join(tmpdir(), "hub-jobs-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let opened = 0;
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** The fake ports with the real store behind `storage`. */
function portsWithStore() {
  const sqlite = openHubSqlite(join(scratch, `jobs-${++opened}.sqlite`));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  closers.push(() => sqlite.value.close());
  const ports = fakePorts();
  return Object.assign(ports, {
    storage: createStorage(sqlite.value.db, sqlite.value),
  }) as typeof ports & Pick<HubPorts, "storage">;
}

/** Resolves when `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** A promise and the function that settles it. */
function gate(): { opened: Promise<void>; open: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
}

const JOB = { job: "five-steps", partition: DIRECTORY_PARTITION };
type Progress = { next: number };

describe("a job's run", () => {
  test("a run stopped mid-run is resumed from its stored progress once its lease lapses", async () => {
    const ports = portsWithStore();
    const finished: number[] = [];
    const stop = new AbortController();
    const step = async (context: UnitContext, progress: Progress | null) => {
      const next = progress?.next ?? 0;
      if (next === 2 && !stop.signal.aborted) {
        // The adapter stops the run during its third step.
        stop.abort();
        await aborted(context.signal);
        return failed("aborted", "stopped");
      }
      finished.push(next);
      return ok({ progress: { next: next + 1 }, done: next === 4 });
    };
    const spec = { ...JOB, timeoutMs: 5_000, leaseMs: 5_000 };

    const first = await runJob(ports, { ...spec, stop: stop.signal }, step);
    expect(first.ok ? null : first.failure.code).toBe("aborted");
    expect(finished).toEqual([0, 1]);

    // Before the lease lapses, no other run starts.
    const early = await runJob(ports, spec, step);
    expect(early.ok && !early.value.ran).toBe(true);
    expect(finished).toEqual([0, 1]);

    ports.advance(5_000);
    const second = await runJob(ports, spec, step);
    expect(second).toEqual({ ok: true, value: { ran: true, steps: 3 } });
    expect(finished).toEqual([0, 1, 2, 3, 4]);
    const row = await ports.storage.run(
      { unit: "test", signal: new AbortController().signal, deadlineAt: 0 },
      DIRECTORY_PARTITION,
      readJob,
      { job: JOB.job },
    );
    expect(row.ok ? row.value : null).toMatchObject({
      holder: null,
      progress: null,
      finishedAt: ports.clock.now(),
    });
  });

  test("progress that JSON would change is refused, not saved as null", async () => {
    const ports = portsWithStore();
    const outcome = await runJob(
      ports,
      { ...JOB, timeoutMs: 5_000, leaseMs: 5_000 },
      async () =>
        ok({ progress: { next: Number.NaN } as Progress, done: false }),
    );
    expect(outcome.ok ? null : outcome.failure.code).toBe("refused");
  });

  test("steps that settle at once still stop at the unit's deadline", async () => {
    const ports = portsWithStore();
    let steps = 0;
    const outcome = await runJob(
      ports,
      { ...JOB, timeoutMs: 1_000, leaseMs: 1_000 },
      async () => {
        steps++;
        ports.advance(400);
        return ok({ progress: { next: steps }, done: false });
      },
    );
    expect(outcome.ok ? null : outcome.failure.code).toBe("aborted");
    expect(steps).toBe(3);
  });

  test("a step that finishes past the deadline stores nothing, done or not", async () => {
    for (const done of [true, false]) {
      const ports = portsWithStore();
      const outcome = await runJob(
        ports,
        { ...JOB, timeoutMs: 1_000, leaseMs: 1_000 },
        async () => {
          ports.advance(1_500);
          return ok({ progress: { next: 1 }, done });
        },
      );
      expect(outcome.ok ? null : outcome.failure.code).toBe("aborted");
      const row = await ports.storage.run(
        { unit: "test", signal: new AbortController().signal, deadlineAt: 0 },
        DIRECTORY_PARTITION,
        readJob,
        { job: JOB.job },
      );
      expect(row.ok ? row.value?.progress : "unread").not.toEqual({ next: 1 });
    }
  });

  test("a step that fails past the deadline reports the stop, not its own failure", async () => {
    const ports = portsWithStore();
    const outcome = await runJob(
      ports,
      { ...JOB, timeoutMs: 1_000, leaseMs: 1_000 },
      async () => {
        ports.advance(1_500);
        return failed("unavailable", "the store is away");
      },
    );
    expect(outcome.ok ? null : outcome.failure.code).toBe("aborted");
  });

  test("progress with array holes or a toJSON is refused", async () => {
    const hooked = { next: 1 };
    Object.defineProperty(hooked, "toJSON", { value: () => null });
    for (const progress of [new Array<number>(1), hooked]) {
      const ports = portsWithStore();
      const outcome = await runJob(
        ports,
        { ...JOB, timeoutMs: 5_000, leaseMs: 5_000 },
        async () => ok({ progress: progress as never, done: false }),
      );
      expect(outcome.ok ? null : outcome.failure.code).toBe("refused");
    }
  });

  test("a spec whose lease is shorter than its timeout is refused before it runs", async () => {
    const ports = portsWithStore();
    let stepped = false;
    const outcome = await runJob(
      ports,
      { ...JOB, timeoutMs: 5_000, leaseMs: 4_999 },
      async () => {
        stepped = true;
        return ok({ progress: { next: 1 }, done: true });
      },
    );
    expect(outcome.ok ? null : outcome.failure.code).toBe("defect");
    expect(stepped).toBe(false);
    expect(ports.defects).toHaveLength(1);
    const row = await ports.storage.run(
      { unit: "test", signal: new AbortController().signal, deadlineAt: 0 },
      DIRECTORY_PARTITION,
      readJob,
      { job: JOB.job },
    );
    expect(row).toEqual(ok(null));
  });

  test("a run given another live run's holder id does not run", async () => {
    const ports = portsWithStore();
    const inStep = gate();
    const release = gate();
    const ran: string[] = [];
    const spec = { ...JOB, timeoutMs: 5_000, leaseMs: 5_000, holder: "same" };
    const step = (run: string) => async () => {
      ran.push(run);
      if (run === "first") {
        inStep.open();
        await release.opened;
      }
      return ok({ progress: { next: 1 }, done: true });
    };
    const first = runJob(ports, spec, step("first"));
    await inStep.opened;
    const second = await runJob(ports, spec, step("second"));
    expect(second.ok && !second.value.ran).toBe(true);
    release.open();
    expect(await first).toEqual({ ok: true, value: { ran: true, steps: 1 } });
    expect(ran).toEqual(["first"]);
  });

  test("two runs of one job never overlap", async () => {
    const ports = portsWithStore();
    const inStep = gate();
    const release = gate();
    const ran: string[] = [];
    const step =
      (run: string) =>
      async (_context: UnitContext, progress: Progress | null) => {
        ran.push(run);
        if (run === "first") {
          inStep.open();
          await release.opened;
        }
        return ok({
          progress: { next: (progress?.next ?? 0) + 1 },
          done: true,
        });
      };
    const spec = { ...JOB, timeoutMs: 5_000, leaseMs: 60_000 };
    const first = runJob(ports, { ...spec, holder: "first" }, step("first"));
    await inStep.opened;
    const second = await runJob(
      ports,
      { ...spec, holder: "second" },
      step("second"),
    );
    expect(second).toEqual({
      ok: true,
      value: { ran: false, holder: "first", until: ports.clock.now() + 60_000 },
    });
    release.open();
    expect(await first).toEqual({ ok: true, value: { ran: true, steps: 1 } });
    expect(ran).toEqual(["first"]);
  });

  test("a run whose lease another run took over stops at its next save", async () => {
    const ports = portsWithStore();
    const steps: number[] = [];
    const spec = { ...JOB, timeoutMs: 5_000, leaseMs: 5_000 };
    const outcome = await runJob(
      ports,
      { ...spec, holder: "slow" },
      async (_context, progress: Progress | null) => {
        const next = progress?.next ?? 0;
        steps.push(next);
        // Another run, whose clock is past this lease, takes the job over
        // while this run's own clock is still inside its deadline.
        const other = await ports.storage.run(
          {
            unit: "other",
            signal: new AbortController().signal,
            deadlineAt: 0,
          },
          DIRECTORY_PARTITION,
          (await import("../../core/operations.ts")).takeJobLease,
          {
            job: JOB.job,
            holder: "fast",
            now: ports.clock.now() + 5_000,
            leaseMs: 1_000,
          },
        );
        expect(other.ok && other.value.taken).toBe(true);
        return ok({ progress: { next: next + 1 }, done: false });
      },
    );
    expect(outcome.ok ? null : outcome.failure.code).toBe("lease-lost");
    expect(steps).toEqual([0]);
  });
});

describe("the trimming job", () => {
  const unit = (): UnitContext => ({
    unit: "job:trim",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  });

  test("is scheduled every hour", async () => {
    const ports = fakePorts();
    expect(await scheduleTrimming(ports, unit())).toEqual(ok(undefined));
    expect(ports.calls.map((c) => c.call)).toEqual(["scheduling.schedule"]);
    expect(TRIM_EVERY_MS).toBe(60 * 60 * 1000);
    expect(RETENTION.auditTrail).toBe(365 * 24 * 60 * 60 * 1000);
  });

  test("deletes every partition's expired rows in chunks, and keeps the rest", async () => {
    const ports = portsWithStore();
    const partitions = [
      repositoryPartition("acme/widgets"),
      repositoryPartition("acme/gears"),
    ] as const;
    const start = ports.clock.now();
    for (const partition of partitions)
      for (let i = 0; i < 5; i++)
        await ports.storage.run(unit(), partition, takeInFlightRead, {
          target: `old-${i}`,
          holder: "h",
          now: start,
        });
    ports.advance(IN_FLIGHT_READ_MS + RETENTION.inFlightReadAfterDeadline);
    for (const partition of partitions)
      await ports.storage.run(unit(), partition, takeInFlightRead, {
        target: "fresh",
        holder: "h",
        now: ports.clock.now(),
      });
    ports.advance(1);
    const trims: string[] = [];
    const storage = ports.storage;
    const counting = Object.assign(Object.create(storage), {
      run: ((context, partition, op, input) => {
        if (op.name === "trimExpired") trims.push(partition);
        return storage.run(context, partition, op, input);
      }) as typeof storage.run,
    });
    const handler = trimmingHandler(
      { ...ports, storage: counting },
      {
        partitions: async () => ok(partitions),
        chunk: 2,
        rules: IN_FLIGHT_ONLY,
      },
    );
    expect(await handler(unit(), { job: TRIM_JOB, dueAt: 0 })).toEqual(
      ok(undefined),
    );
    // Five rows a partition in chunks of two: three trims each, sorted.
    const [widgets, gears] = partitions;
    expect(trims).toEqual([gears, gears, gears, widgets, widgets, widgets]);
    for (const partition of partitions) {
      for (let i = 0; i < 5; i++) {
        const row = await ports.storage.run(
          unit(),
          partition,
          readInFlightRead,
          {
            target: `old-${i}`,
          },
        );
        expect(row).toEqual(ok(null));
      }
      const fresh = await ports.storage.run(
        unit(),
        partition,
        readInFlightRead,
        {
          target: "fresh",
        },
      );
      expect(fresh.ok && fresh.value !== null).toBe(true);
    }
  });

  test("a partition that does not parse is skipped and reported, and the rest are trimmed", async () => {
    const ports = portsWithStore();
    const good = repositoryPartition("acme/widgets");
    await ports.storage.run(unit(), good, takeInFlightRead, {
      target: "old",
      holder: "h",
      now: ports.clock.now(),
    });
    ports.advance(IN_FLIGHT_READ_MS + RETENTION.inFlightReadAfterDeadline + 1);
    // "acme/broken" sorts before the good partition's name.
    const handler = trimmingHandler(ports, {
      partitions: async () => ok(["acme/broken", good]),
    });
    expect(await handler(unit(), { job: TRIM_JOB, dueAt: 0 })).toEqual(
      ok(undefined),
    );
    expect(
      await ports.storage.run(unit(), good, readInFlightRead, {
        target: "old",
      }),
    ).toEqual(ok(null));
    expect(
      ports.calls
        .filter((c) => c.call === "observability.event")
        .map((c) => c.call),
    ).toEqual(["observability.event"]);
    const job = await ports.storage.run(unit(), DIRECTORY_PARTITION, readJob, {
      job: TRIM_JOB,
    });
    expect(job.ok ? job.value?.finishedAt : null).toBe(ports.clock.now());
  });

  test("a retention rule keeping a negative time is refused before any row is deleted", async () => {
    const ports = portsWithStore();
    const handler = trimmingHandler(ports, {
      partitions: async () => ok([]),
      rules: [
        {
          table: "in_flight_reads",
          column: "deadline_at",
          keepMs: -1,
        },
      ],
    });
    await expect(handler(unit(), { job: TRIM_JOB, dueAt: 0 })).rejects.toThrow(
      "nonnegative",
    );
  });

  test("a stopped trimming run visits mixed-case partition names in code-unit order", async () => {
    const ports = portsWithStore();
    const partitions = ["repo:a/a", "repo:a/B"] as const;
    const seen: string[] = [];
    const storage = ports.storage;
    const watching = Object.assign(Object.create(storage), {
      run: ((context, partition, op, input) => {
        if (op.name === "trimExpired") seen.push(partition);
        return storage.run(context, partition, op, input);
      }) as typeof storage.run,
    });
    const handler = trimmingHandler(
      { ...ports, storage: watching },
      { partitions: async () => ok(partitions), rules: IN_FLIGHT_ONLY },
    );
    expect(await handler(unit(), { job: TRIM_JOB, dueAt: 0 })).toEqual(
      ok(undefined),
    );
    expect(seen).toEqual(["repo:a/B", "repo:a/a"]);
  });

  test("a stopped trimming run resumes at the partition it was on", async () => {
    const ports = portsWithStore();
    const partitions = ["repo:a/one", "repo:a/three", "repo:a/two"] as const;
    const seen: string[] = [];
    const stop = new AbortController();
    const storage = ports.storage;
    const stopping = Object.assign(Object.create(storage), {
      run: ((context, partition, op, input) => {
        if (op.name === "trimExpired") {
          seen.push(partition);
          if (seen.length === 2) stop.abort();
        }
        return storage.run(context, partition, op, input);
      }) as typeof storage.run,
    });
    const handler = trimmingHandler(
      { ...ports, storage: stopping },
      { partitions: async () => ok(partitions), rules: IN_FLIGHT_ONLY },
    );
    const stopped = await handler(
      { ...unit(), signal: stop.signal },
      { job: TRIM_JOB, dueAt: 0 },
    );
    expect(stopped.ok ? null : stopped.failure.code).toBe("aborted");
    ports.advance(10 * 60 * 1000);
    expect(await handler(unit(), { job: TRIM_JOB, dueAt: 0 })).toEqual(
      ok(undefined),
    );
    // The second run starts at the second partition, whose trim the stop interrupted.
    expect(seen).toEqual([
      partitions[0],
      partitions[1],
      partitions[1],
      partitions[2],
    ]);
  });
});

test("the process trimming job discovers directory, host and repository partitions on every sweep", async () => {
  const sqlite = openHubSqlite(join(scratch, `jobs-${++opened}.sqlite`));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  closers.push(() => sqlite.value.close());
  const ports = Object.assign(fakePorts(), {
    storage: createStorage(sqlite.value.db, sqlite.value),
  });
  const { jobHandlers } = await import("../../process/jobs.ts");
  const handler = jobHandlers(ports, sqlite.value).get(TRIM_JOB);
  if (handler === undefined) throw new Error("missing process trimming job");
  const context: UnitContext = {
    unit: "trim",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const repository = "repo:acme/one";
  const partitions = [
    DIRECTORY_PARTITION,
    "host:one",
    repository,
    "repo:acme/two",
  ];
  for (const partition of partitions) {
    expect(
      await ports.storage.run(context, partition, takeInFlightRead, {
        target: "old",
        holder: "h",
        now: ports.clock.now(),
      }),
    ).toMatchObject({ ok: true, value: { taken: true } });
  }
  ports.advance(IN_FLIGHT_READ_MS + RETENTION.inFlightReadAfterDeadline + 1);
  await ports.storage.run(context, repository, takeInFlightRead, {
    target: "fresh",
    holder: "h",
    now: ports.clock.now(),
  });
  expect(await handler(context, { job: TRIM_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  for (const partition of partitions) {
    expect(
      await ports.storage.run(context, partition, readInFlightRead, {
        target: "old",
      }),
    ).toEqual(ok(null));
  }
  const fresh = await ports.storage.run(context, repository, readInFlightRead, {
    target: "fresh",
  });
  expect(fresh.ok && fresh.value !== null).toBe(true);
  ports.advance(IN_FLIGHT_READ_MS + RETENTION.inFlightReadAfterDeadline + 1);
  expect(await handler(context, { job: TRIM_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(
    await ports.storage.run(context, repository, readInFlightRead, {
      target: "fresh",
    }),
  ).toEqual(ok(null));
});

test("a process sweep resumes after an emptied partition disappears from discovery", async () => {
  const sqlite = openHubSqlite(join(scratch, `jobs-${++opened}.sqlite`));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  closers.push(() => sqlite.value.close());
  const base = createStorage(sqlite.value.db, sqlite.value);
  const stop = new AbortController();
  const visited: string[] = [];
  const storage = Object.assign(Object.create(base), {
    run: (async (context, partition, op, input) => {
      // The in-flight reads' rule alone: the other tables hold no rows here.
      if (
        op.name === "trimExpired" &&
        (input as { table: string }).table === "in_flight_reads"
      ) {
        visited.push(partition);
        if (partition === "repo:acme/two" && !stop.signal.aborted) stop.abort();
      }
      return base.run(context, partition, op, input);
    }) as typeof base.run,
  });
  const ports = Object.assign(fakePorts(), { storage });
  const { jobHandlers } = await import("../../process/jobs.ts");
  const handler = jobHandlers(ports, sqlite.value).get(TRIM_JOB);
  if (handler === undefined) throw new Error("missing process trimming job");
  const unit = (): UnitContext => ({
    unit: "trim",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  });
  for (const partition of ["repo:acme/one", "repo:acme/two"]) {
    expect(
      await storage.run(unit(), partition, takeInFlightRead, {
        target: "old",
        holder: "h",
        now: ports.clock.now(),
      }),
    ).toMatchObject({ ok: true, value: { taken: true } });
  }
  ports.advance(IN_FLIGHT_READ_MS + RETENTION.inFlightReadAfterDeadline + 1);
  const first = await handler(
    { ...unit(), signal: stop.signal },
    { job: TRIM_JOB, dueAt: 0 },
  );
  expect(first.ok).toBe(false);
  ports.advance(10 * 60 * 1000);
  expect(await handler(unit(), { job: TRIM_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(visited).toEqual([
    DIRECTORY_PARTITION,
    "repo:acme/one",
    "repo:acme/two",
    "repo:acme/two",
  ]);
  expect(
    await storage.run(unit(), "repo:acme/two", readInFlightRead, {
      target: "old",
    }),
  ).toEqual(ok(null));
});

test("the process trimming job visits every partition a retention rule's table holds rows in", async () => {
  const sqlite = openHubSqlite(join(scratch, `jobs-${++opened}.sqlite`));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  closers.push(() => sqlite.value.close());
  const base = createStorage(sqlite.value.db, sqlite.value);
  const visited = new Set<string>();
  const storage = Object.assign(Object.create(base), {
    run: ((context, partition, op, input) => {
      if (op.name === "trimExpired")
        visited.add(`${(input as { table: string }).table} ${partition}`);
      return base.run(context, partition, op, input);
    }) as typeof base.run,
  });
  const ports = Object.assign(fakePorts(), { storage });
  // One row in each rule's table, in a partition of the kind the rule trims
  // and holding nothing else, with every required column filled.
  const expected: string[] = [];
  for (const [index, rule] of RETENTION_RULES.entries()) {
    if (rule.partitionKind === "directory") continue;
    const partition =
      rule.partitionKind === "host"
        ? hostPartition(`probe-${index}`)
        : repositoryPartition(`probe/rule-${index}`);
    const columns = sqlite.value.client
      .query<{ name: string; type: string; notnull: number }, []>(
        `PRAGMA table_info(${rule.table})`,
      )
      .all()
      .filter((column) => column.notnull === 1);
    const values = columns.map((column) =>
      column.name === "partition"
        ? partition
        : column.type.toUpperCase() === "INTEGER"
          ? 0
          : "probe",
    );
    sqlite.value.client
      .query(
        `INSERT INTO ${rule.table} (${columns.map((c) => c.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      )
      .run(...values);
    expected.push(`${rule.table} ${partition}`);
  }
  const { jobHandlers } = await import("../../process/jobs.ts");
  const handler = jobHandlers(ports, sqlite.value).get(TRIM_JOB);
  if (handler === undefined) throw new Error("missing process trimming job");
  const context: UnitContext = {
    unit: "trim",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  expect(await handler(context, { job: TRIM_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(expected.filter((visit) => !visited.has(visit))).toEqual([]);
});

test("the process trimming listing seeks from one partition to the next, across its pages", async () => {
  const sqlite = openHubSqlite(join(scratch, `jobs-${++opened}.sqlite`));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  closers.push(() => sqlite.value.close());
  const { client } = sqlite.value;
  // More partitions than one page holds, shared out over two rules' tables,
  // each partition with several rows.
  const expected: string[] = [];
  const read = client.query(
    "INSERT INTO in_flight_reads (partition, target, holder, taken_at, deadline_at) VALUES (?, ?, 'h', 0, 0)",
  );
  const rate = client.query(
    "INSERT INTO world_rates (partition, key, window_at, count) VALUES (?, ?, 0, 1)",
  );
  client.transaction(() => {
    for (let index = 0; index < 520; index += 1) {
      const partition = repositoryPartition(
        `acme/r${String(index).padStart(4, "0")}`,
      );
      expected.push(partition);
      for (const row of ["one", "two"])
        (index % 2 === 0 ? read : rate).run(partition, row);
    }
  })();
  const listings: string[] = [];
  const prepare = client.prepare.bind(client);
  client.prepare = ((query: string) => {
    if (query.includes("in_flight_reads") && query.includes("world_rates"))
      listings.push(query);
    return prepare(query);
  }) as typeof client.prepare;
  const base = createStorage(sqlite.value.db, sqlite.value);
  const visited: string[] = [];
  const storage = Object.assign(Object.create(base), {
    run: ((context, partition, op, input) => {
      if (
        op.name === "trimExpired" &&
        (input as { table: string }).table === "world_rates" &&
        partition !== DIRECTORY_PARTITION
      )
        visited.push(partition);
      return base.run(context, partition, op, input);
    }) as typeof base.run,
  });
  const ports = Object.assign(fakePorts(), { storage });
  const { jobHandlers } = await import("../../process/jobs.ts");
  const handler = jobHandlers(ports, sqlite.value).get(TRIM_JOB);
  if (handler === undefined) throw new Error("missing process trimming job");
  const context: UnitContext = {
    unit: "trim",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  expect(await handler(context, { job: TRIM_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(visited).toEqual(expected);
  const [listing] = listings;
  if (listing === undefined) throw new Error("no partition listing was seen");
  const plan = client
    .prepare<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${listing}`)
    .all(...Array<string>(listing.split("?").length - 1).fill(""))
    .map((row) => row.detail);
  // A `distinct` reads every retained row past the page's start; a walk
  // seeks once for each partition it returns.
  const tables = new Set(
    RETENTION_RULES.filter((rule) => rule.partitionKind !== "directory").map(
      (rule) => rule.table,
    ),
  );
  expect(listing).not.toContain("distinct");
  expect(plan.filter((line) => line === "RECURSIVE STEP")).toHaveLength(
    tables.size,
  );
}, 60_000);
