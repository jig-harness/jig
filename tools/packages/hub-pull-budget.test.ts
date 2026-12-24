import { strict as assert } from "node:assert";
import { describe, expect, test } from "bun:test";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import { judgePull } from "../../packages/hub/src/core/pull-readiness.ts";
import { governedCall } from "../../packages/hub/src/core/governed-call.ts";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createGithubReader,
  createPullLister,
  createSourceRefresher,
  type SourceReader,
} from "../../packages/hub/src/intake/index.ts";
import { PULL_BATCH_SIZE } from "../../packages/hub/src/intake/github-pull-batch.ts";
import { readSent, unread } from "../../packages/hub/src/intake/read.ts";
import {
  BASE,
  FORGE,
  HEAD,
  openIntakeStorage,
  OWNER_ID,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import {
  deliver,
  list,
  PULL,
  pullAnswer,
  pullData,
  refused,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import { PULL_POLL_LIMIT } from "../../packages/hub/src/storage/pull-readiness.ts";
import type { SourceTarget } from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS } from "./hub-server-data.ts";

const targets = Array.from({ length: 40 }, (_, index) => {
  const number = index + 1;
  return { ...PULL, target: JSON.stringify(["pull", number]), number };
});
const headOf = (number: number) => number.toString(16).padStart(40, HEAD[0]);

/** `broken` is what GitHub refuses of a query for several pulls at once. */
function standIn(
  delayMs = 0,
  failure?:
    | "batch"
    | "slow batch"
    | "one pull"
    | "second page"
    | "server fault"
    | "resource limit",
  onBatch?: () => void,
  capacity = 1_200,
) {
  let broken = failure;
  const governed = createHarness({ capacity });
  const overrides = new Map<number, Record<string, unknown>>();
  const movedOnCompare = new Map<number, string>();
  const facts = (number: number) =>
    pullData({
      number,
      isDraft: true,
      url: `https://forge.example/example-owner/sample/pull/${number}`,
      headRefOid: headOf(number),
      headRef: { target: { oid: headOf(number), statusCheckRollup: null } },
      baseRef: { target: { oid: BASE, file: null } },
      reviewThreads: { ...list([]), totalCount: 0 },
      ...overrides.get(number),
    });
  const identity = {
    databaseId: REPO_ID,
    owner: { databaseId: OWNER_ID },
    nameWithOwner: "Example-Owner/Sample",
  };
  let requests = 0;
  let comparisons = 0;
  let faults = 0;
  const faultyTransport = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "sample-token",
    requestId: () => uniqueRequestId("budget-http"),
    clock: governed.clock,
    budget: governed.budget,
    store: governed.store,
    async fetch() {
      faults++;
      return new Response(null, { status: 502 });
    },
  });
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key: TRACKER,
    requestId: () => uniqueRequestId("budget"),
    comparisonFiles: true,
    tracksReadiness: () => true,
    async transport(request) {
      const { operation, query, variables } = request;
      requests++;
      if (delayMs > 0) await governed.clock.advance(delayMs);
      if (broken === "second page" && variables.threads === "second-page")
        return refused("quota-wait");
      if (operation === "JigCompareFiles") {
        comparisons++;
        return success({
          base_commit: { sha: BASE },
          merge_base_commit: { sha: BASE },
          files: [],
        });
      }
      if (operation === "JigPullComparison") {
        const number = Number(variables.number);
        const head = movedOnCompare.get(number);
        if (head) {
          movedOnCompare.delete(number);
          overrides.set(number, {
            headRefOid: head,
            headRef: { target: { oid: head, statusCheckRollup: null } },
          });
        }
      }
      const aliases = [
        ...query.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g),
      ];
      if (aliases.length > 0 && broken === "batch")
        return refused("invalid-reply");
      if (aliases.length > 0 && broken === "slow batch") {
        await governed.clock.advance(10_001);
        return refused("invalid-reply");
      }
      if (aliases.length > 0) onBatch?.();
      const names = aliases.map(([, , number]) => Number(number));
      const hasBrokenPull = names.includes(2) || variables.number === 2;
      if (hasBrokenPull && broken === "server fault")
        return faultyTransport.send(request);
      const failed = aliases.length > 0 && broken === "one pull";
      const data = {
        repository: {
          ...identity,
          ...(aliases.length
            ? Object.fromEntries(
                aliases.map(([, alias, number]) => [
                  String(alias),
                  facts(Number(number)),
                ]),
              )
            : { pullRequest: facts(Number(variables.number)) }),
          ...(failed ? { pull1: null } : { file: null }),
        },
      };
      if (broken === "resource limit" && hasBrokenPull) {
        const field =
          aliases.find(([, , number]) => number === "2")?.[1] ?? "pullRequest";
        return success(
          {
            repository: {
              ...data.repository,
              [field]: { ...facts(2), title: null },
            },
          },
          [{ type: "RESOURCE_LIMIT", path: ["repository", field, "title"] }],
        );
      }
      return failed
        ? success(data, [{ path: ["repository", "pull1"] }])
        : success(data);
    },
  });
  return {
    reader,
    overrides,
    movedOnCompare,
    failWith: (mode: typeof broken) => {
      broken = mode;
    },
    clock: governed.clock,
    faults: () => faults,
    governed,
    faultyTransport,
    counts: () => ({ comparisons, requests }),
  };
}

