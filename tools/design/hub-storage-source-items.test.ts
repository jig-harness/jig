import { strict as assert } from "node:assert";
import type { SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { openHubStorage } from "../../packages/hub/src/storage/index.ts";
import { sourceItemOperations } from "../../packages/hub/src/storage/source-items.ts";
import { completeWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import { accepted, fixture, onPostgres } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  checkRead,
  delivery,
  issue,
  issueHint,
  issueRead,
  item,
  pull,
  pullHint,
  pullRead,
  readCommit,
  readNow,
  sha,
} from "./hub-storage-read-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test("keeps absent, null and empty facts apart and leaves the binding unset", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, issue, [
    issueRead({ assignee: null, issueLabels: [], priority: 2 }),
  ]);
  expect(item(store, issue)).toMatchObject({
    kind: "issue",
    repositoryId: null,
    state: "Todo",
    title: null,
    issueKey: null,
    assignee: null,
    priority: 2,
    labels: [],
    evidenceRevision: 1,
    historyCoverage: "unknown",
    verification: "current",
    presence: {
      state: "value",
      assignee: "null",
      issueLabels: "empty",
      priority: "value",
      title: "absent",
      epicId: "absent",
    },
  });
  // A later read that omits a fact says nothing about it.
  readNow(store, issue, [issueRead({ title: "Item" })]);
  expect(item(store, issue)).toMatchObject({
    title: "Item",
    priority: 2,
    evidenceRevision: 2,
    families: { priority: { revision: 900 }, title: { revision: 901 } },
    presence: { assignee: "null", title: "value" },
  });
});

test("a closing time never outlives the state it belongs to", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const done = { state: "Done", workflowState: "done" } as const;
  readNow(store, issue, [issueRead({ ...done, closedAtMs: 700 })]);
  readNow(store, issue, [issueRead(done)]);
  expect(item(store, issue)).toMatchObject({
    closedAtMs: 700,
    workflow: "done",
  });
  readNow(store, issue, [issueRead({ state: "Todo" })]);
  expect(item(store, issue)).toMatchObject({
    state: "Todo",
    workflow: null,
    closedAtMs: null,
    presence: { workflowState: "absent", closedAtMs: "absent" },
  });
});

test("labels and reviewers are replaced as whole sets", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const shown = () => {
    const { labels, requestedReviewers } = item(store, pull);
    return { labels, requestedReviewers };
  };
  readNow(store, pull, [
    pullRead({ pullLabels: ["b", "a"], requestedReviewers: ["one"] }),
  ]);
  expect(shown()).toEqual({ labels: ["a", "b"], requestedReviewers: ["one"] });
  readNow(store, pull, [pullRead({ pullLabels: ["b", "c"] })]);
  expect(shown()).toEqual({ labels: ["b", "c"], requestedReviewers: ["one"] });
  expect(
    store.recordSourceObservation(pullHint({ pullLabels: ["claimed"] }, 1)),
  ).toEqual(accepted);
  expect(shown()).toEqual({ labels: ["b", "c"], requestedReviewers: ["one"] });
  readNow(store, pull, [pullRead({ pullLabels: [], requestedReviewers: [] })]);
  expect(shown()).toEqual({ labels: [], requestedReviewers: [] });
  expect(item(store, pull).presence).toMatchObject({
    pullLabels: "empty",
    requestedReviewers: "empty",
  });
});

