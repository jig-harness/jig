// Scope: what a viewer reads of the work of a whole Hub that no host has
// joined, over its real listeners and through the harness's own client.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import {
  repoPartition,
  sourceItemOf,
  trackerPartition,
  type TrustedRead,
  workIdOf,
} from "../../packages/hub/src/storage/index.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { workReadHandlers } from "../../packages/hub/src/viewer/work-reads.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  browser,
  frame,
  hello,
  issue,
  refused,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

const FORGE = "github.com";
const WIDGETS = { repositoryId: "1001", repoId: "sample/widgets" };
const SECRETS = { repositoryId: "1002", repoId: "sample/secrets" };
const ISSUE = `issue:${FORGE}:1001:12`;
const PULL = `pull:${FORGE}:1001:7`;
const HIDDEN = `issue:${FORGE}:1002:3`;
const HOST = "d".repeat(32);
const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const ACCEPTED = { ok: true, changed: true } as const;

type Tracker = Extract<TrustedRead, { kind: "tracker" }>["observation"];

async function keep(
  { hub }: TestHub,
  workId: string,
  sourceUpdatedAtMs: number,
  read: TrustedRead,
) {
  const ref = sourceItemOf(workId);
  assert(ref);
  const captured = hub.captureSourceTarget({
    partition: ref.partition,
    target: ref.item,
  });
  const reads = [read];
  expect(
    await hub.recordTrustedRead({
      captured,
      sourceUpdatedAtMs,
      coverage: "complete",
      reads,
    }),
  ).toEqual(ACCEPTED);
}

/** An issue as a trusted read found it. */
async function keepIssue(
  hub: TestHub,
  workId: string,
  atMs: number,
  facts: Partial<Tracker> = {},
) {
  const [, , namespace = "", itemId = ""] = workId.split(":");
  await keep(hub, workId, atMs, {
    kind: "tracker",
    ...(namespace === "unbound" ? {} : { verifiedRepositoryId: namespace }),
    observation: {
      sourceInstanceId: FORGE,
      namespace,
      itemId,
      observedAtMs: atMs + 1,
      state: "open",
      title: `Issue ${itemId}`,
      ...facts,
    },
  });
}

type Forge = Extract<TrustedRead, { kind: "forge" }>["observation"];

/** The pull request as a trusted read found it, with this approval history. */
async function keepPull(
  hub: TestHub,
  atMs: number,
  history: Pick<NonNullable<Forge["approvalEvidence"]>, "coverage" | "events">,
  facts: Partial<Forge> = {},
) {
  await keep(hub, PULL, atMs, {
    kind: "forge",
    repositoryId: WIDGETS.repositoryId,
    observation: {
      sourceInstanceId: FORGE,
      repo: WIDGETS.repoId,
      prNumber: 7,
      observedAtMs: atMs,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      mergeableState: "clean",
      state: "open",
      unresolvedThreadCount: 1,
      title: "Add a widget",
      author: "person-1",
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "review-required",
        ...history,
      },
      ...facts,
    },
  });
}

/** One review, `number` milliseconds after a given time. */
const review = (atMs: number, number: number) => ({
  eventId: `review-${number}`,
  revision: 1,
  occurredAtMs: atMs + number,
  reviewerId: "person-2",
  reviewerKind: "human" as const,
  actorId: "person-2",
  actorKind: "human" as const,
  reviewId: `review-${number}`,
  action: "commented" as const,
  reviewedHeadSha: "a".repeat(40),
});

async function shownHistory(hub: TestHub) {
  const { payload } = await show(hub, PULL);
  const { approvalHistory } = payload as unknown as {
    approvalHistory: { coverage: string; events: { eventId: string }[] };
  };
  const { coverage, events } = approvalHistory;
  return { coverage, ids: events.map(({ eventId }) => eventId) };
}