type IntakeStorage = ReturnType<typeof openIntakeStorage>["storage"];

/** The storage, counting the writes each call to keep reads together takes. */
function gathering(storage: IntakeStorage) {
  const batches: number[] = [];
  let count = 0;
  const counted =
    <Input extends unknown[], Output>(write: (...input: Input) => Output) =>
    (...input: Input) => {
      count += 1;
      return write(...input);
    };
  const writes = {
    ...storage,
    recordTrustedRead: counted(storage.recordTrustedRead),
    recordTrustedAbsence: counted(storage.recordTrustedAbsence),
    recordCoverageGap: counted(storage.recordCoverageGap),
    recordReadinessAttempt: counted(storage.recordReadinessAttempt),
  };
  return {
    batches,
    storage: {
      ...storage,
      recordReadsTogether<T>(build: (writes: IntakeStorage) => T): T {
        count = 0;
        const value = build(writes);
        batches.push(count);
        return value;
      },
    },
  };
}

test("the answers of one shared read of pulls are kept together", async () => {
  using database = openIntakeStorage(memoryScratchRoot());
  const { batches, storage } = gathering(database.storage);
  const { reader, clock } = standIn();
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  const lister = createPullLister({
    targets: () => targets.map((target) => storage.captureSourceTarget(target)),
    reader,
    refresher,
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  expect(
    await lister.list(REPOSITORY.repositoryId, new AbortController().signal),
  ).toEqual({ read: 40, holdUntilAtMs: null });
  expect(batches).toEqual(
    Array.from({ length: 40 / PULL_BATCH_SIZE }, () => PULL_BATCH_SIZE),
  );
  for (const { partition, target, number } of targets)
    expect(storage.sourceItem(partition, target)).toMatchObject({
      headSha: headOf(number),
    });
});

test("40 open pulls stay inside the hourly budget with fresh evidence", async () => {
  // Thousands of commits, none of which has to survive a crash.
  using database = openIntakeStorage(memoryScratchRoot());
  const { storage } = database;
  const { reader, clock, counts } = standIn();
  const nowMs = clock.wallMs;
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs,
  });
  const lister = createPullLister({
    targets: () => targets.map((target) => storage.captureSourceTarget(target)),
    reader,
    refresher,
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  const signal = new AbortController().signal;
  for (let pass = 0; pass < 40; pass++) {
    expect(await lister.list(REPOSITORY.repositoryId, signal)).toEqual({
      read: 40,
      holdUntilAtMs: null,
    });
    for (const { partition, target, number } of targets)
      expect(storage.sourceItem(partition, target)).toMatchObject({
        headSha: headOf(number),
        // Drafts stay on show past the slower poll.
        readinessExpiresAtMs: nowMs() + 420_000,
      });
    await clock.advance(90_000);
  }
  expect(counts()).toEqual({ comparisons: 40, requests: 281 });
}, 90_000);

test.each([
  { pageCount: 11, replay: "unchanged" },
  { pageCount: 11, replay: "changed first page" },
  { pageCount: 11, replay: "missing last page" },
  { pageCount: 20, replay: "out of request budget" },
])(
  "$pageCount pages of checks and resolved threads with replay $replay",
  async ({ pageCount, replay }) => {
    const governed = createHarness();
    const pageSize = 100;
    let requests = 0;
    const pageOf = <T>(cursor: unknown, node: (index: number) => T) => {
      const page = Number(cursor ?? 0);
      return list(
        Array.from({ length: pageSize }, (_, index) =>
          node(page * pageSize + index),
        ),
        page + 1 < pageCount ? String(page + 1) : undefined,
      );
    };
    const headPage = (cursor: unknown, changed = false) => ({
      target: {
        oid: HEAD,
        statusCheckRollup: {
          contexts: pageOf(cursor, (index) => ({
            __typename: "CheckRun",
            databaseId: index + 1,
            name: "gates",
            isRequired: true,
            status: "COMPLETED",
            conclusion: changed && index === 0 ? "FAILURE" : "SUCCESS",
          })),
        },
      },
    });
    const reader = createGithubReader({
      forgeId: FORGE,
      repositories: [REPOSITORY],
      scope: {
        check: async () => ({ kind: "served", authorityGeneration: 1 }),
      },
      governed,
      key: TRACKER,
      requestId: () => uniqueRequestId("paged-checks"),
      tracksReadiness: () => true,
      async transport({ operation, variables }) {
        requests++;
        if (operation === "JigPullCheckReplay") {
          const pages: Record<string, unknown> = {};
          for (let index = 0; index < pageCount; index++) {
            const cursor = index === 0 ? null : String(index);
            expect(variables[`check${index}`]).toBe(cursor);
            if (replay === "missing last page" && index === pageCount - 1)
              continue;
            pages[`checkPage${index}`] = headPage(
              cursor,
              replay === "changed first page",
            );
          }
          return pullAnswer({ baseRef: { target: { oid: BASE } }, ...pages });
        }
        const { checks, threads } = variables;
        return pullAnswer({
          baseRef: { target: { oid: BASE, file: null } },
          mergeable: "MERGEABLE",
          reviewDecision: null,
          reviewThreads: {
            ...pageOf(threads, (index) => ({
              id: `thread-${index}`,
              isResolved: true,
            })),
            totalCount: pageCount * pageSize,
          },
          headRef: headPage(checks),
        });
      },
    });
    const answer = await reader.read(PULL);
    if (replay === "unchanged") {
      assert(answer.ok && answer.value.kind === "found");
      const { coverage, pullReadiness, reads } = answer.value;
      const observation = reads.find(
        (read) => read.kind === "forge",
      )?.observation;
      assert(observation && pullReadiness);
      expect(pullReadiness.checks).toHaveLength(pageCount * pageSize);
      expect(
        judgePull(observation, pullReadiness, coverage === "complete"),
      ).toMatchObject({
        checks: "passed",
        reasons: [],
      });
    } else {
      const problem =
        replay === "changed first page"
          ? { code: "source-moved", retireReadiness: true }
          : { code: "incomplete-read" };
      assert(!answer.ok);
      expect(answer.failure).toMatchObject(problem);
    }
    expect(requests).toBe(
      replay === "out of request budget" ? 20 : pageCount + 1,
    );
  },
);

test.each([
  { name: "a standalone read", count: 1, mode: undefined },
  { name: "a batch continuation", count: 2, mode: undefined },
  { name: "a fallback after a failed batch", count: 2, mode: "batch" as const },
])(
  "$name preserves the send before a later budget refusal",
  async ({ count, mode }) => {
    const { reader, overrides, counts } = standIn(0, mode, undefined, 1);
    overrides.set(1, {
      reviewThreads: {
        nodes: [],
        totalCount: 0,
        pageInfo: { hasNextPage: true, endCursor: "second-page" },
      },
    });
    const [first] = await reader.readPulls(
      REPOSITORY.repositoryId,
      targets.slice(0, count),
    );
    expect(counts().requests).toBe(1);
    assert(first && !first.ok);
    expect(first.failure.code).toBe("budget-exhausted");
    expect(readSent(first.failure)).toBe(true);
  },
);

test.each(["background", "repair"] as const)(
  "a %s readiness failure records when the last page was sent",
  async (lane) => {
    using database = openIntakeStorage();
    const { storage, db } = database;
    const { reader, clock, overrides, counts } = standIn(2_000, "second page");
    overrides.set(1, {
      reviewThreads: {
        nodes: [],
        totalCount: 0,
        pageInfo: { hasNextPage: true, endCursor: "second-page" },
      },
    });
    const first = targets[0];
    assert(first);
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: clock.wallMs,
    });
    await clock.advance(60_000 - (clock.wallMs() % 60_000) - 3_000);
    const start = clock.wallMs();
    const read =
      lane === "background"
        ? refresher.refreshBatch([first], (batch) =>
            reader.readPulls(REPOSITORY.repositoryId, batch),
          )
        : refresher
            .refresh(first, undefined, "repair")
            .then((result) => [result]);
    expect(await read).toMatchObject([
      { kind: "unread", reason: "quota-wait" },
    ]);
    expect(counts().requests).toBe(2);
    expect(clock.wallMs()).toBe(start + 4_000);
    const attempt = db.query(
      "SELECT json_extract(body, '$.asked') AS asked FROM event_record WHERE p=? AND family='readiness-attempt' AND entity=? ORDER BY revision DESC LIMIT 1",
    );
    expect(attempt.get(first.partition, first.target)).toEqual({
      asked: start + 2_000,
    });
  },
);

