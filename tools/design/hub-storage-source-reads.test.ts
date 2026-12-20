import { expect, test } from "bun:test";
import { openHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  fixture,
  grant,
  offer,
  propagate,
  unchanged,
} from "./hub-storage-fixture.ts";
import {
  approvedBy,
  checkRead,
  delivery,
  issue,
  issueRead,
  pull,
  pullRead,
  readCommit,
  readNow,
  sha,
} from "./hub-storage-read-fixture.ts";

const stale = { ok: false, code: "stale-evidence" } as const;

test("a delivery landing between capture and write refuses the read", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.captureSourceTarget(pull)).toEqual({ ...pull, watermark: 0 });
  expect(store.recordWebhookDelivery(delivery(pull, "first"))).toEqual(
    accepted,
  );
  const captured = store.captureSourceTarget(pull);
  expect(captured).toEqual({ ...pull, watermark: 1 });
  expect(store.recordWebhookDelivery(delivery(pull, "second"))).toEqual(
    accepted,
  );
  expect(store.recordTrustedRead(readCommit(captured, [pullRead()]))).toEqual(
    stale,
  );
  expect(store.sourceItem(pull.partition, pull.target)).toBeUndefined();
  expect(f.db.query("SELECT COUNT(*) FROM observation").values()).toEqual([
    [0],
  ]);
  readNow(store, pull, [pullRead()]);
  // The same capture cannot certify a second write either.
  expect(
    store.recordTrustedRead(
      readCommit({ ...pull, watermark: 2 }, [pullRead()]),
    ),
  ).toEqual(stale);
  expect(store.sourceItem(pull.partition, pull.target)).toMatchObject({
    headSha: sha("a"),
    state: "open",
  });
});

test("a trusted read leaves one obligation that makes the target eligible", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const commit = {
    partition: pull.partition,
    target: `["commit","${sha("a")}"]`,
  };
  readNow(store, commit, [
    checkRead("build", "passed"),
    checkRead("lint", "passed"),
  ]);
  const position = store.nextSourceInvalidation(commit.partition);
  expect(position).toEqual({ ...commit, watermark: 1 });
  if (!position) throw new TypeError("expected one obligation");
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 1_100)).toEqual(accepted);
  expect(store.nextSourceInvalidation(commit.partition)).toBeUndefined();
  expect(
    offer(store, "checked", position, {
      kind: "branch",
      sourceInstanceId: "forge",
      repositoryId: "repository",
      ref: "refs/heads/topic",
    }),
  ).toEqual(accepted);
});

test("the Hub allocates rising revisions, so reviews sharing a timestamp survive", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  for (const review of ["one", "two"])
    expect(
      store.recordWebhookDelivery(delivery(pull, `review-${review}`)),
    ).toEqual(accepted);
  expect(store.captureSourceTarget(pull).watermark).toBe(2);
  const reviews = (ids: string[]) => [
    pullRead({ approvalEvidence: approvedBy(ids) }),
  ];
  readNow(store, pull, reviews(["one"]), { sourceUpdatedAtMs: 900 });
  readNow(store, pull, reviews(["one", "two"]), { sourceUpdatedAtMs: 900 });
  const recorded = f.db
    .query<{ revision: number; body: string }, []>(
      "SELECT revision,body FROM event_record WHERE family='approval' ORDER BY revision",
    )
    .all();
  expect(recorded.map(({ revision }) => revision)).toEqual([900, 901]);
  expect(
    JSON.parse(recorded[1]?.body ?? "null").events.map(
      ({ reviewId }: { reviewId: string }) => reviewId,
    ),
  ).toEqual(["one", "two"]);
  // An older source clock still moves the revision forward.
  readNow(store, pull, reviews(["one", "two"]), { sourceUpdatedAtMs: 10 });
  expect(
    store.sourceItem(pull.partition, pull.target)?.families.comparison,
  ).toEqual({ revision: 902, trust: "trusted", coverage: "complete" });
  // A review counts its own corrections, which are no revisions of the pull.
  const evidence = approvedBy(["one", "two"]);
  const events = evidence.events.map((event) => ({
    ...event,
    revision: Number.MAX_SAFE_INTEGER,
  }));
  for (const revision of [903, 904]) {
    readNow(store, pull, [
      pullRead({ approvalEvidence: { ...evidence, events } }),
    ]);
    expect(
      store.sourceItem(pull.partition, pull.target)?.families.comparison
        ?.revision,
    ).toBe(revision);
  }
});

