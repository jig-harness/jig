import { expect, test } from "bun:test";
import {
  type HubStorage,
  inventoryTarget,
  openHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import {
  accepted,
  branch,
  claimInput,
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

/** Tell the work partition every change recorded so far. */
function applyAll(store: HubStorage) {
  for (
    let next = store.nextSourceInvalidation(pull.partition);
    next;
    next = store.nextSourceInvalidation(pull.partition)
  ) {
    expect(store.applySourceInvalidation(next)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(next, 1_100)).toEqual(accepted);
  }
}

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

test("only a trusted refresh completes the receipts covered by its capture", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const receipts = () =>
    f.db
      .query(`SELECT entity, json_extract(body,'$.capturedWatermark') FROM event_record
      WHERE family='delivery-refresh' ORDER BY entity`)
      .values();
  const first = delivery(pull, "first");
  expect(store.recordWebhookDelivery(first)).toEqual(accepted);
  const captured = store.captureSourceTarget(pull);
  expect(store.recordWebhookDelivery(delivery(pull, "second"))).toEqual(
    accepted,
  );
  applyAll(store);
  expect(receipts()).toEqual([]);
  expect(store.recordTrustedRead(readCommit(captured, [pullRead()]))).toEqual(
    stale,
  );
  readNow(store, pull, [pullRead()]);
  expect(receipts()).toEqual([
    ["first", 2],
    ["second", 2],
  ]);
  expect(store.recordWebhookDelivery(first)).toEqual(unchanged);
});

test("a read names the receipt time of each delivery it made good, once", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const received = (name: string, receivedAtMs: number) =>
    store.recordWebhookDelivery({ ...delivery(pull, name), receivedAtMs });
  expect(received("first", 10)).toEqual(accepted);
  expect(received("second", 20)).toEqual(accepted);
  const captured = store.captureSourceTarget(pull);
  expect(store.coveredDeliveries(captured, 0)).toEqual([]);
  readNow(store, pull, [pullRead()]);
  expect([...store.coveredDeliveries(captured, 0)].sort()).toEqual([10, 20]);
  // Only reads observed since then count.
  expect(store.coveredDeliveries(captured, Number.MAX_SAFE_INTEGER)).toEqual(
    [],
  );

  expect(received("third", 30)).toEqual(accepted);
  const later = store.captureSourceTarget(pull);
  readNow(store, pull, [pullRead()]);
  expect(store.coveredDeliveries(later, 0)).toEqual([30]);
});

test("the last whole scan of a scope is told, and none when it never ended", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const scope = { kind: "pulls" } as const;
  expect(store.lastScannedAtMs(pull.partition, scope)).toBeUndefined();
  for (const [entity, body] of [
    ["one", '{"completedAtMs":700}'],
    ["two", '{"completedAtMs":900}'],
    ["open", '{"startedAtMs":950}'],
  ] as const)
    f.db
      .query(
        "INSERT INTO event_record VALUES (?,'inventory-scan',?,1,'{\"kind\":\"pulls\"}',1,?)",
      )
      .run(pull.partition, entity, body);
  expect(store.lastScannedAtMs(pull.partition, scope)).toBe(900);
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
  // A connector's clock can run ahead. It is no revision of a trusted read.
  expect(
    store.recordSourceObservation({
      ...pullRead(),
      trust: "connector",
      coverage: "complete",
      observation: { ...pullRead().observation, sourceRevision: 9_000_000 },
    }),
  ).toEqual(accepted);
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
  expect(JSON.parse(recorded[1]?.body ?? "null").reviewDigest).not.toEqual(
    JSON.parse(recorded[0]?.body ?? "null").reviewDigest,
  );
  const latest = f.db
    .query<{ details: string }, []>(
      "SELECT details FROM observation WHERE source='forge' AND event_id LIKE 'trusted:%' ORDER BY revision DESC LIMIT 1",
    )
    .get();
  expect(
    JSON.parse(
      latest?.details ?? "null",
    ).observation.approvalEvidence.events.map(
      ({ reviewId }: { reviewId: string }) => reviewId,
    ),
  ).toEqual(["one", "two"]);
  // The same source clock still moves the revision forward. An older one is
  // refused, which the test below shows.
  readNow(store, pull, reviews(["one", "two"]), { sourceUpdatedAtMs: 900 });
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
      pending: store.pendingSourceRefreshes(pull.partition, 10, 2_000),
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
    store.pendingSourceRefreshes(pull.partition, limit, 2_000);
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
  // A held target is left out, and then waits behind the ones nobody tried.
  const queue = (nowMs: number, limit = 10) =>
    store.pendingSourceRefreshes(pull.partition, limit, nowMs);
  const untried = { ...other, holdUntilAtMs: null };
  expect(queue(4_999)).toEqual([untried]);
  expect(queue(5_000)).toEqual([untried, { ...pull, holdUntilAtMs: 5_000 }]);
  expect(queue(5_000, 1)).toEqual([untried]);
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

test("a change after a failed read is due at once, in the order of the changes", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const [seven, eight, nine] = [7, 8, 9].map((prNumber) => ({
    ...pull,
    target: `["pull",${prNumber}]`,
  })) as [typeof pull, typeof pull, typeof pull];
  const change = (target: typeof pull, identity: string) =>
    expect(store.recordWebhookDelivery(delivery(target, identity))).toEqual(
      accepted,
    );
  const fail = (target: typeof pull, observedAtMs: number) =>
    expect(
      store.recordCoverageGap({
        ...target,
        reason: "quota-wait",
        holdUntilAtMs: 50_000,
        observedAtMs,
      }),
    ).toEqual(accepted);
  const queue = (nowMs = 2_000, limit = 10) =>
    store.pendingSourceRefreshes(pull.partition, limit, nowMs);
  const due = (...targets: (typeof pull)[]) =>
    targets.map((target) => ({ ...target, holdUntilAtMs: null }));
  change(seven, "a");
  fail(seven, 1_000);
  change(eight, "b");
  fail(eight, 1_100);
  change(nine, "c");
  // However many targets are held, the one that can be read is found.
  expect(queue(2_000, 1)).toEqual(due(nine));
  // A new change ends the wait and takes its own place, not the first one's.
  change(seven, "d");
  expect(queue()).toEqual(due(nine, seven));
  change(eight, "e");
  change(seven, "f");
  expect(queue()).toEqual(due(nine, seven, eight));
  // The next failed attempt covers every change before it.
  fail(seven, 1_200);
  expect(queue()).toEqual(due(nine, eight));
  expect(queue(50_000)).toEqual([
    ...due(nine, eight),
    { ...seven, holdUntilAtMs: 50_000 },
  ]);
  // A trusted read ends the hold too, so the next change is due at once.
  readNow(store, seven, [pullRead()]);
  change(seven, "g");
  expect(queue()).toEqual(due(nine, eight, seven));
});

