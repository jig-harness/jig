import { expect, test } from "bun:test";
import {
  type HubStorage,
  type LinkAssertion,
  openHubStorage,
  type SourceItemView,
  type SourceObservation,
} from "../../packages/hub/src/storage/index.ts";
import { accepted, fixture } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  checkRead,
  delivery,
  issue,
  issueRead,
  pull,
  pullRead,
  readNow,
  sha,
} from "./hub-storage-read-fixture.ts";

function item(
  store: HubStorage,
  { partition, target }: typeof pull,
): SourceItemView {
  const view = store.sourceItem(partition, target);
  if (!view) throw new TypeError(`expected ${target}`);
  return view;
}

type Tracker = Extract<SourceObservation, { kind: "tracker" }>;
type Forge = Extract<SourceObservation, { kind: "forge" }>;

function issueHint(
  facts: Partial<Tracker["observation"]>,
  sourceRevision: number,
): SourceObservation {
  return {
    kind: "tracker",
    trust: "connector",
    coverage: "complete",
    observation: { ...issueRead().observation, sourceRevision, ...facts },
  };
}

function pullHint(
  facts: Partial<Forge["observation"]>,
  sourceRevision: number,
): SourceObservation {
  return {
    kind: "forge",
    trust: "connector",
    coverage: "complete",
    repositoryId: "repository",
    observation: { ...pullRead().observation, sourceRevision, ...facts },
  };
}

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
  expect(store.pendingSourceRefreshes(issue.partition, 5)).toHaveLength(1);
  // An older connector revision changes nothing.
  expect(
    store.recordSourceObservation(issueHint({ priority: 4 }, 8_000_000)),
  ).toEqual({ ok: true, changed: false });
  expect(item(store, issue).priority).toBe(1);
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
  // A complete history without a kept review disagrees with it. The decision
  // is shown, and nothing can act on it.
  read({ ...evidence, events: [one] });
  expect(shown()).toEqual(["approved", "unknown", null]);
  expect(kept()).toEqual(both);
  // A slice claims nothing about the rest.
  read({ ...evidence, coverage: "partial", events: [two] });
  expect(shown()).toEqual(["approved", "partial", 601_000]);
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

const closes = (producer: string, items: readonly string[]): LinkAssertion => ({
  producer,
  scope: "repository",
  factFamily: "closing-references",
  relation: "closes",
  peers: items.map((id) => ({ partition: issue.partition, item: id })),
});

test("a retraction removes only its producer's edge", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const links = () =>
    store.sourceLinks(pull.partition, pull.target).map((link) => ({
      ...link,
      producers: link.producers.map(({ producer }) => producer),
    }));
  const link = (id: string, producers: string[]) =>
    ({
      relation: "closes",
      direction: "outgoing",
      peer: { partition: issue.partition, item: id },
      producers,
    }) as const;
  const second = '["team","second"]';
  readNow(store, pull, [pullRead()], {
    links: [
      closes("forge", [issue.target, second]),
      closes("body", [issue.target]),
    ],
  });
  expect(links()).toEqual([
    link(issue.target, ["body", "forge"]),
    link(second, ["forge"]),
  ]);
  readNow(store, pull, [pullRead()]);
  expect(links()).toHaveLength(2);
  readNow(store, pull, [pullRead()], { links: [closes("forge", [second])] });
  expect(links()).toEqual([
    link(issue.target, ["body"]),
    link(second, ["forge"]),
  ]);
  readNow(store, pull, [pullRead()], { links: [closes("forge", [])] });
  expect(links()).toEqual([link(issue.target, ["body"])]);
  expect(store.sourceLinks(issue.partition, issue.target)).toMatchObject([
    {
      relation: "closes",
      direction: "incoming",
      peer: { partition: pull.partition, item: pull.target },
      producers: [{ producer: "body", scope: "repository" }],
    },
  ]);
  const history = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='link' ORDER BY entity,revision",
    )
    .all()
    .map(({ body }) => JSON.parse(body))
    .filter(({ producer }) => producer === "forge")
    .map(({ asserted, retracted }) => [asserted.length, retracted.length]);
  expect(history).toEqual([
    [2, 0],
    [1, 1],
    [0, 1],
  ]);
});

test("blockers follow the trust of their observation and links collapse", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const blocker = (issueId: string) => ({
    trackerInstanceId: "tracker",
    namespace: "team",
    issueId,
    issueKey: issueId,
  });
  const links = () =>
    store
      .sourceLinks(issue.partition, issue.target)
      .map(({ relation, direction, peer }) => [relation, direction, peer.item]);
  expect(
    store.recordSourceObservation(
      issueHint({ blockedBy: [blocker("claimed")] }, 1),
    ),
  ).toEqual(accepted);
  expect(links()).toEqual([["blocked-by", "outgoing", '["team","claimed"]']]);
  readNow(store, issue, [issueRead({ blockedBy: [blocker("confirmed")] })]);
  const confirmed = ["blocked-by", "outgoing", '["team","confirmed"]'];
  expect(links()).toEqual([confirmed]);
  expect(
    store.recordSourceObservation(issueHint({ blockedBy: [] }, 2)),
  ).toEqual(accepted);
  expect(links()).toEqual([confirmed]);
  const attachment = (
    from: typeof pull,
    to: typeof pull,
    producer: string,
  ): LinkAssertion => ({
    producer,
    scope: from.partition,
    factFamily: "attachments",
    relation: "links",
    peers: [{ partition: to.partition, item: to.target }],
  });
  readNow(store, issue, [issueRead()], {
    links: [attachment(issue, pull, "tracker-attachment")],
  });
  readNow(store, pull, [pullRead()], {
    links: [attachment(pull, issue, "pull-body")],
  });
  expect(links()).toEqual([confirmed, ["links", "both", pull.target]]);
  expect(
    store
      .sourceLinks(issue.partition, issue.target)
      .at(-1)
      ?.producers.map(({ producer }) => producer),
  ).toEqual(["pull-body", "tracker-attachment"]);
  readNow(store, issue, [issueRead({ blockedBy: [] })]);
  expect(links()).toEqual([["links", "both", pull.target]]);
  expect(item(store, issue).presence.blockedBy).toBe("empty");
});

test("refuses a damaged projection instead of guessing", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, issue, [issueRead()]);
  for (const damage of [
    "family_revision='{'",
    `family_revision='{"state":{"revision":0}}'`,
    "presence='[]'",
    "source_state=x'00'",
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