async function openWork(scratch: ReturnType<typeof enrollmentScratch>) {
  const hub = await openHub(scratch, "hub", {
    repositories: [WIDGETS, SECRETS],
  });
  for (const { repositoryId } of [WIDGETS, SECRETS])
    expect(
      await hub.hub.addPartition(repoPartition(FORGE, repositoryId)),
    ).toEqual(ACCEPTED);
  expect(await hub.hub.addPartition(trackerPartition(FORGE))).toEqual(ACCEPTED);
  const start = scratch.clock.now();
  await keepIssue(hub, ISSUE, start - 3 * MINUTE, {
    title: "Fix the widget",
    issueLabels: ["bug"],
    assignee: null,
  });
  await keepIssue(hub, HIDDEN, start - MINUTE, { title: "A secret" });
  await keepPull(hub, start - 2 * MINUTE, { coverage: "unknown", events: [] });
  await hub.admin.allowViewer(terms);
  return hub;
}

async function cliToken(hub: TestHub) {
  const issued = await tokens(
    hub,
    await browser(hub),
    "issue",
    issue("issue-cli"),
  );
  expect(issued.status).toBe(200);
  return issued.payload.token;
}

/** The harness's own client, as `jig hub` opens it. */
function client(hub: TestHub, token: string) {
  const connection = connectHub(
    {
      JIG_HUB_URL: hub.listeners.feed?.origin ?? "",
      JIG_HUB_TOKEN: token,
    },
    new AbortController().signal,
  );
  assert("client" in connection);
  return connection.client;
}

const show = (
  hub: TestHub,
  workId: string,
  headers: Record<string, string> = asAlice,
  listener: "feed" | "auth" = "feed",
) =>
  ask(
    hub,
    listener,
    "/feed/work/show",
    headers,
    frame("work.show", { workId }),
  );

const list = (hub: TestHub, payload: object = {}) =>
  ask(hub, "feed", "/feed/work/list", asAlice, frame("work.list", payload));

interface Listed {
  readonly items: readonly { readonly workId: string }[];
  readonly page: object;
}

async function listed(hub: TestHub, payload: object = {}) {
  const answer = await list(hub, payload);
  expect(answer.status).toBe(200);
  const { items, page } = answer.payload as unknown as Listed;
  return { ids: items.map(({ workId }) => workId), page };
}

test("a work ID names one source item and reads back to it", () => {
  for (const workId of [ISSUE, PULL, "issue:workspace-1::issue-42"]) {
    const ref = sourceItemOf(workId);
    assert(ref);
    expect(workIdOf(ref)).toBe(workId);
  }
  for (const unknown of [
    "work-1",
    "issue:github.com:1001",
    "issue:github.com:1001:12:3",
    "pull:github.com:1001:07",
    "pull:github.com:1001:x",
    "pull:github.com::7",
    "commit:github.com:1001:7",
  ])
    expect(sourceItemOf(unknown)).toBeUndefined();
  for (const item of ['["a:b","1"]', `["n","${"1".repeat(128)}"]`, "[]"])
    expect(workIdOf({ partition: "tracker:t", item })).toBeUndefined();
});

test("the read client gets an issue and a pull request with no host enrolled", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  expect(hub.hub.enrollments()).toEqual([]);
  const token = await cliToken(hub);
  const reads = client(hub, token);
  expect((await reads.hello()).ok).toBe(true);
  const start = scratch.clock.now();
  const revisionOf = (workId: string) => {
    const ref = sourceItemOf(workId);
    assert(ref);
    return hub.hub.sourceItem(ref.partition, ref.item)?.evidenceRevision;
  };

  expect(
    await reads.call("work.show", frame("work.show", { workId: ISSUE })),
  ).toMatchObject({
    ok: true,
    reply: {
      kind: "work.show",
      payload: {
        row: {
          workId: ISSUE,
          repoId: "sample/widgets",
          title: "Fix the widget",
          issueLabels: ["bug"],
          assignee: null,
          state: "waiting",
          evidenceRevision: revisionOf(ISSUE),
          updatedAtMs: start - 3 * MINUTE,
          reason: "No offer to a host is open. History coverage: unknown.",
        },
        activeAttempt: null,
        grantRevision: 1,
        serverTimeMs: start,
      },
    },
  });
  const pull = await reads.call(
    "work.show",
    frame("work.show", { workId: PULL }),
  );
  expect(pull).toMatchObject({
    ok: true,
    reply: {
      payload: {
        row: {
          workId: PULL,
          prNumber: 7,
          title: "Add a widget",
          author: "person-1",
          mergeableState: "clean",
          unresolvedThreadCount: 1,
          evidenceRevision: revisionOf(PULL),
        },
        approvalHistory: {
          baseRef: "main",
          forgeDecision: "review-required",
          coverage: "unknown",
        },
      },
    },
  });
  // What the source never stated is absent, not empty.
  expect(JSON.stringify(pull)).not.toMatch(/pullLabels|requestedReviewers/);

  expect((await hello(hub, bearer(token), "cli")).payload.csrfToken).toBe(
    undefined as never,
  );
  expect((await hello(hub, asAlice)).payload.csrfToken).toBeString();
});