test("the feed keeps a conflicting pull request only for the person whose review is asked by name", async () => {
  using f = recoveryFixture();
  let nowMs = 1000;
  using hub = await open(f, { now: () => nowMs });
  const octo = [{ source: "forge", id: "Octo" }];
  const inFeed = async (
    facts: NonNullable<Parameters<typeof pullRead>[0]>,
    identities: readonly { source: string; id: string }[] = octo,
    repositories = ["repository"],
  ) => {
    nowMs += 1000;
    const read = pullRead({
      observedAtMs: nowMs,
      state: "open",
      isDraft: false,
      mergeableState: "dirty",
      requestedReviewers: [],
      ...facts,
    });
    expect(
      await hub.recordTrustedRead(
        readCommit(hub.captureSourceTarget(pull), [read]),
      ),
    ).toEqual(accepted);
    const { mergePulls } = completeWorkRead(
      hub.dashboardGroups(repositories, repositories, {
        principalId: "human:octo",
        identities,
        everyone: false,
        repositoryNames: new Map([["repository", "owner/repository"]]),
      }),
    );
    return mergePulls.length === 1;
  };
  const asked = { requestedReviewers: ["someone", "OCTO"] };
  expect(await inFeed(asked)).toBe(true);
  expect(await inFeed({ mergeableState: "clean" })).toBe(true);
  expect(await inFeed({})).toBe(false);
  expect(await inFeed({ requestedReviewers: ["someone", "octo/octo"] })).toBe(
    false,
  );
  expect(await inFeed({ ...asked, isDraft: true })).toBe(false);
  expect(await inFeed(asked, [{ source: "github.com", id: "octo" }])).toBe(
    false,
  );
  expect(await inFeed(asked, [])).toBe(false);
  expect(await inFeed(asked, octo, ["another"])).toBe(false);
  expect(await inFeed({ ...asked, state: "closed" })).toBe(false);
});

test("a connector value never replaces a trusted one", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    store.recordSourceObservation(
      issueHint({ title: "Claimed", assignee: "someone" }, 5),
    ),
  ).toEqual(accepted);
  expect(item(store, issue)).toMatchObject({
    title: "Claimed",
    families: { title: { trust: "connector", revision: 5 } },
  });
  readNow(store, issue, [issueRead({ title: "Confirmed" })]);
  // The connector's clock can run ahead of the Hub's; trust still decides.
  expect(
    store.recordSourceObservation(
      issueHint(
        { title: "Claimed again", state: "Done", assignee: null, priority: 1 },
        9_000_000,
      ),
    ),
  ).toEqual(accepted);
  expect(item(store, issue)).toMatchObject({
    title: "Confirmed",
    state: "Todo",
    assignee: null,
    priority: 1,
    families: {
      title: { trust: "trusted", revision: 900 },
      assignee: { trust: "connector", revision: 9_000_000 },
      priority: { trust: "connector" },
    },
  });
  // The claim still asks for a fresh read.
  expect(store.pendingSourceRefreshes(issue.partition, 5, 0)).toHaveLength(1);
  // An older connector revision changes nothing.
  expect(
    store.recordSourceObservation(issueHint({ priority: 4 }, 8_000_000)),
  ).toEqual({ ok: true, changed: false });
  expect(item(store, issue).priority).toBe(1);
});

test("a confirmed fact never vouches for a detail only a connector claimed", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    store.recordSourceObservation(
      issueHint({ workflowState: "in-progress" }, 5),
    ),
  ).toEqual(accepted);
  expect(item(store, issue)).toMatchObject({
    state: "Todo",
    workflow: "in-progress",
  });
  // The same state, confirmed by a read that says nothing of the workflow.
  readNow(store, issue, [issueRead()]);
  expect(item(store, issue)).toMatchObject({
    state: "Todo",
    workflow: null,
    presence: { state: "value", workflowState: "absent" },
    families: { state: { trust: "trusted" } },
  });
});