test("refuses answers that do not belong to the captured target", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const captured = store.captureSourceTarget(pull);
  const commit = { ...captured, target: `["commit","${sha("a")}"]` };
  const link = {
    producer: "forge",
    scope: "repository",
    factFamily: "closing-references",
    relation: "closes",
    peers: [],
  } as const;
  for (const input of [
    readCommit(captured, []),
    readCommit({ ...captured, target: '["commit","short"]' }, []),
    readCommit(commit, [], { coverage: "partial" }),
    readCommit(commit, [], { links: [link] }),
    readCommit(captured, [pullRead({ prNumber: 8 })]),
    readCommit(captured, [issueRead()]),
    readCommit(captured, [pullRead(), pullRead()]),
    readCommit(captured, [pullRead({ headSha: "short" })]),
    readCommit(commit, [checkRead("build", "passed")], { links: [link] }),
  ])
    expect(() => store.recordTrustedRead(input)).toThrow(
      expect.objectContaining({ code: "invalid-input" }),
    );
  expect(store.captureSourceTarget(pull).watermark).toBe(0);
});

test("duplicate, reordered and interrupted deliveries converge on one state", () => {
  const facts = { title: "Change", pullLabels: ["ready"] };
  const run = (identities: readonly string[], interrupt: boolean) => {
    using f = fixture();
    let store = openHubStorage(f.config);
    const reopen = () => {
      store[Symbol.dispose]();
      store = openHubStorage(f.config);
    };
    for (const identity of identities) {
      store.recordWebhookDelivery(delivery(pull, identity));
      // The process dies before the work partition is told.
      if (interrupt) reopen();
    }
    readNow(store, pull, [pullRead(facts)]);
    const applied: number[] = [];
    for (
      let next = store.nextSourceInvalidation(pull.partition);
      next;
      next = store.nextSourceInvalidation(pull.partition)
    ) {
      expect(store.applySourceInvalidation(next)).toEqual(accepted);
      if (interrupt) {
        // The process dies between the two partitions.
        reopen();
        expect(store.nextSourceInvalidation(pull.partition)).toEqual(next);
        expect(store.applySourceInvalidation(next)).toEqual(unchanged);
      }
      expect(store.confirmSourceInvalidation(next, 1_200)).toEqual(accepted);
      applied.push(next.watermark);
    }
    const state = {
      item: store.sourceItem(pull.partition, pull.target),
      fence: store.captureSourceTarget(pull).watermark,
      pending: store.pendingSourceRefreshes(pull.partition, 10),
      work: f.db
        .query("SELECT source_p,target,applied,value_body FROM work_input")
        .all(),
      applied,
    };
    store[Symbol.dispose]();
    return state;
  };
  const once = run(["opened", "labelled"], false);
  expect(once.item).toMatchObject({ title: "Change", labels: ["ready"] });
  expect(once.fence).toBe(3);
  expect(once.applied).toEqual([1, 2, 3]);
  expect(once.pending).toEqual([]);
  expect(run(["labelled", "opened"], false)).toEqual(once);
  expect(run(["opened", "opened", "labelled", "opened"], false)).toEqual(once);
  expect(run(["labelled", "opened", "labelled"], true)).toEqual(once);
});