test("an item outside the grant answers as one that does not exist", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const unbound = `issue:${FORGE}:unbound:5`;
  await keepIssue(hub, unbound, scratch.clock.now());
  const absent = await show(hub, `issue:${FORGE}:1001:999`);
  expect(absent).toEqual(refused(404, "not-found"));
  for (const workId of [HIDDEN, unbound, "work-1"])
    expect(await show(hub, workId)).toEqual(absent);
  // Nor does a list count it, also when asked for by name.
  expect(await listed(hub)).toMatchObject({
    ids: [PULL, ISSUE],
    page: { totalEstimate: 2, hasMore: false },
  });
  expect(
    await listed(hub, { filter: { repoIds: ["sample/secrets"] } }),
  ).toMatchObject({ ids: [], page: { totalEstimate: 0 } });
  // What the Hub decides about hidden work moves nothing the viewer sees.
  const before = await listed(hub);
  await keepIssue(hub, HIDDEN, scratch.clock.now(), { title: "Changed" });
  expect(await listed(hub)).toEqual(before);
  // A viewer without `work.read` reads no work at all.
  await hub.admin.allowViewer({ ...terms, capabilities: ["health.read"] });
  expect(await show(hub, ISSUE)).toEqual(refused(403, "outside-scope"));
});

test("a narrowed or revoked grant ends the very next read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const token = bearer(await cliToken(hub));
  const session = await signIn(hub);
  expect((await show(hub, ISSUE, token)).status).toBe(200);
  expect((await show(hub, ISSUE, session.write, "auth")).status).toBe(200);

  await hub.admin.allowViewer({ ...terms, repositories: ["sample/secrets"] });
  expect(await show(hub, ISSUE)).toEqual(refused(404, "not-found"));
  expect((await show(hub, HIDDEN)).status).toBe(200);
  expect(await listed(hub)).toMatchObject({ ids: [HIDDEN] });

  await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
  expect(await show(hub, HIDDEN)).toEqual(refused(403, "outside-scope"));
  expect((await show(hub, HIDDEN, token)).status).toBe(401);
  expect((await show(hub, HIDDEN, session.write, "auth")).status).toBe(401);
});

test("the list has one page of the newest open work and refuses what it cannot do", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = scratch.clock.now();
  const newest = `issue:${FORGE}:1001:13`;
  await keepIssue(hub, newest, start);
  await keepIssue(hub, `issue:${FORGE}:1001:14`, start, {
    state: "closed",
    closedAtMs: start,
  });
  expect(await listed(hub)).toMatchObject({ ids: [newest, PULL, ISSUE] });
  expect(await listed(hub, { limit: 1 })).toMatchObject({
    ids: [newest],
    page: { limit: 1, hasMore: true, nextCursor: null, totalEstimate: 3 },
  });
  // A reader of one repository reads the same list as everybody else's.
  expect(
    await listed(hub, { filter: { repoIds: ["sample/widgets"] } }),
  ).toMatchObject({ ids: [newest, PULL, ISSUE] });
  expect(await list(hub, { pageCursor: "next" })).toEqual(
    refused(400, "cursor-invalid"),
  );
  for (const unserved of [
    { filter: { issueKeys: ["ENG-42"] } },
    { sort: [{ field: "priority", direction: "asc" }] },
  ])
    expect(await list(hub, unserved)).toEqual(refused(400, "invalid-request"));
});

/** Rows that the tracks which offer, claim and end work will store. */
function storeWork(hub: TestHub, run: (db: Database) => void) {
  using db = new Database(hub.config.databasePath, { readwrite: true });
  run(db);
}