test("a proved absence settles a change to an item no row is kept of", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const pending = () => store.pendingSourceRefreshes(pull.partition, 10, 9_000);
  const gap = {
    ...pull,
    reason: "not-visible",
    holdUntilAtMs: null,
    observedAtMs: 1_000,
  } as const;
  expect(store.recordWebhookDelivery(delivery(pull, "opened"))).toEqual(
    accepted,
  );
  expect(store.recordCoverageGap(gap)).toEqual(accepted);
  const overtaken = {
    captured: store.captureSourceTarget(pull),
    verifiedAtMs: 1_900,
  };
  expect(store.recordWebhookDelivery(delivery(pull, "edited"))).toEqual(
    accepted,
  );
  expect(store.recordTrustedAbsence(overtaken)).toEqual(stale);
  expect(pending()).toHaveLength(1);
  const absence = {
    captured: store.captureSourceTarget(pull),
    verifiedAtMs: 2_000,
  };
  expect(store.recordTrustedAbsence(absence)).toEqual(accepted);
  expect(pending()).toEqual([]);
  expect(store.openCoverageGaps(pull.partition, 10)).toEqual([]);
  // A failure observed before it cannot open the gap again.
  expect(store.recordCoverageGap({ ...gap, observedAtMs: 1_950 })).toEqual(
    unchanged,
  );
  expect(store.recordTrustedAbsence(absence)).toEqual(stale);
  expect(store.sourceItem(pull.partition, pull.target)).toBeUndefined();
  // Work is told, and nothing can be offered on an item that is gone.
  applyAll(store);
  expect(offer(store, "gone", store.captureSourceTarget(pull), branch)).toEqual(
    stale,
  );
  // It can come back, and from then on only a scan removes its row.
  expect(store.recordWebhookDelivery(delivery(pull, "restored"))).toEqual(
    accepted,
  );
  expect(pending()).toHaveLength(1);
  readNow(store, pull, [pullRead()]);
  expect(
    store.recordTrustedAbsence({
      captured: store.captureSourceTarget(pull),
      verifiedAtMs: 3_000,
    }),
  ).toEqual({ ok: false, code: "revision-conflict" });
  expect(store.sourceItem(pull.partition, pull.target)).toBeDefined();
});