async function expectSkippedReadiness(
  reason: "budget-exhausted" | "breaker-open",
) {
  using database = openIntakeStorage();
  const { db } = database;
  const { batches, storage } = gathering(database.storage);
  const count = PULL_POLL_LIMIT + 2;
  const moved = JSON.stringify(["pull", 50]);
  for (let number = 1; number <= count; number++)
    db.run(
      `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
      family_revision,evidence_rev,presence,author)
      VALUES (?,?,'pull','open',?,?,'{}',1,'{}','robot')`,
      [
        PULL.partition,
        JSON.stringify(["pull", number]),
        String(REPO_ID),
        number,
      ],
    );
  const { reader, clock, counts } = standIn(0, undefined, undefined, 0);
  const at = clock.wallMs();
  const normal = new Set(
    storage
      .pullsToRead(PULL.partition, "example-owner/sample", at, ["robot"])
      .map(({ target }) => target),
  );
  const due = storage.capturePullsToRead(
    PULL.partition,
    "example-owner/sample",
    at,
    ["robot"],
  );
  const beyondBatch = due[PULL_BATCH_SIZE];
  const beyondPassLimit = due.find(({ target }) => !normal.has(target));
  assert(beyondBatch && beyondPassLimit);
  expect(
    due.findIndex(({ target }) => target === moved),
  ).toBeGreaterThanOrEqual(PULL_BATCH_SIZE);

  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  const lister = createPullLister({
    targets: () => due,
    reader: {
      readPulls(repositoryId, batch, signal) {
        deliver(storage, { ...PULL, target: moved });
        return reason === "breaker-open"
          ? Promise.resolve(
              batch.map(() => unread(reason, clock.wallMs() + 900_000)),
            )
          : reader.readPulls(repositoryId, batch, signal);
      },
    },
    refresher,
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  const listed = await lister.list(
    REPOSITORY.repositoryId,
    new AbortController().signal,
  );
  expect(listed).toMatchObject({ read: 0, short: true });
  // Each skipped pull keeps when the poll goes on.
  const next = listed.holdUntilAtMs;
  expect(next).toBe(reason === "breaker-open" ? at + 900_000 : null);
  expect(counts().requests).toBe(0);
  const attempts = db.query(
    "SELECT json_extract(body, '$.since') AS since, json_extract(body, '$.asked') AS asked, json_extract(body, '$.next') AS next FROM event_record WHERE p=? AND family='readiness-attempt' AND entity=?",
  );
  expect(attempts.get(PULL.partition, beyondBatch.target)).toEqual({
    since: at,
    asked: null,
    next,
  });
  expect(attempts.get(PULL.partition, beyondPassLimit.target)).toEqual({
    since: at,
    asked: null,
    next,
  });
  expect(attempts.get(PULL.partition, moved)).toBeNull();
  // The skipped pulls are kept as one decision, after the batch's own.
  expect(batches).toEqual([PULL_BATCH_SIZE, due.length - PULL_BATCH_SIZE]);
}

test("a spent pull batch starts the wait for later due pulls without sending for them", () =>
  expectSkippedReadiness("budget-exhausted"));

test("an open breaker starts the wait for later due pulls without sending for them", () =>
  expectSkippedReadiness("breaker-open"));

test("a slow batch gives each comparison its own deadline and preserves the first page time", async () => {
  const { reader, clock } = standIn(1_000);
  const startedAtMs = clock.wallMs();
  const answers = await reader.readPulls(
    REPOSITORY.repositoryId,
    targets.slice(0, 8),
  );
  expect(answers).toHaveLength(8);
  for (const [index, answer] of answers.entries())
    expect(answer).toMatchObject({
      ok: true,
      value: {
        reads: [{ observation: { observedAtMs: startedAtMs } }],
        pullReadiness: { changedFiles: { headSha: headOf(index + 1) } },
      },
    });
});

test("a failed batch cannot hold back a newer delivery", async () => {
  using database = openIntakeStorage();
  const { storage } = database;
  const { reader, clock } = standIn();
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  const result = await refresher.refreshBatch([PULL], async () => {
    deliver(storage, PULL);
    throw new Error("transport failed");
  });
  expect(result).toMatchObject([{ kind: "unread", reason: "stale-evidence" }]);
});

test.each([
  // The query, three requests for each of the three pulls, the change areas.
  ["batch", 11],
  ["slow batch", 11],
  // The query, two requests for each pull, one alone again, the change areas.
  ["one pull", 9],
] as const)(
  "a refused %s holds back no pull that answers alone",
  async (broken, requests) => {
    using database = openIntakeStorage();
    const { storage } = database;
    const { reader, clock, counts } = standIn(0, broken);
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: clock.wallMs,
    });
    const batch = targets.slice(0, 3);
    const results = await refresher.refreshBatch(batch, (idle) =>
      reader.readPulls(REPOSITORY.repositoryId, idle),
    );
    expect(results).toEqual(batch.map(() => ({ kind: "refreshed" })));
    for (const { partition, target, number } of batch)
      expect(storage.sourceItem(partition, target)).toMatchObject({
        headSha: headOf(number),
      });
    expect(counts().requests).toBe(requests);
  },
);