test("a list a read leaves out stays known, or stays unknown", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const blockedBy = [
    {
      trackerInstanceId: "tracker",
      namespace: "team",
      issueId: "blocker",
      issueKey: "TEAM-1",
    },
  ];
  const links = () => store.sourceLinks(issue.partition, issue.target);
  // Nobody has said yet whether the issue is blocked, so it is not unblocked.
  readNow(store, issue, [issueRead()], { coverage: "partial" });
  expect(item(store, issue).presence).toMatchObject({
    blockedBy: "absent",
    issueLabels: "absent",
  });
  expect(Object.keys(item(store, issue).families)).toEqual(["state"]);
  expect(links()).toEqual([]);
  readNow(store, issue, [issueRead({ blockedBy, issueLabels: ["kept"] })]);
  const known = item(store, issue);
  expect(known.presence).toMatchObject({
    blockedBy: "value",
    issueLabels: "value",
  });
  for (const [coverage, confirmed] of [
    ["complete", "complete"],
    ["partial", "unknown"],
    // A later whole read that says nothing about it confirms nothing either.
    ["complete", "unknown"],
  ] as const) {
    readNow(store, issue, [issueRead({ title: coverage })], { coverage });
    const view = item(store, issue);
    expect(view.title).toBe(coverage);
    expect(view.labels).toEqual(["kept"]);
    expect(view.presence).toEqual({ ...known.presence, title: "value" });
    expect(view.families.blockedBy).toEqual({
      ...(known.families.blockedBy as NonNullable<
        typeof known.families.blockedBy
      >),
      coverage: confirmed,
    });
    expect(links()).toMatchObject([
      { relation: "blocked-by", peer: { item: '["team","blocker"]' } },
    ]);
  }
  readNow(store, pull, [
    pullRead({ pullLabels: ["kept"], requestedReviewers: ["someone"] }),
  ]);
  readNow(store, pull, [pullRead()], { coverage: "partial" });
  expect(item(store, pull)).toMatchObject({
    labels: ["kept"],
    requestedReviewers: ["someone"],
    presence: { pullLabels: "value", requestedReviewers: "value" },
  });
});

test("shows an empty list as confirmed only while reads see all of it", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const blocked = () => item(store, issue).families.blockedBy?.coverage;
  const whole = () =>
    readNow(store, issue, [issueRead({ blockedBy: [], issueLabels: [] })]);
  whole();
  expect(blocked()).toBe("complete");
  readNow(store, issue, [issueRead()], { coverage: "partial" });
  expect(blocked()).toBe("unknown");
  expect(item(store, issue).families.issueLabels?.coverage).toBe("unknown");
  whole();
  expect(blocked()).toBe("complete");
});

test("finds every namespace that keeps a row of an issue", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const { namespace: _, ...unscoped } = issueRead().observation;
  for (const namespace of ["team", "platform"])
    readNow(store, { ...issue, target: JSON.stringify([namespace, "item"]) }, [
      issueRead({ namespace }),
    ]);
  readNow(store, { ...issue, target: '[null,"item"]' }, [
    { kind: "tracker", observation: unscoped },
  ]);
  readNow(store, { ...issue, target: '["elsewhere","item-2"]' }, [
    issueRead({ namespace: "elsewhere", itemId: "item-2" }),
  ]);
  expect(store.issueNamespaces(issue.partition, "item")).toEqual([
    "platform",
    "team",
    null,
  ]);
  expect(store.issueNamespaces(issue.partition, "item-2")).toEqual([
    "elsewhere",
  ]);
  expect(store.issueNamespaces(issue.partition, "missing")).toEqual([]);
  expect(store.issueNamespaces(pull.partition, "item")).toEqual([]);
});

test("only a verified binding on a trusted read puts an issue in a list", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const other = { ...issue, target: '["team","other"]' };
  const bound = (repositoryIds: string[], limit = 10, after?: string) => {
    const page = store.boundSourceItems(issue.partition, {
      repositoryIds,
      limit,
      ...(after === undefined ? {} : { after }),
    });
    return { items: page.items.map((row) => row.item), total: page.total };
  };
  const none = { items: [], total: 0 };
  expect(
    store.recordSourceObservation(issueHint({ title: "repository" }, 1)),
  ).toEqual(accepted);
  readNow(store, issue, [issueRead()]);
  expect(bound(["repository"])).toEqual(none);
  readNow(store, issue, [issueRead({}, "repository")]);
  readNow(store, other, [issueRead({ itemId: "other" }, "repository")]);
  expect(bound(["repository"])).toEqual({
    items: [issue.target, other.target],
    total: 2,
  });
  expect(bound(["repository"], 1)).toEqual({ items: [issue.target], total: 2 });
  expect(bound(["repository"], 1, issue.target)).toEqual({
    items: [other.target],
    total: 2,
  });
  expect(bound(["repository"], 1, other.target)).toEqual({
    items: [],
    total: 2,
  });
  expect(bound([])).toEqual(none);
  expect(bound(["elsewhere"])).toEqual(none);
  // A connector cannot unbind it, and a read without a binding does.
  expect(store.recordSourceObservation(issueHint({}, 2))).toEqual(accepted);
  expect(item(store, issue).repositoryId).toBe("repository");
  readNow(store, issue, [issueRead()]);
  expect(bound(["repository"])).toEqual({ items: [other.target], total: 1 });
});

