import { expect, spyOn, test } from "bun:test";
import { setImmediate as flush } from "node:timers/promises";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import { createFirstReads } from "../../packages/hub/src/intake/first-reads.ts";
import { PULL_BATCH_SIZE } from "../../packages/hub/src/intake/github-pull-batch.ts";
import { PullRead } from "../../packages/hub/src/intake/github-pull-pages.ts";
import { createPullLister } from "../../packages/hub/src/intake/issue-listing.ts";
import { readAllFirst } from "../../packages/hub/src/intake/read-first.ts";
import {
  createSourceRefresher,
  type RefreshStorage,
} from "../../packages/hub/src/intake/refresh.ts";
import { BASE, HEAD } from "./hub-intake-fixture.ts";
import {
  list,
  openReads,
  PULL,
  pullAnswer,
  REPOSITORY,
} from "./hub-read-fixture.ts";
import {
  MEMBER,
  mayDo,
  merged,
  openTakeover,
  show,
} from "./hub-takeover-fixture.ts";

function fakeRefreshStorage(
  overrides: Partial<RefreshStorage>,
): RefreshStorage {
  return {
    captureSourceTarget: (target) => ({ ...target, watermark: 0 }),
    recordTrustedRead: async () => ({ ok: true, changed: true }),
    recordTrustedAbsence: async () => ({ ok: true, changed: true }),
    pendingSourceRefreshes: () => [],
    recordCoverageGap: async () => ({ ok: true, changed: true }),
    recordReadinessAttempt: async () => ({ ok: true, changed: true }),
    nextSourceInvalidation: () => undefined,
    applySourceInvalidation: async () => ({ ok: true, changed: false }),
    confirmSourceInvalidation: async () => ({ ok: true, changed: false }),
    ...overrides,
  };
}

const cleanPullAnswer = (number = 7) =>
  pullAnswer({
    number,
    headRef: { target: { oid: HEAD, statusCheckRollup: null } },
    baseRef: { target: { oid: BASE, file: null } },
    reviewThreads: { ...list([]), totalCount: 0 },
  });

async function runRealReaderWithSpy(
  method: "finish" | "take",
  costMs: number,
  options: { readonly throwOnCall?: boolean; readonly waitMs?: number } = {},
) {
  using reads = await openReads();
  let elapsed = 0;
  reads.answer("JigPullReadiness", async () => {
    if (options.waitMs) {
      await flush();
      elapsed += options.waitMs;
      await flush();
    }
    return cleanPullAnswer();
  });
  const samples: LoopStall[] = [];
  let calls = 0;
  const original = PullRead.prototype[method] as (
    this: PullRead<never>,
    ...args: unknown[]
  ) => unknown;
  const witness = spyOn(PullRead.prototype, method).mockImplementation(
    function (this: PullRead<never>, ...args: unknown[]) {
      ++calls;
      elapsed += costMs;
      if (options.throwOnCall) throw new Error("reader-boom");
      return original.apply(this, args);
    } as never,
  );
  try {
    using stalls = enableLoopStalls({
      emit: (stall) => samples.push(stall),
      now: () => elapsed,
    });
    const lister = createPullLister({
      targets: () => [{ ...PULL, watermark: 0 }],
      reader: reads.github,
      refresher: {
        async refreshBatch(targets, read) {
          const [answer] = await read(targets);
          expect(answer).toMatchObject({ ok: true, value: { kind: "found" } });
          return [{ kind: "refreshed" }];
        },
        recordSkippedReadiness: async () => undefined,
      },
      onDefect: () => undefined,
    });
    let error: unknown;
    try {
      await observeLoopPass("source-pulls", () =>
        lister.list(REPOSITORY.repositoryId, new AbortController().signal),
      );
    } catch (caught) {
      error = caught;
    }
    await flush();
    return { calls, elapsed, samples, worst: stalls.worst(), error };
  } finally {
    witness.mockRestore();
  }
}