test("a delivery during the shared read is read again in the same pass", async () => {
  using database = openIntakeStorage();
  const { storage } = database;
  const batch = targets.slice(0, 3);
  const moved = targets[1];
  assert(moved);
  const { reader, clock, counts } = standIn(0, undefined, () => {
    deliver(storage, moved);
  });
  const refresher = createSourceRefresher({
    storage,
    readers: [
      {
        ...reader,
        async read(target, signal, priority) {
          return priority === "repair"
            ? reader.read(target, signal, priority)
            : unread("budget-exhausted", clock.wallMs() + 3_000_000);
        },
      },
    ],
    nowMs: clock.wallMs,
  });
  expect(
    await refresher.refreshBatch(batch, (idle) =>
      reader.readPulls(REPOSITORY.repositoryId, idle),
    ),
  ).toEqual(batch.map(() => ({ kind: "refreshed" })));
  expect(storage.sourceItem(moved.partition, moved.target)).toMatchObject({
    headSha: headOf(moved.number),
  });
  expect(counts()).toEqual({ comparisons: 3, requests: 9 });
});

test.each(["budget-exhausted", "quota-wait"] as const)(
  "a background %s does not hold a pending repair read",
  async (reason) => {
    using database = openIntakeStorage();
    const { storage } = database;
    const { reader, clock } = standIn();
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: clock.wallMs,
    });
    deliver(storage, PULL);
    const retryAtMs = clock.wallMs() + 60_000;
    expect(
      await refresher.refreshBatch([PULL], async () => [
        unread(reason, retryAtMs),
      ]),
    ).toEqual([{ kind: "unread", reason, holdUntilAtMs: retryAtMs }]);
    expect(
      await refresher.refreshPending(PULL.partition, { limit: 1 }),
    ).toMatchObject([{ target: PULL.target, result: { kind: "refreshed" } }]);
  },
);

