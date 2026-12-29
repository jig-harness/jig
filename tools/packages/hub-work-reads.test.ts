// Scope: what a viewer reads of the work of a whole Hub that no host has
// joined, over its real listeners and through the harness's own client.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import {
  sourceItemOf,
  workIdOf,
} from "../../packages/hub/src/storage/index.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { settlePull } from "../../packages/hub/src/storage/pull-settlement.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { workReadHandlers } from "../../packages/hub/src/viewer/work-reads.ts";
import { viewPositions } from "../../packages/hub/src/viewer/view-positions.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  frame,
  hello,
  refused,
  signIn,
  terms,
} from "./hub-viewer-requests.ts";
import {
  bothReads,
  cliToken,
  client,
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  MINUTE,
  openWork,
  PULL,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const HOST = "d".repeat(32);
const DAY = 1_440 * MINUTE;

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
          reason: "No offer is open. History coverage: unknown.",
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

test("the list begins with the newest open work", async () => {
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
    page: { limit: 1, hasMore: true, totalEstimate: 3 },
  });
  // A reader of one repository reads the same list as everybody else's.
  expect(
    await listed(hub, { filter: { repoIds: ["sample/widgets"] } }),
  ).toMatchObject({ ids: [newest, PULL, ISSUE] });
});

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
      access: {
        repositories: ["sample/widgets"],
        visibleHostIds: seen,
        fleetScope: seen.length > 0 ? "all" : "none",
      },
      signal: new AbortController().signal,
    } as unknown as ViewerReadContext);
    assert(shown.ok);
    // The list asks less of an item with no record, and must say the same.
    const [alone, listed] = [ISSUE].flatMap((id) => bothReads(hub, id));
    expect(listed).toEqual(alone);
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
    reason: `Offered to a machine until ${at(5)}. ${history}`,
  });
  // The newest word of the host says which of its runners cannot work.
  const says = (
    revision: number,
    accountWalls: object[],
    unplacedWork?: object[],
  ) =>
    storeWork(hub, (db) => {
      db.run(
        "INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details) VALUES (?,'host-status','boot',?,'boot',?,?,'complete',?,?)",
        [
          `host:${HOST}`,
          revision,
          start,
          start + revision,
          HOST,
          JSON.stringify({
            version: 1,
            payload: { accountWalls, unplacedWork },
          }),
        ],
      );
    });
  const wall = { provider: "codex", state: "exhausted" };
  const offered = `Offered to a machine until ${at(5)}.`;
  says(1, [
    { ...wall, resetsAtMs: start + 3 * MINUTE },
    { provider: "claude", state: "approaching", resetsAtMs: null },
  ]);
  await expectRow({
    reason: `${offered} Its machine skips codex until ${at(3)}: the limit is reached. ${history}`,
  });
  seen = [];
  await expectRow({ reason: `Offered until ${at(5)}. ${history}` });
  seen = [HOST];
  says(2, [{ ...wall, resetsAtMs: null }]);
  await expectRow({
    reason: `${offered} Its machine skips codex: the sign-in failed. ${history}`,
  });
  // An account that may not pay waits for a person, whatever end its host gave.
  const why = "Account Maple may not pay";
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ('work','launch-payer','issue:other',1,?,?,?)",
      [
        HOST,
        start,
        JSON.stringify({ reason: why, retryMs: 60 * MINUTE, runner: "codex" }),
      ],
    );
  });
  const barred = { ...wall, resetsAtMs: start + 60 * MINUTE };
  says(3, [barred]);
  await expectRow({
    reason: `${offered} Its machine skips codex: account Maple may not pay. ${history}`,
  });
  says(4, [barred], [{ workId: ISSUE, reason: `codex: ${why}. Wait.` }]);
  await expectRow({ reason: `${offered} codex: ${why}. Wait. ${history}` });
  says(5, [{ ...wall, resetsAtMs: start }]);
  await expectRow({ reason: `${offered} ${history}` });
  const nobody = "No agent is available for repair.";
  says(
    6,
    [],
    [
      { workId: "issue:other", reason: "Other work." },
      { workId: ISSUE, reason: nobody },
    ],
  );
  await expectRow({ reason: `${offered} ${nobody} ${history}` });
  seen = [];
  await expectRow({ reason: `Offered until ${at(5)}. ${history}` });
  seen = [HOST];
  scratch.advance(5 * MINUTE);
  await expectRow({
    state: "waiting",
    reason: `No offer to a machine is open. ${history}`,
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
  // A launch that was withdrawn before its start leaves the attempt another.
  const launched = (id: string, model: string, minute: number) =>
    storeWork(hub, (db) => {
      const target = { model, runnerChoice: `Chose ${id}.` };
      db.run(
        "INSERT INTO effect VALUES ('work',?,?,1,?,'launch',?,'digest',?,'settled','{}',?)",
        [
          id,
          ISSUE,
          id.padEnd(32, "0"),
          JSON.stringify(target),
          start,
          start + minute * MINUTE,
        ],
      );
    });
  launched("a", "gpt-6.2-sol", 5);
  launched("b", "claude-opus-5-5", 6);
  await expectRow(
    {
      reason: `Attempt 1 (Claude, claude-opus-5-5) is running; its lease ends at ${at(10)}. Chose b. ${history}`,
    },
    1,
  );
  storeWork(hub, (db) => db.run("DELETE FROM effect"));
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
      terminal='finished:${"a".repeat(55)}'`);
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

test("shared opening reads compare the bases of every matching opening effect", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'opening',1,NULL,NULL,'published',1)`,
      [ISSUE, HOST],
    );
    const opening = db.query(
      `INSERT INTO effect VALUES ('work',?,?,?,?,'forge.write',?,'digest',1,
        'confirmed-applied',?,1)`,
    );
    for (const [id, attempt, repo, baseBranch, forgeRecordId] of [
      ["valid", 1, "sample/widgets", "main", "7"],
      ["no-repo", 1, null, "other", "7"],
      ["no-attempt", 2, "sample/widgets", "other", "7"],
      ["other-pull", 1, "sample/widgets", "other", "8"],
      ["numeric-id", 1, "sample/widgets", "other", 7],
    ] as const) {
      opening.run(
        id,
        ISSUE,
        attempt,
        id.padStart(32, "0"),
        JSON.stringify({ action: "pr-open", repo, baseBranch }),
        JSON.stringify({ appliedProof: { forgeRecordId } }),
      );
    }
  });
  const readBoth = (baseChanged: true | undefined) => {
    const shared = hub.hub.openedPullsIn(FORGE, WIDGETS.repositoryId).get(PULL);
    assert(shared);
    const ordinary = hub.hub.workItem(PULL, [WIDGETS.repositoryId]);
    expect(ordinary?.baseChanged).toBe(baseChanged);
    expect(hub.hub.workItem(PULL, [WIDGETS.repositoryId], shared)).toEqual(
      ordinary,
    );
  };

  readBoth(true);
  for (const id of ["no-repo", "no-attempt"]) {
    storeWork(hub, (db) =>
      db.run("DELETE FROM effect WHERE reservation=?", [id]),
    );
    readBoth(id === "no-repo" ? true : undefined);
  }
});