test("a row says whether its work is offered, running, held, stopped or ended", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = scratch.clock.now();
  const at = (minutes: number) =>
    Temporal.Instant.fromEpochMilliseconds(start + minutes * MINUTE).toString();
  // No grant of this fixture covers a host, so the fleet scope is given here.
  let seen: readonly string[] = [HOST];
  const rowOf = async () => {
    const reads = createRecoveredWorkProjection({
      storage: hub.hub,
      repositories: [WIDGETS],
      now: scratch.clock.now,
    });
    const shown = await reads["work.show"]({ workId: ISSUE }, {
      access: { repositories: ["sample/widgets"], visibleHostIds: seen },
      signal: new AbortController().signal,
    } as unknown as ViewerReadContext);
    assert(shown.ok);
    return shown.value as unknown as {
      row: { state: string; reason: string };
      activeAttempt: number | null;
    };
  };
  const expectRow = async (row: object, activeAttempt: number | null = null) =>
    expect(await rowOf()).toMatchObject({ row, activeAttempt });
  const history = "History coverage: unknown.";

  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [ISSUE],
    );
    db.run(
      "INSERT INTO offer VALUES ('work','offer-1',?,'boot',?,1,1,'pending',?,'{}')",
      [HOST, ISSUE, start + 5 * MINUTE],
    );
  });
  await expectRow({
    state: "queued",
    evidenceRevision: 41,
    reason: `Offered to a host until ${at(5)}. ${history}`,
  });
  scratch.advance(5 * MINUTE);
  await expectRow({
    state: "waiting",
    reason: `No offer to a host is open. ${history}`,
  });

  storeWork(hub, (db) => {
    db.run("UPDATE offer SET status='claimed'");
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease-1',?,NULL,NULL,NULL,?)",
      [ISSUE, HOST, start + 10 * MINUTE, start + 5 * MINUTE],
    );
  });
  await expectRow(
    {
      state: "running",
      updatedAtMs: start + 5 * MINUTE,
      reason: `Attempt 1 is running; its lease ends at ${at(10)}. ${history}`,
    },
    1,
  );
  expect((await listed(hub)).ids).toEqual([ISSUE, PULL]);
  // The host and its lease show only to a viewer who may see hosts.
  seen = [];
  await expectRow(
    { state: "running", reason: `Attempt 1 is running. ${history}` },
    1,
  );
  expect((await rowOf()).row).not.toHaveProperty("hostId");
  seen = [HOST];

  scratch.advance(5 * MINUTE);
  await expectRow(
    {
      state: "checking",
      reason: `Attempt 1 has no result, and its lease ended at ${at(10)}. ${history}`,
    },
    1,
  );
  // Closed at its source, it stays listed until the attempt has a result.
  const closedAtMs = scratch.clock.now();
  await keepIssue(hub, ISSUE, closedAtMs, { state: "closed", closedAtMs });
  expect((await listed(hub)).ids).toEqual([ISSUE, PULL]);
  storeWork(hub, (db) => db.run("UPDATE attempt SET terminal='completed'"));
  await expectRow({
    state: "closed",
    reason: `Closed at its source. Attempt 1 ended: completed. ${history}`,
  });
  expect((await listed(hub)).ids).toEqual([PULL]);
  await keepIssue(hub, ISSUE, closedAtMs + 1, { closedAtMs: null });

  storeWork(hub, (db) => {
    db.run("UPDATE attempt SET terminal='refused'");
    db.run(
      "INSERT INTO control_request VALUES ('work','hold-1',?,'hold','hub',1,'{}',NULL)",
      [ISSUE],
    );
  });
  await expectRow({
    state: "waiting",
    blockerKinds: ["hold"],
    reason: `On hold. Attempt 1 ended: refused. ${history}`,
  });

  storeWork(hub, (db) => {
    db.run("UPDATE control_request SET action='stop'");
  });
  await expectRow({ state: "stopped", blockerKinds: ["stopped"] });

  storeWork(hub, (db) => {
    db.run("UPDATE control_request SET disposition='superseded'");
    db.run("UPDATE work_order SET remaining=0");
    db.run("UPDATE attempt SET terminal='Text nobody checked'");
  });
  await expectRow({
    state: "blocked",
    reason: `Attempt 1 ended. No attempts remain. ${history}`,
  });

  // However much there is to say, the history's coverage is never cut off.
  storeWork(hub, (db) => {
    db.run(`UPDATE attempt SET attempt_no=${Number.MAX_SAFE_INTEGER},
      terminal='released:${"a".repeat(55)}'`);
    db.run("UPDATE control_request SET disposition=NULL");
    db.run(
      "INSERT INTO control_request VALUES ('work','hold-2',?,'hold','hub',1,'{}',NULL)",
      [ISSUE],
    );
    db.run("UPDATE offer SET status='pending',expires_ms=expires_ms+?", [
      60 * MINUTE + 1,
    ]);
  });
  await keepIssue(hub, ISSUE, closedAtMs + 2, { state: "closed", closedAtMs });
  const { reason } = (await rowOf()).row;
  expect(reason.length).toBeLessThanOrEqual(256);
  expect(reason).toStartWith("Closed at its source. Stopped until");
  expect(reason).toEndWith(`. ${history}`);
  expect(reason).not.toContain("No attempts remain");
});