test("real GitHub reader accounts for PullRead.finish work after its await", async () => {
  const result = await runRealReaderWithSpy("finish", 155);
  expect(result.calls).toBe(1);
  expect(result.samples).toEqual([
    { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
  expect(result.worst).toEqual(result.samples[0] ?? null);
});

test("real GitHub reader accounts for PullRead.take work after its await", async () => {
  const result = await runRealReaderWithSpy("take", 155);
  expect(result.calls).toBe(1);
  expect(result.samples).toEqual([
    { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

test("real GitHub reader slow network wait emits no stall", async () => {
  const result = await runRealReaderWithSpy("finish", 5, { waitMs: 5_000 });
  expect(result.calls).toBe(1);
  expect(result.samples).toEqual([]);
  expect(result.worst).toBeNull();
});

test("real GitHub reader throwing in PullRead.finish leaves nothing for the next turn", async () => {
  const result = await runRealReaderWithSpy("finish", 155, {
    throwOnCall: true,
  });
  expect(result.error).toBeInstanceOf(Error);
  expect(result.samples).toEqual([
    { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

test("the question who may write is a wait, and the work after its answer counts", async () => {
  await using on = await openTakeover();
  expect(await on.takeOver()).toMatchObject({ recorded: true });
  const { reads } = on;
  const report = `Done.\n<!-- jig:followup ${"a".repeat(32)} -->`;
  let elapsed = 0;
  let asked = 0;
  show(reads, {
    comments: [{ body: report, by: "NONE", author: MEMBER }],
    more: merged,
  });
  reads.answer("JigReviewPermission", async () => {
    asked += 1;
    await flush();
    elapsed += 5_000;
    await flush();
    return mayDo("write", MEMBER.login, MEMBER.databaseId);
  });
  const samples: LoopStall[] = [];
  const original = TextEncoder.prototype.encode;
  // Only a report whose author can write is digested, so after the answer.
  const witness = spyOn(TextEncoder.prototype, "encode").mockImplementation(
    function (this: TextEncoder, text?: string) {
      if (text === report) elapsed += 155;
      return original.call(this, text);
    },
  );
  try {
    using _monitor = enableLoopStalls({
      emit: (stall) => samples.push(stall),
      now: () => elapsed,
    });
    const [answer] = await observeLoopPass("source-pulls", () =>
      reads.github.readPulls(
        REPOSITORY.repositoryId,
        [PULL],
        new AbortController().signal,
      ),
    );
    await flush();
    expect(answer).toMatchObject({ ok: true, value: { kind: "found" } });
    expect(asked).toBe(1);
    expect(samples).toEqual([
      { name: "source-pulls", milliseconds: 155, rows: 0, bytes: 0 },
    ]);
  } finally {
    witness.mockRestore();
  }
});

test("stale-evidence retry attributes real-reader finish work to source-pulls.read, not refresh", async () => {
  using reads = await openReads();
  const gate = Promise.withResolvers<void>();
  let requests = 0;
  const answer = async (request: {
    readonly variables: Readonly<Record<string, unknown>>;
  }) => {
    requests += 1;
    if (requests >= 2) await gate.promise;
    return cleanPullAnswer(Number(request.variables.number ?? 7));
  };
  reads.answer("JigPullReadiness", answer);
  reads.answer("JigPull", answer);
  const samples: LoopStall[] = [];
  let elapsed = 0;
  let finishes = 0;
  const original = PullRead.prototype.finish;
  const witness = spyOn(PullRead.prototype, "finish").mockImplementation(
    function (this: PullRead<never>, ...args: Parameters<typeof original>) {
      ++finishes;
      if (finishes === 2) elapsed += 155;
      if (finishes === 3) elapsed += 217;
      return original.apply(this, args);
    } as never,
  );
  try {
    using _monitor = enableLoopStalls({
      emit: (stall) => samples.push(stall),
      now: () => elapsed,
    });
    let writes = 0;
    const refresher = createSourceRefresher({
      storage: fakeRefreshStorage({
        recordTrustedRead: async () => {
          writes += 1;
          return writes === 1
            ? ({ ok: false, code: "stale-evidence" } as const)
            : ({ ok: true, changed: true } as const);
        },
      }),
      readers: [reads.github],
      nowMs: () => 1_000,
    });
    const lister1 = createPullLister({
      targets: () => [{ ...PULL, watermark: 0 }],
      reader: reads.github,
      refresher,
      onDefect: () => undefined,
    });
    const lister2 = createPullLister({
      targets: () => [{ ...PULL, target: '["pull",8]', watermark: 0 }],
      reader: reads.github,
      refresher,
      onDefect: () => undefined,
    });
    const first = observeLoopPass("source-pulls", () =>
      lister1.list(REPOSITORY.repositoryId, new AbortController().signal),
    );
    await flush();
    const second = observeLoopPass("source-pulls", () =>
      lister2.list(REPOSITORY.repositoryId, new AbortController().signal),
    );
    await flush();
    elapsed += 5_000;
    gate.resolve();
    await Promise.all([first, second]);
    await flush();
    expect(finishes).toBe(3);
    expect(samples).toEqual([
      { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
      { name: "source-pulls.read", milliseconds: 217, rows: 0, bytes: 0 },
    ]);
  } finally {
    witness.mockRestore();
  }
});

test("source-moved retry attributes real-reader finish work to source-pulls.read, not refresh", async () => {
  using reads = await openReads();
  reads.answer("JigPull", () => cleanPullAnswer());
  reads.answer("JigPullReadiness", () => cleanPullAnswer());
  const samples: LoopStall[] = [];
  let elapsed = 0;
  let finishes = 0;
  const original = PullRead.prototype.finish;
  const witness = spyOn(PullRead.prototype, "finish").mockImplementation(
    function (this: PullRead<never>, ...args: Parameters<typeof original>) {
      ++finishes;
      elapsed += 155;
      return original.apply(this, args);
    } as never,
  );
  try {
    using _monitor = enableLoopStalls({
      emit: (stall) => samples.push(stall),
      now: () => elapsed,
    });
    const refresher = createSourceRefresher({
      storage: fakeRefreshStorage({}),
      readers: [reads.github],
      nowMs: () => 1_000,
    });
    const lister = createPullLister({
      targets: () => [{ ...PULL, watermark: 0 }],
      reader: {
        readPulls: async () => [
          {
            ok: false as const,
            failure: { code: "source-moved" as const, holdUntilAtMs: null },
          },
        ],
      },
      refresher,
      onDefect: () => undefined,
    });
    await observeLoopPass("source-pulls", () =>
      lister.list(REPOSITORY.repositoryId, new AbortController().signal),
    );
    await flush();
    expect(finishes).toBe(1);
    expect(samples).toEqual([
      { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
    ]);
  } finally {
    witness.mockRestore();
  }
});

test("source-refresh using the shared reader and refresher never logs a source-pulls step name", async () => {
  using reads = await openReads();
  reads.answer("JigPull", () => cleanPullAnswer());
  reads.answer("JigPullReadiness", () => cleanPullAnswer());
  const samples: LoopStall[] = [];
  let elapsed = 0;
  const original = PullRead.prototype.finish;
  const witness = spyOn(PullRead.prototype, "finish").mockImplementation(
    function (this: PullRead<never>, ...args: Parameters<typeof original>) {
      elapsed += 155;
      return original.apply(this, args);
    } as never,
  );
  try {
    using _monitor = enableLoopStalls({
      emit: (stall) => samples.push(stall),
      now: () => elapsed,
    });
    const refresher = createSourceRefresher({
      storage: fakeRefreshStorage({}),
      readers: [reads.github],
      nowMs: () => 1_000,
    });
    await observeLoopPass("source-refresh", () =>
      refresher.refresh(PULL, new AbortController().signal),
    );
    await flush();
    expect(samples).toEqual([
      { name: "source-refresh", milliseconds: 155, rows: 0, bytes: 0 },
    ]);
  } finally {
    witness.mockRestore();
  }
});

test("source-pulls.first-reads accounts for Turn-0 post-await waiting work in journal and Health", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  using stalls = enableLoopStalls({
    emit: (stall) => samples.push(stall),
    now: () => elapsed,
  });
  const readFirst = createFirstReads({
    repositories: [
      {
        partition: PULL.partition,
        repositoryId: REPOSITORY.repositoryId,
        ownerId: "2001",
      },
    ],
    serves: () => true,
    waiting: () => {
      elapsed += 155;
      return [];
    },
    storage: {
      // Synchronous return matches SQLite partitionHead so waiting runs in Turn 0.
      partitionHead: () => ({
        sequence: 1,
        operationId: "op-1",
        entryDigest: "d-1",
      }),
    },
    reader: {
      read: async () => ({
        ok: false,
        failure: { code: "outside-scope", holdUntilAtMs: null },
      }),
      readPulls: async () => [],
    },
    refresher: {
      refreshBatch: async () => [],
    },
    nowMs: () => 1_000,
    onDefect: () => undefined,
  });
  const lister = createPullLister({
    targets: () => [{ ...PULL, watermark: 0 }],
    readFirst,
    reader: { readPulls: async () => [] },
    refresher: {
      refreshBatch: async () => [{ kind: "refreshed" }],
      recordSkippedReadiness: async () => undefined,
    },
    onDefect: () => undefined,
  });
  await observeLoopPass("source-pulls", () =>
    lister.list(REPOSITORY.repositoryId, new AbortController().signal),
  );
  await flush();
  expect(samples).toEqual([
    { name: "source-pulls.first-reads", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual(samples[0] ?? null);
});

test("shared first-reads turn started by source-refresh keeps source-refresh when source-pulls joins", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  const gate = Promise.withResolvers<void>();
  using _stalls = enableLoopStalls({
    emit: (stall) => samples.push(stall),
    now: () => elapsed,
  });
  const readFirst = createFirstReads({
    repositories: [
      {
        partition: PULL.partition,
        repositoryId: REPOSITORY.repositoryId,
        ownerId: "2001",
      },
    ],
    serves: () => true,
    waiting: () => {
      elapsed += 155;
      return [];
    },
    storage: {
      partitionHead: async () => {
        await gate.promise;
        return { sequence: 1, operationId: "op-1", entryDigest: "d-1" };
      },
    },
    reader: {
      read: async () => ({
        ok: false,
        failure: { code: "outside-scope", holdUntilAtMs: null },
      }),
      readPulls: async () => [],
    },
    refresher: { refreshBatch: async () => [] },
    nowMs: () => 1_000,
    onDefect: () => undefined,
  });
  const lister = createPullLister({
    targets: () => [{ ...PULL, watermark: 0 }],
    readFirst,
    reader: { readPulls: async () => [] },
    refresher: {
      refreshBatch: async () => [{ kind: "refreshed" }],
      recordSkippedReadiness: async () => undefined,
    },
    onDefect: () => undefined,
  });
  const otherPass = observeLoopPass("source-refresh", () =>
    readFirst(PULL.partition),
  );
  await flush();
  const pollPass = observeLoopPass("source-pulls", () =>
    lister.list(REPOSITORY.repositoryId, new AbortController().signal),
  );
  await flush();
  elapsed += 5_000;
  gate.resolve();
  await Promise.all([otherPass, pollPass]);
  await flush();
  expect(samples).toEqual([
    { name: "source-refresh", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

test("source-pulls.refresh accounts for settlement dispatch and onCovered without timing waits", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  using _monitor = enableLoopStalls({
    emit: (stall) => samples.push(stall),
    now: () => elapsed,
  });
  const refresher = createSourceRefresher({
    storage: fakeRefreshStorage({
      recordCoverageGap: async () => {
        elapsed += 155;
        await flush();
        elapsed += 5_000;
        await flush();
        return { ok: true, changed: true };
      },
      recordTrustedRead: async () => {
        await flush();
        elapsed += 5_000;
        await flush();
        return { ok: true, changed: true };
      },
    }),
    readers: [],
    nowMs: () => 1_000,
    onCovered: () => {
      elapsed += 145;
    },
  });
  const lister = createPullLister({
    targets: () => [
      { ...PULL, watermark: 0 },
      { ...PULL, target: '["pull",8]', watermark: 0 },
    ],
    reader: {
      readPulls: async () => {
        await flush();
        return [
          {
            ok: false,
            failure: { code: "incomplete-read", holdUntilAtMs: null },
          },
          {
            ok: true,
            value: {
              kind: "found",
              coverage: "complete",
              sourceUpdatedAtMs: 1_000,
              reads: [],
              links: [],
            },
          },
        ];
      },
    },
    refresher,
    onDefect: () => undefined,
  });
  await observeLoopPass("source-pulls", () =>
    lister.list(REPOSITORY.repositoryId, new AbortController().signal),
  );
  await flush();
  expect(samples).toEqual([
    { name: "source-pulls.refresh", milliseconds: 155, rows: 0, bytes: 0 },
    { name: "source-pulls.refresh", milliseconds: 145, rows: 0, bytes: 0 },
  ]);
});

test("source-pulls.skipped-readiness accounts for post-await defect reporting without timing waits", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  using _monitor = enableLoopStalls({
    emit: (stall) => samples.push(stall),
    now: () => elapsed,
  });
  let attemptCalls = 0;
  const refresher = createSourceRefresher({
    storage: fakeRefreshStorage({
      recordReadinessAttempt: async () => {
        await flush();
        elapsed += 5_000;
        await flush();
        attemptCalls += 1;
        return attemptCalls <= PULL_BATCH_SIZE
          ? ({ ok: true, changed: true } as const)
          : ({ ok: false, code: "recovery-paused" } as const);
      },
    }),
    readers: [],
    nowMs: () => 1_000,
    onDefect: () => {
      elapsed += 155;
    },
  });
  const targets = Array.from({ length: PULL_BATCH_SIZE + 1 }, (_, i) => ({
    ...PULL,
    target: JSON.stringify(["pull", i + 1]),
    watermark: 0,
  }));
  const lister = createPullLister({
    targets: () => targets,
    reader: {
      readPulls: async (_repoId, idle) => {
        await flush();
        return idle.map(() => ({
          ok: false as const,
          failure: { code: "budget-exhausted" as const, holdUntilAtMs: 2_000 },
        }));
      },
    },
    refresher,
    onDefect: () => undefined,
  });
  await observeLoopPass("source-pulls", () =>
    lister.list(REPOSITORY.repositoryId, new AbortController().signal),
  );
  await flush();
  expect(samples).toEqual([
    {
      name: "source-pulls.skipped-readiness",
      milliseconds: 155,
      rows: 0,
      bytes: 0,
    },
  ]);
});

test("source-pulls.first-reads accounts for post-await result assembly in createFirstReads and readAllFirst", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  using stalls = enableLoopStalls({
    emit: (stall) => samples.push(stall),
    now: () => elapsed,
  });

  const makeSlowFirstReads = (costMs: number) => {
    let waitingCalls = 0;
    let armFilterMap = false;
    return createFirstReads({
      repositories: [
        {
          partition: PULL.partition,
          repositoryId: REPOSITORY.repositoryId,
          ownerId: "2001",
        },
      ],
      serves: () => true,
      waiting: () => {
        waitingCalls += 1;
        if (waitingCalls > 1) {
          armFilterMap = true;
          return [];
        }
        return [
          {
            partition: PULL.partition,
            target: PULL.target,
            watermark: 0,
            sinceMs: 100,
            delivered: false,
          },
        ];
      },
      storage: {
        partitionHead: async () => {
          await flush();
          elapsed += 5_000;
          await flush();
          return {
            sequence: waitingCalls + 1,
            operationId: `op-${waitingCalls}`,
            entryDigest: `d-${waitingCalls}`,
          };
        },
      },
      reader: {
        read: async () => ({
          ok: false,
          failure: { code: "outside-scope", holdUntilAtMs: null },
        }),
        readPulls: async () => [],
      },
      refresher: {
        refreshBatch: async (_targets, read) => {
          const delayedTarget = {
            get partition() {
              if (armFilterMap) elapsed += costMs;
              return PULL.partition;
            },
            target: PULL.target,
          };
          await read([delayedTarget]);
          return [{ kind: "refreshed" }];
        },
      },
      nowMs: () => 1_000 + waitingCalls * 2_000,
      onDefect: () => undefined,
    });
  };

  const makeSlowTurnRead = (costMs: number) => async () => {
    await flush();
    elapsed += 5_000;
    await flush();
    const read = [PULL.target];
    const iterate = read[Symbol.iterator].bind(read);
    read[Symbol.iterator] = () => {
      elapsed += costMs;
      return iterate();
    };
    return { read, more: false };
  };

  // 1. Slow post-await filter/map in createFirstReads.
  const listerFromFirstReads = createPullLister({
    targets: () => [{ ...PULL, watermark: 0 }],
    readFirst: makeSlowFirstReads(135),
    reader: { readPulls: async () => [] },
    refresher: {
      refreshBatch: async () => [],
      recordSkippedReadiness: async () => undefined,
    },
    onDefect: () => undefined,
  });
  const firstResult = await observeLoopPass("source-pulls", () =>
    listerFromFirstReads.list(
      REPOSITORY.repositoryId,
      new AbortController().signal,
    ),
  );
  await flush();
  expect(firstResult).toEqual({ read: 1, holdUntilAtMs: null });
  expect(samples).toEqual([
    { name: "source-pulls.first-reads", milliseconds: 135, rows: 0, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual(samples[0] ?? null);

  // 2. Slow post-await turn concatenation in readAllFirst.
  samples.length = 0;
  const listerFromReadAll = createPullLister({
    targets: () => [{ ...PULL, watermark: 0 }],
    readFirst: makeSlowTurnRead(145),
    reader: { readPulls: async () => [] },
    refresher: {
      refreshBatch: async () => [],
      recordSkippedReadiness: async () => undefined,
    },
    onDefect: () => undefined,
  });
  const secondResult = await observeLoopPass("source-pulls", () =>
    listerFromReadAll.list(
      REPOSITORY.repositoryId,
      new AbortController().signal,
    ),
  );
  await flush();
  expect(secondResult).toEqual({ read: 1, holdUntilAtMs: null });
  expect(samples).toEqual([
    { name: "source-pulls.first-reads", milliseconds: 145, rows: 0, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual(samples[0] ?? null);

  // 3. Other callers never get source-pulls.first-reads; unmonitored callers emit nothing.
  samples.length = 0;
  await observeLoopPass("source-scan", () =>
    readAllFirst(makeSlowFirstReads(135), PULL.partition),
  );
  await flush();
  await observeLoopPass("source-scan", () =>
    readAllFirst(makeSlowTurnRead(150), PULL.partition),
  );
  await flush();
  await readAllFirst(makeSlowFirstReads(155), PULL.partition);
  await flush();
  await readAllFirst(makeSlowTurnRead(160), PULL.partition);
  await flush();
  expect(samples).toEqual([
    { name: "source-scan", milliseconds: 135, rows: 0, bytes: 0 },
    { name: "source-scan", milliseconds: 150, rows: 0, bytes: 0 },
  ]);
});