test("a moved head or base clears readiness and the approval it was read for", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const ready = () =>
    f.db.run("UPDATE source_item SET readiness_expires=9999999 WHERE p=?", [
      pull.partition,
    ]);
  const approved = pullRead({ approvalEvidence: approvedBy(["one"]) });
  readNow(store, pull, [approved]);
  expect(item(store, pull)).toMatchObject({
    readinessExpiresAtMs: null,
    approval: {
      decision: "approved",
      baseRef: "main",
      coverage: "complete",
      sourceRevision: 900,
      observedAtMs: 1_000,
      expiresAtMs: 601_000,
    },
    historyCoverage: "complete",
  });
  ready();
  readNow(store, pull, [approved]);
  expect(item(store, pull).readinessExpiresAtMs).toBe(9_999_999);
  for (const moved of [{ headSha: sha("c") }, { baseSha: sha("d") }]) {
    readNow(store, pull, [approved]);
    ready();
    readNow(store, pull, [pullRead(moved)]);
    expect(item(store, pull)).toMatchObject({
      ...moved,
      readinessExpiresAtMs: null,
      approval: null,
      historyCoverage: "unknown",
      presence: { approvalEvidence: "absent" },
    });
  }
  // A connector that saw another head retires the comparison, not the facts.
  readNow(store, pull, [approved]);
  ready();
  expect(
    store.recordSourceObservation(pullHint({ headSha: sha("e") }, 3)),
  ).toEqual(accepted);
  expect(item(store, pull)).toMatchObject({
    headSha: sha("a"),
    readinessExpiresAtMs: null,
    approval: { decision: "approved", expiresAtMs: null },
  });
});

test("only a complete trusted decision gets a deadline", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const evidence = approvedBy(["one"]);
  expect(
    store.recordSourceObservation(pullHint({ approvalEvidence: evidence }, 1)),
  ).toEqual(accepted);
  expect(item(store, pull).approval).toMatchObject({
    decision: "approved",
    expiresAtMs: null,
  });
  readNow(store, pull, [
    pullRead({
      approvalEvidence: { ...evidence, forgeDecision: "unavailable" },
    }),
  ]);
  expect(item(store, pull).approval).toMatchObject({
    decision: "unavailable",
    expiresAtMs: null,
  });
  readNow(store, pull, [pullRead({ approvalEvidence: evidence })], {
    coverage: "partial",
  });
  expect(item(store, pull).approval?.expiresAtMs).toBeNull();
  // Reviews are history. They are never counted into the decision.
  readNow(store, pull, [
    pullRead({
      approvalEvidence: {
        ...evidence,
        forgeDecision: "review-required",
        coverage: "partial",
      },
    }),
  ]);
  expect(item(store, pull)).toMatchObject({
    approval: { decision: "review-required", expiresAtMs: 601_000 },
    historyCoverage: "partial",
  });
  // A signed delivery retires the cached judgment until the reread.
  expect(store.recordWebhookDelivery(delivery(pull, "dismissed"))).toEqual(
    accepted,
  );
  expect(item(store, pull).approval).toMatchObject({
    decision: "review-required",
    expiresAtMs: null,
  });
});