test("a pull request shows its newest approval events, oldest first", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = scratch.clock.now();
  const ids = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => `review-${from + at}`);
  for (const [from, to, coverage, shown] of [
    [0, 40, "complete", ids(0, 40)],
    [40, 80, "partial", ids(16, 80)],
  ] as const) {
    // As a source may send them, newest first.
    const events = Array.from({ length: to - from }, (_, at) =>
      review(start, to - 1 - at),
    );
    await keepPull(hub, start + to, { coverage, events });
    expect(await shownHistory(hub)).toEqual({ coverage, ids: [...shown] });
  }
});

test("a closed pull request whose old approval events were trimmed says that its history is partial", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = scratch.clock.now();
  const events = [review(start - 40 * DAY, 1), review(start - MINUTE, 2)];
  await keepPull(
    hub,
    start,
    { coverage: "complete", events },
    { state: "closed" },
  );
  expect(await shownHistory(hub)).toEqual({
    coverage: "complete",
    ids: ["review-1", "review-2"],
  });
  const partition = repoPartition(FORGE, WIDGETS.repositoryId);
  while (true) {
    const step = await hub.hub.maintainMeasurements(partition);
    assert(step.ok);
    if (!step.changed) break;
  }
  expect(await shownHistory(hub)).toEqual({
    coverage: "partial",
    ids: ["review-2"],
  });
});

test("work names its repository while that repository is bound", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { repositoryOf } = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories: [WIDGETS],
    now: scratch.clock.now,
  });
  expect([ISSUE, PULL, HIDDEN, "work-1"].map(repositoryOf)).toEqual([
    "sample/widgets",
    "sample/widgets",
    undefined,
    undefined,
  ]);
});

test("a read that a new grant overtook on its way is refused", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { signal } = new AbortController();
  const caller = await hub.viewers.auth.front(
    {
      instanceId: hub.pin.instanceId,
      secret: FRONT_SECRET,
      identity: "alice@example.com",
    },
    signal,
    0,
  );
  assert(caller);
  let ready = true;
  const handlers = workReadHandlers({
    hub: { ...hub.hub, ready: async () => ready },
    viewers: hub.viewers,
    repositories: [WIDGETS],
    now: scratch.clock.now,
  });
  const read = async () =>
    await handlers["work.show"]({
      principal: { ...caller, kind: "front" },
      path: "/feed/work/show",
      message: frame("work.show", { workId: ISSUE }),
      signal,
    } as unknown as HubRequest);
  expect(await read()).toMatchObject({ status: 200 });
  await hub.admin.allowViewer({ ...terms, repositories: ["sample/secrets"] });
  await expect(read()).rejects.toEqual(new RequestRefusal("grant-stale"));
  ready = false;
  await expect(read()).rejects.toEqual(new RequestRefusal("recovery-paused"));
  await expect(
    handlers["work.list"]({
      principal: { ...caller, kind: "front" },
      path: "/feed/work/list",
      message: frame("work.list", {}),
      signal,
    } as unknown as HubRequest),
  ).rejects.toEqual(new RequestRefusal("recovery-paused"));
});