test.each([
  { terminal: null, followup: "working" },
  { terminal: "completed", followup: "done" },
])(
  "shared opening reads keep a $followup follow-up visible",
  async ({ terminal, followup }) => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const ref = sourceItemOf(PULL);
    assert(ref);
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'opening',1,NULL,NULL,'published',1)`,
        [ISSUE, HOST],
      );
      db.run(
        `INSERT INTO effect VALUES ('work','opening',?,1,?,'forge.write',
        '{"action":"pr-open","repo":"sample/widgets","baseBranch":"main"}','digest',1,'confirmed-applied',
        '{"appliedProof":{"forgeRecordId":"7"}}',1)`,
        [ISSUE, "1".repeat(32)],
      );
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'followup',1,NULL,NULL,?,1)`,
        [PULL, HOST, terminal],
      );
      db.run(
        `INSERT INTO offer VALUES ('work','followup',?,'boot',?,1,1,'pending',1,'{"followup":{}}')`,
        [HOST, PULL],
      );
      db.run("INSERT INTO attempt_recovery VALUES ('work',?,1,'followup',1)", [
        PULL,
      ]);
      settlePull(
        drizzle({ client: db }),
        ref,
        "merged",
        { mergeSha: "a".repeat(40) },
        scratch.clock.now(),
      );
    });
    const shared = hub.hub.openedPullsIn(FORGE, WIDGETS.repositoryId).get(PULL);
    assert(shared);
    const ordinary = hub.hub.workItem(PULL, [WIDGETS.repositoryId]);
    expect(ordinary?.settled?.followup).toBe(followup);
    expect(hub.hub.workItem(PULL, [WIDGETS.repositoryId], shared)).toEqual(
      ordinary,
    );
    expect(hub.hub.followupsToOffer(FORGE, WIDGETS.repositoryId)).toEqual([]);
  },
);

