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

async function runRealReaderWithSpy(
  method: "finish" | "take",
  costMs: number,
): Promise<{
  readonly calls: number;
  readonly elapsed: number;
  readonly samples: readonly LoopStall[];
}> {
  using reads = await openReads();
  reads.answer("JigPullReadiness", () =>
    pullAnswer({
      headRef: { target: { oid: HEAD, statusCheckRollup: null } },
      baseRef: { target: { oid: BASE, file: null } },
      reviewThreads: { ...list([]), totalCount: 0 },
    }),
  );
  const samples: LoopStall[] = [];
  let elapsed = 0;
  let calls = 0;
  const original = PullRead.prototype[method] as (
    this: PullRead<never>,
    ...args: unknown[]
  ) => unknown;
  const witness = spyOn(PullRead.prototype, method).mockImplementation(
    function (this: PullRead<never>, ...args: unknown[]) {
      ++calls;
      elapsed += costMs;
      return original.apply(this, args);
    } as never,
  );
  try {
    using _monitor = enableLoopStalls({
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
    await observeLoopPass("source-pulls", () =>
      lister.list(REPOSITORY.repositoryId, new AbortController().signal),
    );
    await flush();
    return { calls, elapsed, samples };
  } finally {
    witness.mockRestore();
  }
}

test("the real GitHub reader accounts for synchronous readiness work after its await", async () => {
  const result = await runRealReaderWithSpy("finish", 155);
  expect(result.calls).toBe(1);
  expect(result.elapsed).toBe(155);
  expect(result.samples).toEqual([
    { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

test("the real GitHub reader accounts for page intake work after its await", async () => {
  const result = await runRealReaderWithSpy("take", 155);
  expect(result.calls).toBe(1);
  expect(result.elapsed).toBe(155);
  expect(result.samples).toEqual([
    { name: "source-pulls.read", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

test("source-pulls.first-reads accounts for waiting-list work after awaiting partition heads", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  using _monitor = enableLoopStalls({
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
        await flush();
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
  expect(elapsed).toBe(155);
  expect(samples).toEqual([
    { name: "source-pulls.first-reads", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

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

test("source-pulls.refresh accounts for batch settlement preparation after awaiting the read", async () => {
  const samples: LoopStall[] = [];
  let elapsed = 0;
  using _monitor = enableLoopStalls({
    emit: (stall) => samples.push(stall),
    now: () => elapsed,
  });
  const refresher = createSourceRefresher({
    storage: fakeRefreshStorage({
      recordCoverageGap: () => {
        elapsed += 155;
        return Promise.resolve({ ok: true, changed: true });
      },
    }),
    readers: [],
    nowMs: () => 1_000,
  });
  const lister = createPullLister({
    targets: () => [{ ...PULL, watermark: 0 }],
    reader: {
      readPulls: async () => {
        await flush();
        return [
          {
            ok: false,
            failure: { code: "incomplete-read", holdUntilAtMs: null },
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
  expect(elapsed).toBe(155);
  expect(samples).toEqual([
    { name: "source-pulls.refresh", milliseconds: 155, rows: 0, bytes: 0 },
  ]);
});

test("source-pulls.skipped-readiness accounts for post-await defect reporting", async () => {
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
  expect(elapsed).toBe(155);
  expect(samples).toEqual([
    {
      name: "source-pulls.skipped-readiness",
      milliseconds: 155,
      rows: 0,
      bytes: 0,
    },
  ]);
});