test("queues targets whose newest invalidation is not a trusted read", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const second = { ...pull, target: '["pull",8]' };
  const queue = (limit = 10) =>
    store.pendingSourceRefreshes(pull.partition, limit);
  expect(store.recordWebhookDelivery(delivery(second, "b"))).toEqual(accepted);
  expect(store.recordWebhookDelivery(delivery(pull, "a"))).toEqual(accepted);
  expect(
    store.recordSourceObservation({
      trust: "connector",
      coverage: "complete",
      kind: "forge",
      repositoryId: "repository",
      observation: {
        ...pullRead({ prNumber: 9 }).observation,
        sourceRevision: 1,
      },
    }),
  ).toEqual(accepted);
  const waiting = { holdUntilAtMs: null };
  expect(queue()).toEqual([
    { ...second, ...waiting },
    { ...pull, ...waiting },
    { ...pull, target: '["pull",9]', ...waiting },
  ]);
  // A target that keeps changing does not lose its place.
  expect(store.recordWebhookDelivery(delivery(second, "c"))).toEqual(accepted);
  expect(queue(1)).toEqual([{ ...second, ...waiting }]);
  readNow(store, second, [pullRead({ prNumber: 8 })]);
  expect(queue(1)).toEqual([{ ...pull, ...waiting }]);
  expect(store.recordWebhookDelivery(delivery(second, "d"))).toEqual(accepted);
  expect(queue().map(({ target }) => target)).toEqual([
    pull.target,
    '["pull",9]',
    second.target,
  ]);
});

test("a failed read is a coverage gap that a later trusted read closes", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const other = { ...pull, target: '["pull",8]' };
  expect(store.recordWebhookDelivery(delivery(pull, "a"))).toEqual(accepted);
  expect(store.recordWebhookDelivery(delivery(other, "b"))).toEqual(accepted);
  const gap = {
    ...pull,
    reason: "budget-exhausted",
    holdUntilAtMs: 5_000,
    observedAtMs: 1_000,
  } as const;
  expect(store.recordCoverageGap(gap)).toEqual(accepted);
  expect(store.recordCoverageGap(gap)).toEqual(unchanged);
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([gap]);
  expect(store.sourceItem(pull.partition, pull.target)).toBeUndefined();
  expect(store.captureSourceTarget(pull).watermark).toBe(1);
  // A held target waits behind the ones nobody tried yet.
  expect(store.pendingSourceRefreshes(pull.partition, 10)).toEqual([
    { ...other, holdUntilAtMs: null },
    { ...pull, holdUntilAtMs: 5_000 },
  ]);
  const later = {
    ...gap,
    reason: "breaker-open",
    holdUntilAtMs: null,
    observedAtMs: 1_500,
  } as const;
  expect(store.recordCoverageGap(later)).toEqual(accepted);
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([later]);
  // Reported late, so it says nothing new.
  expect(store.recordCoverageGap(gap)).toEqual(unchanged);
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([later]);
  readNow(store, pull, [pullRead({ observedAtMs: 2_000 })]);
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([]);
  // A failure observed before that read cannot reopen the gap.
  expect(store.recordCoverageGap({ ...gap, observedAtMs: 1_900 })).toEqual(
    unchanged,
  );
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([]);
  expect(store.recordCoverageGap({ ...gap, observedAtMs: 2_100 })).toEqual(
    accepted,
  );
  expect(store.openCoverageGaps(pull.partition, 10)).toHaveLength(1);
  // The same holds for a target that never had a gap.
  readNow(store, other, [pullRead({ prNumber: 8, observedAtMs: 2_000 })]);
  expect(
    store.recordCoverageGap({ ...gap, ...other, observedAtMs: 1_900 }),
  ).toEqual(unchanged);
  expect(() =>
    store.recordCoverageGap({ ...gap, reason: "token abc" as never }),
  ).toThrow(expect.objectContaining({ code: "invalid-input" }));
});