test("each review is kept once, and silence about one is no withdrawal", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const evidence = approvedBy(["one", "two"]);
  const [one, two] = evidence.events;
  if (!one || !two) throw new TypeError("expected two reviews");
  type Evidence = NonNullable<
    ReturnType<typeof pullRead>["observation"]["approvalEvidence"]
  >;
  const read = (approvalEvidence: Evidence) =>
    readNow(store, pull, [pullRead({ approvalEvidence })]);
  const kept = () =>
    f.db
      .query<{ event_id: string; revision: number }, []>(
        "SELECT event_id,revision FROM observation WHERE source='forge-history' ORDER BY 1,2",
      )
      .all()
      .map(({ event_id, revision }) => [JSON.parse(event_id)[1], revision]);
  const shown = () => {
    const view = item(store, pull);
    return [
      view.approval?.decision,
      view.historyCoverage,
      view.approval?.expiresAtMs,
    ];
  };
  // What a connector claims is no confirmed history.
  expect(
    store.recordSourceObservation(
      pullHint({ approvalEvidence: approvedBy(["claimed"]) }, 1),
    ),
  ).toEqual(accepted);
  expect(kept()).toEqual([]);
  // Both reviews share one timestamp, and both survive a repeated read.
  read(evidence);
  read(evidence);
  const both = [
    ["event-one", 1],
    ["event-two", 1],
  ];
  expect(kept()).toEqual(both);
  expect(shown()).toEqual(["approved", "complete", 601_000]);
  // A slice claims nothing about the rest.
  read({ ...evidence, coverage: "partial", events: [two] });
  expect(shown()).toEqual(["approved", "partial", 601_000]);
  // A complete history without a kept review disagrees with it. The decision
  // is shown, and nothing can act on it.
  read({ ...evidence, events: [one] });
  expect(shown()).toEqual(["approved", "unknown", null]);
  expect(kept()).toEqual(both);
  // So a slice does not account for what that history left out.
  read({ ...evidence, coverage: "partial", events: [two] });
  expect(shown()).toEqual(["approved", "unknown", null]);
  read(evidence);
  expect(shown()).toEqual(["approved", "complete", 601_000]);
  // A commit the forge can no longer name contradicts nothing.
  read({ ...evidence, events: [{ ...one, reviewedHeadSha: null }, two] });
  expect(shown()).toEqual(["approved", "complete", 601_000]);
  for (const changed of [
    { ...one, action: "commented" as const },
    { ...one, occurredAtMs: 800 },
    { ...one, revision: 2, actorId: "somebody" },
  ]) {
    read({ ...evidence, events: [changed, two] });
    expect(shown()).toEqual(["approved", "unknown", null]);
    expect(kept()).toEqual(both);
  }
  // A correction moves only the time, and cannot be taken back.
  read({
    ...evidence,
    events: [{ ...one, revision: 2, occurredAtMs: 800 }, two],
  });
  expect(shown()).toEqual(["approved", "complete", 601_000]);
  expect(kept()).toEqual([
    ["event-one", 1],
    ["event-one", 2],
    ["event-two", 1],
  ]);
  read(evidence);
  expect(shown()).toEqual(["approved", "unknown", null]);
});

test("a confirmed delivery history can be disputed too", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const event = (eventId: string, state: string, revision = 1) =>
    ({
      eventId,
      revision,
      occurredAtMs: 10,
      eventKind: "workflow",
      state,
    }) as const;
  const read = (events: ReturnType<typeof event>[]) => {
    readNow(store, issue, [
      issueRead({ deliveryHistory: { coverage: "complete", events } }),
    ]);
    return item(store, issue).historyCoverage;
  };
  expect(read([event("entered", "Todo"), event("started", "Doing")])).toBe(
    "complete",
  );
  expect(read([event("started", "Doing")])).toBe("unknown");
  // A correction may restate the event, but not what kind it is.
  expect(read([event("entered", "Todo"), event("started", "Done", 2)])).toBe(
    "complete",
  );
  expect(read([event("entered", "Todo"), event("started", "Done", 1)])).toBe(
    "unknown",
  );
});