test("the list spends its reads on items the Hub has a record of", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [ISSUE],
    );
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease-1',1,NULL,NULL,'published',1)`,
      [ISSUE, HOST],
    );
    db.run(
      `INSERT INTO effect VALUES ('work','r-1',?,1,?,'forge.write',
        '{"action":"pr-open","repo":"sample/widgets"}','digest',1,'confirmed-applied',
        '{"appliedProof":{"forgeRecordId":"7"}}',1)`,
      [ISSUE, "1".repeat(32)],
    );
    db.run(
      "INSERT INTO control_request VALUES ('work','hold-1',?,'hold','person',1,'{}',NULL)",
      [ISSUE],
    );
  });
  // A hold on the issue also holds the pull request that it opened.
  for (const workId of [ISSUE, PULL]) {
    const [alone, listed] = bothReads(hub, workId);
    expect(alone).toMatchObject({ controls: ["hold"] });
    expect(listed).toEqual(alone);
  }

  using database = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  let asked = 0;
  const db = new Proxy(drizzle({ client: database }), {
    get(target, name, self) {
      if (name === "all") asked += 1;
      return Reflect.get(target, name, self);
    },
  });
  const list = () => {
    asked = 0;
    const { items } = workItemOperations(
      db as object as Queries,
      () => nowMs,
    ).openWorkItems([WIDGETS.repositoryId], 100);
    return { items: items.length, asked };
  };
  const before = list();
  for (let number = 100; number < 120; number += 1)
    await keepIssue(hub, `issue:${FORGE}:1001:${number}`, nowMs);
  const after = list();
  expect(after.items - before.items).toBe(20);
  // Each more item is read once, and nothing else is asked of it.
  expect(after.asked - before.asked).toBeLessThanOrEqual(20);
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
    { facts: { state: "closed" } },
  );
  expect(await shownHistory(hub)).toEqual({
    coverage: "complete",
    ids: ["review-1", "review-2"],
  });
  const partition = sourceItemOf(PULL)?.partition ?? "";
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
    positions: viewPositions({
      hub: hub.hub,
      repositories: [WIDGETS],
      now: scratch.clock.now,
    }),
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