test("a comparison that moves during a shared read is read again in the same pass", async () => {
  using database = openIntakeStorage();
  const { storage } = database;
  const { reader, clock, movedOnCompare, counts } = standIn();
  const batch = targets.slice(0, 3);
  const moved = batch[1];
  assert(moved);
  const head = "e".repeat(40);
  movedOnCompare.set(moved.number, head);
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  expect(
    await refresher.refreshBatch(batch, (idle) =>
      reader.readPulls(REPOSITORY.repositoryId, idle),
    ),
  ).toEqual(batch.map(() => ({ kind: "refreshed" })));
  expect(storage.sourceItem(moved.partition, moved.target)).toMatchObject({
    headSha: head,
    // A draft without a finding is quiet: two minutes past its slower poll.
    readinessExpiresAtMs: clock.wallMs() + 420_000,
  });
  expect(counts()).toEqual({ comparisons: 4, requests: 11 });
});

test.each(["server fault", "resource limit"] as const)(
  "a pull that repeatedly hits a %s leaves its neighbors readable",
  async (broken) => {
    using database = openIntakeStorage();
    const { storage } = database;
    const { reader, clock, faults, failWith, overrides } = standIn();
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: clock.wallMs,
    });
    const batch = targets.slice(0, 3);
    const poll = (items: readonly SourceTarget[]) =>
      refresher.refreshBatch(items, (idle) =>
        reader.readPulls(REPOSITORY.repositoryId, idle),
      );
    for (const { number } of batch)
      overrides.set(number, {
        isDraft: false,
        mergeable: "MERGEABLE",
        reviewDecision: null,
      });
    expect(await poll(batch)).toEqual(batch.map(() => ({ kind: "refreshed" })));
    await clock.advance(90_000);
    failWith(broken);
    const first = poll(batch);
    // The batch fails, then the pull alone, then its repeat.
    for (let step = 0; step < 4; step++) await clock.advance(500);
    expect(await first).toMatchObject([
      { kind: "refreshed" },
      {
        kind: "unread",
        holdUntilAtMs: expect.any(Number),
        reason: broken === "server fault" ? "server-fault" : "incomplete-read",
      },
      { kind: "refreshed" },
    ]);
    // The batch once, and the pull alone with one repeat.
    if (broken === "server fault") expect(faults()).toBe(3);

    const dueNow = () =>
      storage.pullsToRead(
        PULL.partition,
        "example-owner/sample",
        clock.wallMs(),
        ["person-501"],
      );
    // The next poll asks for it again, and the one after that leaves it out.
    await clock.advance(90_000);
    expect(dueNow()).toHaveLength(3);
    const second = poll(dueNow());
    for (let step = 0; step < 4; step++) await clock.advance(500);
    expect(
      (await second).filter(({ kind }) => kind === "refreshed"),
    ).toHaveLength(2);
    await clock.advance(90_000);
    const due = dueNow();
    expect(due.map(({ target }) => target)).toEqual([
      '["pull",1]',
      '["pull",3]',
    ]);
    expect(await poll(due)).toEqual([
      { kind: "refreshed" },
      { kind: "refreshed" },
    ]);
  },
);