test("any change to the approval evidence ends cached readiness", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const evidence = approvedBy(["one"]);
  const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
  const ready = () =>
    f.db.run("UPDATE source_item SET readiness_expires=9999999 WHERE p=?", [
      pull.partition,
    ]);
  const read = (approvalEvidence: typeof evidence) => {
    readNow(store, pull, [pullRead({ approvalEvidence })]);
    return item(store, pull).readinessExpiresAtMs;
  };
  read(evidence);
  ready();
  expect(read(evidence)).toBe(9_999_999);
  for (const changed of [
    { ...evidence, requirementsDigest: digest("1") },
    { ...evidence, requirementsDigest: digest("2") },
    { ...approvedBy(["one", "two"]), requirementsDigest: digest("2") },
  ]) {
    ready();
    expect(read(changed)).toBeNull();
  }
});

test("readiness ends when what it rests on is changed or less certain", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const commit = { ...pull, target: `["commit","${sha("a")}"]` };
  const facts = { pullLabels: ["ready"], title: "Change" };
  const checks = [checkRead("build", "failed")];
  const readiness = () => item(store, pull).readinessExpiresAtMs;
  const settle = () => {
    readNow(store, pull, [pullRead(facts)]);
    readNow(store, commit, checks);
    f.db.run("UPDATE source_item SET readiness_expires=9999999 WHERE p=?", [
      pull.partition,
    ]);
  };
  // The same answers again, or a change no merge depends on, end nothing.
  settle();
  readNow(store, pull, [pullRead({ ...facts, title: "Renamed" })]);
  readNow(store, commit, checks);
  expect(readiness()).toBe(9_999_999);
  const changes: [string, () => void][] = [
    [
      "a label added",
      () =>
        readNow(store, pull, [
          pullRead({ ...facts, pullLabels: ["ready", "hold"] }),
        ]),
    ],
    [
      "a label swapped",
      () =>
        readNow(store, pull, [pullRead({ ...facts, pullLabels: ["hold"] })]),
    ],
    [
      "a pull read with gaps",
      () => readNow(store, pull, [pullRead(facts)], { coverage: "partial" }),
    ],
    [
      "another check result",
      () => readNow(store, commit, [checkRead("build", "passed")]),
    ],
    [
      "the same check result, with gaps",
      () => readNow(store, commit, checks, { coverage: "partial" }),
    ],
  ];
  for (const [name, change] of changes) {
    settle();
    expect(readiness(), name).toBe(9_999_999);
    change();
    expect(readiness(), name).toBeNull();
  }
});

test("history is complete only through the revision that carried it", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    store.recordSourceObservation(
      issueHint(
        {
          deliveryHistory: {
            coverage: "complete",
            events: [
              {
                eventId: "entered",
                revision: 1,
                occurredAtMs: 10,
                eventKind: "workflow",
                state: "Todo",
              },
            ],
          },
        },
        1,
      ),
    ),
  ).toEqual(accepted);
  expect(item(store, issue).historyCoverage).toBe("complete");
  expect(store.recordSourceObservation(issueHint({}, 2))).toEqual(accepted);
  expect(item(store, issue).historyCoverage).toBe("partial");
});

test("checks follow the head and a missing result is never a pass", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const commit = (digit: string) => ({
    ...pull,
    target: `["commit","${sha(digit)}"]`,
  });
  const status = () => item(store, pull).ciStatus;
  readNow(store, pull, [pullRead()]);
  expect(status()).toBeNull();
  readNow(store, commit("a"), [
    checkRead("build", "passed"),
    checkRead("lint", "running"),
  ]);
  expect(status()).toBe("running");
  readNow(store, commit("a"), [
    checkRead("build", "passed"),
    checkRead("lint", "failed"),
  ]);
  expect(status()).toBe("failed");
  // The next read's check set replaces the previous one.
  readNow(store, commit("a"), [checkRead("build", "passed")]);
  expect(status()).toBe("passed");
  readNow(store, commit("a"), [checkRead("build", "passed")], {
    coverage: "partial",
  });
  expect(status()).toBe("unknown");
  readNow(store, commit("a"), [checkRead("build", "passed")]);
  expect(
    store.recordSourceObservation({
      ...checkRead("build", "failed"),
      trust: "connector",
      coverage: "complete",
      observation: {
        ...checkRead("build", "failed").observation,
        sourceRevision: 9_000,
      },
    }),
  ).toEqual(accepted);
  expect(status()).toBe("passed");
  readNow(store, commit("c"), [checkRead("build", "failed", sha("c"))]);
  expect(status()).toBe("passed");
  readNow(store, pull, [pullRead({ headSha: sha("c") })]);
  expect(status()).toBe("failed");
  readNow(store, pull, [pullRead({ headSha: sha("d") })]);
  expect(status()).toBeNull();
});