test("a pull request whose last read failed names that read and when the next one comes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const ref = sourceItemOf(PULL);
  assert(ref);
  const reason = async () =>
    ((await show(hub, PULL)).payload as unknown as { row: { reason?: string } })
      .row.reason ?? "";
  expect(await reason()).not.toContain("read of the pull request");
  const observedAtMs = scratch.clock.now();
  const holdUntilAtMs = observedAtMs + 2 * MINUTE;
  const gap = {
    partition: ref.partition,
    target: ref.item,
    reason: "incomplete-read" as const,
    holdUntilAtMs,
    observedAtMs,
  };
  expect((await hub.hub.recordCoverageGap(gap)).ok).toBe(true);
  const at = Temporal.Instant.fromEpochMilliseconds(holdUntilAtMs).toString();
  expect(await reason()).toContain(
    `The last read of the pull request failed: the answer was incomplete. Jig tries again after ${at}.`,
  );
  // However much else there is to say, the failed read is never cut off.
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO attempt VALUES ('work',?,${Number.MAX_SAFE_INTEGER},?,'boot',1,
        'lease-7',2,NULL,NULL,'completed',1)`,
      [PULL, HOST],
    );
    for (const action of ["hold", "stop"])
      db.run(
        "INSERT INTO control_request VALUES ('work',?,?,?,'hub',1,'{}',NULL)",
        [`${action}-7`, PULL, action],
      );
    db.run(
      "INSERT INTO offer VALUES ('work','offer-7',?,'boot',?,1,1,'pending',?,'{}')",
      [HOST, PULL, observedAtMs + 5 * MINUTE],
    );
  });
  const long = await reason();
  expect(long).toStartWith("Stopped until a person releases it. On hold.");
  expect(long.length).toBeLessThanOrEqual(256);
  expect(long).toContain(`Jig tries again after ${at}.`);
  // A newer delivery makes the pull due at once, so its hold says nothing.
  const change = {
    partition: ref.partition,
    target: ref.item,
    authenticatedIdentity: "delivery-7",
    bodyDigest: `sha256:${"d".repeat(64)}`,
    receivedAtMs: observedAtMs,
  } as const;
  expect((await hub.hub.recordWebhookDelivery(change)).ok).toBe(true);
  expect(await reason()).toContain("Jig tries again soon.");
  // The next failure sets a hold of its own, until that one ends.
  scratch.advance(MINUTE);
  const again = { ...gap, observedAtMs: scratch.clock.now() };
  expect((await hub.hub.recordCoverageGap(again)).ok).toBe(true);
  expect(await reason()).toContain(`Jig tries again after ${at}.`);
  scratch.advance(MINUTE);
  expect(await reason()).toContain("Jig tries again soon.");
  await keepPull(hub, scratch.clock.now());
  expect(await reason()).not.toContain("read of the pull request");
});

test("the selected pull's diff is read under its grant and drops a reply overtaken by revocation", async () => {
  using scratch = enrollmentScratch();
  let calls = 0;
  let beforeReply: (() => Promise<void>) | undefined;
  await using hub = await openWork(scratch, {
    workDiff: async ({ repositoryId, prNumber }) => {
      expect(repositoryId).toBe(WIDGETS.repositoryId);
      expect(prNumber).toBe(7);
      calls += 1;
      await beforeReply?.();
      return {
        truncated: false,
        files: [{ path: "secret.ts", binary: false, hunk: "+secret" }],
      };
    },
  });
  const read = (workId: string) =>
    ask(
      hub,
      "feed",
      "/feed/work/diff",
      asAlice,
      frame("work.diff", { workId }),
    );
  const shown = await read(PULL);
  expect(shown.status).toBe(200);
  expect(shown.payload).toMatchObject({
    files: [{ path: "secret.ts", hunk: "+secret" }],
    truncated: false,
  });
  expect(calls).toBe(1);

  const hide = async () => {
    await hub.admin.allowViewer({ ...terms, repositories: ["sample/secrets"] });
  };
  beforeReply = hide;
  const revoked = await read(PULL);
  expect(revoked).toEqual(refused(403, "grant-changed"));
  expect(JSON.stringify(revoked)).not.toContain("secret.ts");

  const outside = await read(PULL);
  expect(outside.status).toBe(404);
  expect(JSON.stringify(outside)).not.toContain("secret.ts");
  expect(calls).toBe(2);
});

test.each([
  { term: "grant", ttl: MINUTE, status: 403, code: "grant-changed" },
  { term: "session", ttl: 12 * 60 * MINUTE, status: 401, code: "unauthorized" },
])(
  "the selected pull's diff reply cannot outlive the viewer $term",
  async ({ term, ttl, status, code }) => {
    using scratch = enrollmentScratch();
    let asked = false;
    await using hub = await openWork(scratch, {
      workDiff: async () => {
        asked = true;
        scratch.advance(ttl);
        return {
          files: [{ path: "expired.ts", binary: false, hunk: "+content" }],
          truncated: false,
        };
      },
    });
    if (term === "grant")
      await hub.admin.allowViewer({ ...terms, lifetimeMs: ttl });
    const credentials = term === "grant" ? asAlice : (await signIn(hub)).write;
    const reply = await ask(
      hub,
      term === "grant" ? "feed" : "auth",
      "/feed/work/diff",
      credentials,
      frame("work.diff", { workId: PULL }),
    );
    expect(asked).toBe(true);
    expect(reply).toEqual(refused(status, code));
    expect(JSON.stringify(reply)).not.toContain("expired.ts");
  },
);