test("an outage that another read meets holds the pull reads too", async () => {
  const { reader, governed, faultyTransport, counts } = standIn();
  const { clock } = governed;
  const request = {
    operation: "JigIssues",
    query: "query JigIssues { viewer { login } }",
    variables: {},
    destination: "https://api.github.com/graphql",
  };
  const listing = governedCall(governed, {
    key: TRACKER,
    cost: 1,
    deadline: startDeadline(clock, { allowancesMs: [10_000] }),
    requestId: uniqueRequestId("listing"),
    send: ({ deadline }) => faultyTransport.send({ ...request, deadline }),
  });
  for (let step = 0; step < 4; step++) await clock.advance(500);
  expect(await listing).toMatchObject({ ok: false });
  expect(
    await reader.readPulls(REPOSITORY.repositoryId, targets.slice(0, 2)),
  ).toMatchObject([
    { ok: false, failure: { code: "breaker-open" } },
    { ok: false, failure: { code: "breaker-open" } },
  ]);
  expect(counts().requests).toBe(0);
});

test("one server fault on the read of a single pull is repeated at once", async () => {
  const { clock, budget, store } = createHarness({ capacity: 10 });
  let sent = 0;
  const { send } = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "sample-token",
    requestId: () => uniqueRequestId("single-http"),
    clock,
    budget,
    store,
    async fetch() {
      sent++;
      return sent === 1
        ? new Response(null, { status: 502 })
        : Response.json({ data: { repository: null } });
    },
  });
  const answer = send({
    operation: "JigPullReadiness",
    query: "query JigPullReadiness { viewer { login } }",
    variables: {},
    destination: "https://api.github.com/graphql",
    deadline: startDeadline(clock, { allowancesMs: [10_000] }),
  });
  await clock.advance(0);
  await clock.advance(1_000);
  expect(await answer).toMatchObject({ kind: "success" });
  expect(sent).toBe(2);
});