test("only the latest attempt a connector reported counts", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, pull, [pullRead()]);
  const claim = (
    runAttempt: number,
    status: "passed" | "failed",
    sourceRevision: number,
  ) =>
    store.recordSourceObservation({
      ...checkRead("build", status),
      trust: "connector",
      coverage: "complete",
      observation: {
        ...checkRead("build", status).observation,
        runAttempt,
        sourceRevision,
      },
    });
  expect(claim(1, "failed", 1)).toEqual(accepted);
  expect(item(store, pull).ciStatus).toBe("failed");
  expect(claim(3, "passed", 2)).toEqual(accepted);
  // The second attempt's report arrives last.
  expect(claim(2, "failed", 3)).toEqual(accepted);
  expect(item(store, pull)).toMatchObject({
    ciStatus: "passed",
    families: { checks: { trust: "connector", coverage: "complete" } },
  });
});

test("refuses a damaged projection instead of guessing", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, issue, [issueRead()]);
  for (const damage of [
    "family_revision='{'",
    `family_revision='{"state":{"revision":0}}'`,
    "presence='[]'",
    // A column of PostgreSQL holds its own type and no other.
    ...(onPostgres ? [] : ["source_state=x'00'"]),
  ]) {
    f.db.exec(`UPDATE source_item SET ${damage}`);
    expect(() => store.sourceItem(issue.partition, issue.target)).toThrow(
      expect.objectContaining({ code: "invalid-database" }),
    );
    f.db.exec(
      `UPDATE source_item SET family_revision='{}',presence='{}',source_state='Todo'`,
    );
  }
});

/** Rows taken by table or index scans in a PostgreSQL EXPLAIN ANALYZE plan. */
function rowsRead(plan: readonly string[]): number {
  let rows = 0;
  let loops = 0;
  for (const line of plan) {
    const actual = /\(actual rows=([\d.]+) loops=(\d+)\)/.exec(line);
    if (actual) {
      loops = / Scan .*\bon \w/.test(line) ? Number(actual[2]) : 0;
      rows += loops * Number(actual[1]);
    } else if (line.includes("(never executed)")) loops = 0;
    const removed = /Rows Removed by .*: (\d+)/.exec(line);
    if (removed) rows += loops * Number(removed[1]);
  }
  return rows;
}