test("trusted evidence stops counting as soon as a newer change is recorded", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const other = { ...pull, target: '["pull",8]' };
  for (const target of [pull, other])
    readNow(store, target, [pullRead({ prNumber: target === pull ? 7 : 8 })]);
  applyAll(store);
  const evidence = store.captureSourceTarget(pull);
  const second = { ...branch, ref: "refs/heads/second" };
  expect(offer(store, "first", evidence, branch)).toEqual(accepted);
  // Recorded, and not yet told to the work partition.
  expect(store.recordWebhookDelivery(delivery(pull, "pushed"))).toEqual(
    accepted,
  );
  expect(store.claimWork(claimInput("first"))).toEqual(stale);
  expect(offer(store, "second", evidence, second)).toEqual(stale);
  expect(
    offer(store, "second", store.captureSourceTarget(pull), second),
  ).toEqual(stale);
  // Another target's evidence is untouched.
  expect(
    offer(store, "other", store.captureSourceTarget(other), second),
  ).toEqual(accepted);
  expect(store.claimWork(claimInput("other"))).toMatchObject({ ok: true });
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
  expect(store.pendingSourceRefreshes(pull.partition, 10, 2_000)).toEqual([]);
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

test("an answer older than the newest confirmation of an item is refused", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, pull, [pullRead({ state: "closed" })], {
    sourceUpdatedAtMs: 1_100,
  });
  expect(store.recordWebhookDelivery(delivery(pull, "later"))).toEqual(
    accepted,
  );
  const captured = store.captureSourceTarget(pull);
  expect(
    store.recordTrustedRead(
      readCommit(captured, [pullRead({ state: "open" })], {
        sourceUpdatedAtMs: 1_000,
      }),
    ),
  ).toEqual({ ok: false, code: "stale-evidence" });
  expect(store.sourceItem(pull.partition, pull.target)?.state).toBe("closed");
  // The same clock, or a newer one, is accepted.
  readNow(store, pull, [pullRead({ state: "open" })], {
    sourceUpdatedAtMs: 1_100,
  });
  expect(store.sourceItem(pull.partition, pull.target)?.state).toBe("open");
});

test("unreadIssues counts only open issue gaps per partition and namespace, and accessRestoredAtMs clears older access holds", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const second = { ...issue, target: canonicalJson(["team", "item-2"]) };
  const inv = {
    partition: issue.partition,
    target: inventoryTarget({ kind: "issues", namespace: "team" }),
  };
  expect(
    store.recordCoverageGap({
      ...issue,
      reason: "server-fault",
      holdUntilAtMs: 301_000,
      observedAtMs: 1_000,
      sent: true,
    }),
  ).toEqual(accepted);
  expect(
    store.recordCoverageGap({
      ...second,
      reason: "access-missing",
      holdUntilAtMs: 3_601_000,
      observedAtMs: 1_500,
      sent: true,
    }),
  ).toEqual(accepted);
  // Inventory gaps and pull gaps do not count as unread issues.
  expect(
    store.recordCoverageGap({
      ...inv,
      reason: "server-fault",
      holdUntilAtMs: 301_000,
      observedAtMs: 1_000,
      sent: true,
    }),
  ).toEqual(accepted);
  expect(
    store.recordCoverageGap({
      ...pull,
      reason: "server-fault",
      holdUntilAtMs: 301_000,
      observedAtMs: 1_000,
      sent: true,
    }),
  ).toEqual(accepted);
  const key = canonicalJson([issue.partition, "team"]);
  expect(store.unreadIssues().get(key)).toBe(2);

  // Without accessRestoredAtMs both gaps are held; with accessRestoredAtMs after
  // observedAtMs only the access-missing gap is due again.
  const listed = [
    { itemId: "item", updatedAtMs: 1_000, labels: null },
    { itemId: "item-2", updatedAtMs: 1_000, labels: null },
  ];
  expect(
    store.issuesToRead({
      partition: issue.partition,
      namespace: "team",
      issues: listed,
      complete: false,
      since: 0,
      nowMs: 2_000,
    }),
  ).toEqual([]);
  expect(
    store
      .issuesToRead({
        partition: issue.partition,
        namespace: "team",
        issues: listed,
        complete: false,
        since: 0,
        nowMs: 2_000,
        accessRestoredAtMs: 1_500,
      })
      .map(({ target }) => target),
  ).toEqual([second.target]);

  // Closing one issue gap drops the count to 1.
  readNow(store, issue, [issueRead({ title: "Healed" })]);
  expect(store.unreadIssues().get(key)).toBe(1);
});