test("a lightweight poll preserves a refusal before the transport sends", async () => {
  const governed = createHarness();
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key: TRACKER,
    requestId: () => uniqueRequestId("unsent-mergeability"),
    async transport(request) {
      request.onSend?.(null);
      return refused("quota-wait");
    },
  });
  const result = await reader.readMergeability([
    { repositoryId: REPOSITORY.repositoryId, numbers: [1] },
  ]);
  assert(!result.ok);
  expect(readSent(result.failure)).toBe(false);
});

test("a full readiness read keeps the time of its HTTP retry", async () => {
  const governed = createHarness({ capacity: 10 });
  const { clock, budget, store } = governed;
  const sent: number[] = [];
  const { send } = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "sample-token",
    requestId: () => uniqueRequestId("single-http"),
    clock,
    budget,
    store,
    async fetch() {
      sent.push(clock.wallMs());
      return new Response(null, { status: 502 });
    },
  });
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key: TRACKER,
    requestId: () => uniqueRequestId("single-pull"),
    tracksReadiness: () => true,
    transport: send,
  });
  const first = targets[0];
  assert(first);
  const started = clock.wallMs();
  const answer = reader.read(first, undefined, "repair");
  await clock.advance(0);
  await clock.advance(1_000);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBeGreaterThan(started);
  expect(await answer).toMatchObject({
    ok: false,
    failure: { code: "server-fault" },
    readinessRequestAtMs: sent[1],
  });
});