test("issueKeysRead steps walk observation indexes without sorting remaining rows", () => {
  using f = fixture();
  const trustedRows = 8_000;
  const extraRows = 2_000;
  f.db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${trustedRows})
    INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    SELECT 'tracker:tracker','tracker','trusted:["10001","'||CAST(100000+n.i AS TEXT)||'"]',1,
      '["10001","'||CAST(100000+n.i AS TEXT)||'"]',1000+n.i,'complete',
      '{"trust":"trusted","observation":{"issueKey":"KEY-'||CAST(n.i AS TEXT)||'"}}'
    FROM n`);
  f.db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${extraRows})
    INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    SELECT 'tracker:tracker','tracker','connector:["10001","'||CAST(100000+n.i AS TEXT)||'"]',1,
      '["10001","'||CAST(100000+n.i AS TEXT)||'"]',1000+n.i,'complete','{}'
    FROM n`);
  f.db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${extraRows})
    INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    SELECT 'work','host-status','ev-'||CAST(n.i AS TEXT),1,'b-'||CAST(n.i AS TEXT),1000+n.i,'complete','{}'
    FROM n`);
  f.db.run("ANALYZE observation");

  const db: Queries = drizzle(f.db);
  const dialect = new SQLiteSyncDialect();
  const plans: string[][] = [];
  const explained: Queries = {
    all<Row>(query: SQL) {
      if (onPostgres) {
        const { sql, params } = dialect.sqlToQuery(query);
        const lines = f.db
          .query<Record<string, string>, SQLQueryBindings[]>(
            `EXPLAIN (ANALYZE, TIMING OFF) ${sql}`,
          )
          .all(...(params as SQLQueryBindings[]))
          .flatMap((row) => Object.values(row));
        plans.push(lines);
      }
      return db.all<Row>(query);
    },
    run: db.run.bind(db),
  };
  const ops = sourceItemOperations(explained);
  const takePlans = () => plans.splice(0, plans.length);
  const expectIndexed = (plan: readonly string[], maxRows: number) => {
    const read = rowsRead(plan);
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThanOrEqual(maxRows);
    expect(plan.join("\n")).not.toMatch(/Seq Scan|\bSort\b/);
  };

  // Full pass step 1 runs TOP_OBSERVATION and the PK-ordered full-pass step.
  const full1 = ops.issueKeysRead("tracker:tracker", {
    eventId: "",
    revision: 0,
  });
  expect(full1.keys).toHaveLength(1_000);
  assert(full1.mark, "full pass step 1 must return a top mark");
  assert(full1.next, "full pass step 1 must return a next cursor");
  if (onPostgres) {
    const [topPlan = [], full1Plan = []] = takePlans();
    expectIndexed(topPlan, 5);
    expectIndexed(full1Plan, 1_050);
  }

  // Full pass step 2 continues from the cursor without scanning remaining rows.
  const full2 = ops.issueKeysRead("tracker:tracker", full1.next);
  expect(full2.keys).toHaveLength(1_000);
  expect(full2.next).toBeDefined();
  if (onPostgres) {
    const [full2Plan = []] = takePlans();
    expectIndexed(full2Plan, 1_050);
  }

  // Incremental pass at the saved top mark reads only the anchor row.
  const idle = ops.issueKeysRead("tracker:tracker", { after: full1.mark });
  expect(idle.keys).toEqual([]);
  expect(idle.reset).toBeUndefined();
  expect(idle.next).toBeUndefined();
  if (onPostgres) {
    const [idlePlan = []] = takePlans();
    expectIndexed(idlePlan, 5);
  }

  // Incremental pass from an earlier anchor pages by rowid and caps with TOP_OBSERVATION.
  const anchor = f.db
    .query<{ rowid: number; mark: string }, []>(
      `SELECT rowid,json_array(rowid,p,source,event_id,revision) AS mark
       FROM observation WHERE p='tracker:tracker' AND source='tracker'
       ORDER BY rowid LIMIT 1 OFFSET 500`,
    )
    .get();
  assert(anchor, "expected an observation anchor row");
  const inc1 = ops.issueKeysRead("tracker:tracker", { after: anchor });
  expect(inc1.keys).toHaveLength(1_000);
  expect(inc1.reset).toBeUndefined();
  assert(inc1.next, "incremental step 1 must return a next cursor");
  if (onPostgres) {
    const [inc1Plan = [], capPlan = []] = takePlans();
    expectIndexed(inc1Plan, 1_050);
    expectIndexed(capPlan, 5);
  }

  const inc2 = ops.issueKeysRead("tracker:tracker", inc1.next);
  expect(inc2.keys).toHaveLength(1_000);
  expect(inc2.reset).toBeUndefined();
  expect(inc2.next).toBeDefined();
  if (onPostgres) {
    const [inc2Plan = []] = takePlans();
    expectIndexed(inc2Plan, 1_050);
  }
});