test("a commit without checks is a confirmed answer, and evidence for nothing", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const commit = { ...pull, target: `["commit","${sha("a")}"]` };
  const shown = () => {
    const item = store.sourceItem(pull.partition, pull.target);
    return [item?.ciStatus, item?.presence.checks, item?.families.checks];
  };
  const decided = (revision: number) =>
    ({ revision, trust: "trusted", coverage: "complete" }) as const;
  readNow(store, pull, [pullRead()]);
  expect(shown()).toEqual([null, "absent", undefined]);
  readNow(store, commit, [checkRead("build", "passed")]);
  expect(shown()).toEqual(["passed", "value", decided(900)]);
  expect(store.recordWebhookDelivery(delivery(commit, "status"))).toEqual(
    accepted,
  );
  expect(
    store.recordCoverageGap({
      ...commit,
      reason: "scope-unverified",
      holdUntilAtMs: null,
      observedAtMs: 1_500,
    }),
  ).toEqual(accepted);
  const before = store.captureSourceTarget(commit);
  expect(
    store.recordTrustedRead(
      readCommit({ ...before, watermark: 1 }, [], { sourceUpdatedAtMs: 2_000 }),
    ),
  ).toEqual(stale);
  expect(shown()).toEqual(["passed", "value", decided(900)]);
  readNow(store, commit, [], { sourceUpdatedAtMs: 2_000 });
  expect(shown()).toEqual([null, "empty", decided(2_000)]);
  expect(store.pendingSourceRefreshes(pull.partition, 10)).toEqual([]);
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([]);
  // A failure observed before the empty answer cannot open a gap again.
  expect(
    store.recordCoverageGap({
      ...commit,
      reason: "unreachable",
      holdUntilAtMs: null,
      observedAtMs: 1_900,
    }),
  ).toEqual(unchanged);
  for (
    let next = store.nextSourceInvalidation(pull.partition);
    next;
    next = store.nextSourceInvalidation(pull.partition)
  ) {
    expect(store.applySourceInvalidation(next)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(next, 2_100)).toEqual(accepted);
  }
  expect(
    offer(store, "unchecked", store.captureSourceTarget(commit), {
      kind: "branch",
      sourceInstanceId: "forge",
      repositoryId: "repository",
      ref: "refs/heads/topic",
    }),
  ).toEqual(stale);
  // The next answer is newer, whatever the source's own clock says.
  readNow(store, commit, [checkRead("build", "failed")]);
  expect(shown()).toEqual(["failed", "value", decided(2_001)]);
});

test("a signed change to checks ends the readiness of the pulls it heads", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const second = { ...pull, target: '["pull",8]' };
  readNow(store, pull, [pullRead({ approvalEvidence: approvedBy(["one"]) })]);
  readNow(store, second, [pullRead({ prNumber: 8, headSha: sha("c") })]);
  f.db.run("UPDATE source_item SET readiness_expires=9999999");
  const deadlines = () =>
    [pull, second].map(({ partition, target }) => {
      const view = store.sourceItem(partition, target);
      return [view?.readinessExpiresAtMs, view?.approval?.expiresAtMs];
    });
  const commit = { ...pull, target: `["commit","${sha("a")}"]` };
  expect(store.recordWebhookDelivery(delivery(commit, "completed"))).toEqual(
    accepted,
  );
  expect(deadlines()).toEqual([
    [null, 601_000],
    [9_999_999, undefined],
  ]);
});

test("hints and confirmations are separate event families", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    store.recordSourceObservation({
      trust: "connector",
      coverage: "partial",
      kind: "tracker",
      observation: { ...issueRead().observation, sourceRevision: 4 },
    }),
  ).toEqual(accepted);
  readNow(store, issue, [issueRead({ title: "Item" })], {
    coverage: "partial",
  });
  const events = f.db
    .query<{ family: string; binding: string; body: string }, []>(
      "SELECT family,binding,body FROM event_record ORDER BY family",
    )
    .all()
    .map(({ body, ...event }) => ({ ...event, body: JSON.parse(body) }));
  expect(events).toEqual([
    {
      family: "connector-hint",
      binding: issue.target,
      body: {
        version: 1,
        kind: "tracker",
        sourceRevision: 4,
        coverage: "partial",
        factFamilies: ["state"],
        evidenceRevision: 1,
      },
    },
    {
      family: "trusted-confirmation",
      binding: issue.target,
      body: {
        version: 1,
        kind: "tracker",
        sourceRevision: 900,
        coverage: "partial",
        factFamilies: ["state", "title"],
        evidenceRevision: 2,
        sourceUpdatedAtMs: 900,
        capturedWatermark: 1,
      },
    },
  ]);
});