test("drafts and pulls waiting for review poll less often, but a check delivery makes its pull due immediately", async () => {
  using database = openIntakeStorage();
  const { storage } = database;
  const { reader, clock, overrides } = standIn();
  const [draft, active, quiet] = targets;
  if (!draft || !active || !quiet) throw new Error("Missing test pulls");
  overrides.set(active.number, {
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
  });
  overrides.set(quiet.number, { isDraft: false });
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  const polls = () =>
    storage.pullsToRead(
      PULL.partition,
      "example-owner/sample",
      clock.wallMs(),
      ["person-501"],
    );
  const lister = createPullLister({
    targets: () => polls().map((target) => storage.captureSourceTarget(target)),
    reader,
    refresher,
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  await refresher.refreshBatch([draft, active, quiet], (idle) =>
    reader.readPulls(REPOSITORY.repositoryId, idle),
  );
  await clock.advance(90_000);
  expect(polls().map(({ target }) => target)).toEqual([active.target]);

  const check = {
    partition: draft.partition,
    target: JSON.stringify(["commit", headOf(draft.number)]),
  };
  deliver(storage, check);
  expect(
    storage.pendingSourceRefreshes(PULL.partition, 10, clock.wallMs()),
  ).toContainEqual({
    partition: draft.partition,
    target: draft.target,
    holdUntilAtMs: null,
  });
  expect(polls().map(({ target }) => target)).toContain(draft.target);
  const signal = new AbortController().signal;
  expect(await lister.list(REPOSITORY.repositoryId, signal)).toMatchObject({
    read: 2,
  });
  await clock.advance(5 * 60_000);
  expect(polls().map(({ target }) => target)).toContain(quiet.target);
});

describe("a managed pull's repair read with the background share spent", () => {
  /** Only pull 2 is the Hub's own, and only its reads may use the reserve. */
  function open() {
    const database = openIntakeStorage();
    let nowMs = CLOCK_MS;
    const asked: string[] = [];
    const refresher = createSourceRefresher({
      storage: database.storage,
      nowMs: () => nowMs,
      readers: [
        {
          subjectOf: () => ({
            kind: "repository",
            forgeId: FORGE,
            ownerId: REPOSITORY.ownerId,
            repoId: REPOSITORY.repositoryId,
          }),
          isManaged: ({ target }: SourceTarget) => target === '["pull",2]',
          async read({ target }, _signal, priority) {
            asked.push(target);
            return priority === "repair"
              ? { ok: true, value: { kind: "absent", authorityGeneration: 1 } }
              : unread("budget-exhausted", nowMs + 3_000_000);
          },
        } as Partial<SourceReader> as SourceReader,
      ],
    });
    const pull = (number: number) => ({
      partition: PULL.partition,
      target: JSON.stringify(["pull", number]),
    });
    return {
      ...database,
      asked,
      pull,
      wait: (ms: number) => {
        nowMs += ms;
      },
      pass: (limit = 10) => refresher.refreshPending(PULL.partition, { limit }),
    };
  }

  test("pages past a page of background work its spent quota skips", async () => {
    using database = openIntakeStorage();
    const { storage } = database;
    const asked: string[] = [];
    const refresher = createSourceRefresher({
      storage,
      nowMs: () => CLOCK_MS,
      readers: [
        {
          subjectOf: () => ({
            kind: "repository",
            forgeId: FORGE,
            ownerId: REPOSITORY.ownerId,
            repoId: REPOSITORY.repositoryId,
          }),
          isManaged: ({ target }: SourceTarget) => target === '["pull",501]',
          async read({ target }) {
            asked.push(target);
            return target === '["pull",501]'
              ? { ok: true, value: { kind: "absent", authorityGeneration: 1 } }
              : unread("budget-exhausted", CLOCK_MS + 3_000_000);
          },
        } as Partial<SourceReader> as SourceReader,
      ],
    });
    for (let number = 1; number <= 501; number += 1)
      deliver(storage, {
        partition: PULL.partition,
        target: JSON.stringify(["pull", number]),
      });
    expect(
      await refresher.refreshPending(PULL.partition, { limit: 10 }),
    ).toContainEqual({
      partition: PULL.partition,
      target: '["pull",501]',
      result: { kind: "absent" },
    });
    expect(asked).toContain('["pull",501]');
  });

  test("does not wait behind another pull's background read", async () => {
    const hub = open();
    using _ = hub;
    for (const number of [1, 2]) deliver(hub.storage, hub.pull(number));
    expect(await hub.pass(1)).toMatchObject([
      { target: '["pull",2]', result: { kind: "absent" } },
    ]);
    await hub.pass();
    expect(hub.asked).toEqual(['["pull",2]', '["pull",1]']);
  });

  test("still uses the reserve after a short hold ended", async () => {
    const hub = open();
    using _ = hub;
    deliver(hub.storage, hub.pull(2));
    const captured = hub.storage.captureSourceTarget(hub.pull(2));
    hub.storage.recordCoverageGap({
      ...hub.pull(2),
      watermark: captured.watermark,
      reason: "quota-wait",
      observedAtMs: CLOCK_MS,
      holdUntilAtMs: CLOCK_MS + 60_000,
    });
    expect(await hub.pass()).toEqual([]);
    hub.wait(60_000);
    expect(await hub.pass()).toMatchObject([{ result: { kind: "absent" } }]);
  });
});