test("gappedSources keeps open gaps of Jira and Linear apart on the same repository", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const linear = {
    partition: trackerPartition("linear-org"),
    target: '["team-1","lin-1"]',
  };
  const jira = {
    partition: trackerPartition("jira.site-1"),
    target: '["10001","20001"]',
  };
  for (const partition of [linear.partition, jira.partition])
    f.db
      .query("INSERT INTO partition_head VALUES (?, 'tracker', 0, NULL, NULL)")
      .run(partition);
  readNow(store, linear, [
    issueRead(
      { sourceInstanceId: "linear-org", namespace: "team-1", itemId: "lin-1" },
      "repository",
    ),
  ]);
  readNow(store, jira, [
    issueRead(
      { sourceInstanceId: "jira.site-1", namespace: "10001", itemId: "20001" },
      "repository",
    ),
  ]);
  expect(
    store.recordCoverageGap({
      ...linear,
      reason: "budget-exhausted",
      holdUntilAtMs: 2_000,
      observedAtMs: 1_500,
    }),
  ).toEqual(accepted);
  expect(store.gappedSources("github.com")).toEqual([
    {
      source: "tracker",
      trackerInstanceId: "linear-org",
      repositoryId: "repository",
      namespace: "team-1",
    },
  ]);
  expect(
    store.recordCoverageGap({
      ...jira,
      reason: "budget-exhausted",
      holdUntilAtMs: 2_000,
      observedAtMs: 1_500,
    }),
  ).toEqual(accepted);
  const both = store
    .gappedSources("github.com")
    .toSorted((a, b) =>
      (a.trackerInstanceId ?? "").localeCompare(b.trackerInstanceId ?? ""),
    );
  expect(both).toEqual([
    {
      source: "tracker",
      trackerInstanceId: "jira.site-1",
      repositoryId: "repository",
      namespace: "10001",
    },
    {
      source: "tracker",
      trackerInstanceId: "linear-org",
      repositoryId: "repository",
      namespace: "team-1",
    },
  ]);

  // Two namespaces of the same Jira site on one repository stay distinct so
  // removing one project cannot hide the other project gap.
  const jiraSecond = {
    partition: trackerPartition("jira.site-1"),
    target: JSON.stringify(["10002", "20002"]),
  };
  readNow(store, jiraSecond, [
    issueRead(
      { sourceInstanceId: "jira.site-1", namespace: "10002", itemId: "20002" },
      "repository",
    ),
  ]);
  expect(
    store.recordCoverageGap({
      ...jiraSecond,
      reason: "budget-exhausted",
      holdUntilAtMs: 2_000,
      observedAtMs: 1_500,
    }),
  ).toEqual(accepted);
  const jiraEntries = store
    .gappedSources("github.com")
    .filter((entry) => entry.trackerInstanceId === "jira.site-1")
    .map((entry) => entry.namespace)
    .toSorted();
  expect(jiraEntries).toEqual(["10001", "10002"]);
});

test("gappedSources skips rows whose partition is neither repo: nor tracker:<instance>", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const entity = '["team-1","item-1"]';
  const body = JSON.stringify({
    status: "open",
    reason: "budget-exhausted",
    holdUntilAtMs: 2_000,
  });
  for (const partition of ["other:1", "tracker:"]) {
    f.db
      .query("INSERT INTO partition_head VALUES (?, 'tracker', 0, NULL, NULL)")
      .run(partition);
    f.db
      .query(
        "INSERT INTO event_record VALUES (?, 'coverage-gap', ?, 1, ?, 1500, ?)",
      )
      .run(partition, entity, entity, body);
  }
  expect(store.gappedSources("github.com")).toEqual([]);
});

test("issuesToRead skips unchanged issues when labels are omitted, while still healing open gaps and truncated labels", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, issue, [issueRead({ issueLabels: ["bug"] }, "repository")], {
    sourceUpdatedAtMs: 1_000,
  });
  const since = store.listingStart(issue.partition);
  const ask = (
    entry: Parameters<typeof store.issuesToRead>[0]["issues"][number],
    extra: Partial<Parameters<typeof store.issuesToRead>[0]> = {},
  ) =>
    store
      .issuesToRead({
        partition: issue.partition,
        namespace: "team",
        issues: [entry],
        complete: false,
        since,
        nowMs: 2_000,
        ...extra,
      })
      .map(({ target }) => target);

  const same = {
    itemId: "item",
    updatedAtMs: 1_000,
    expectedRepositoryId: "repository",
  };
  // Omitted labels on an unchanged issue require zero direct reads.
  expect(ask(same)).toEqual([]);
  // Truncated labels (null), a newer update, or a repository remap still trigger a read.
  expect(ask({ ...same, labels: null })).toEqual([issue.target]);
  expect(ask({ ...same, workflowState: "done" })).toEqual([issue.target]);
  expect(ask({ ...same, updatedAtMs: 1_100 })).toEqual([issue.target]);
  expect(ask({ ...same, expectedRepositoryId: "other-repo" })).toEqual([
    issue.target,
  ]);

  // An open coverage gap on an unchanged issue stays held until unheld or access recovers.
  expect(
    store.recordCoverageGap({
      ...issue,
      reason: "access-missing",
      holdUntilAtMs: 3_601_000,
      observedAtMs: 1_500,
      sent: true,
    }),
  ).toEqual(accepted);
  expect(ask(same)).toEqual([]);
  expect(ask(same, { accessRestoredAtMs: 1_500 })).toEqual([issue.target]);
});
