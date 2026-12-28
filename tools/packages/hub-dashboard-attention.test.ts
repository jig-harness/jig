import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { publishSeededWork } from "./hub-viewer-inbox-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const compact = {
  ...asAlice,
  "x-jig-active-work": "1",
  "x-jig-shown-occurrence": "1",
};
const outside = { assignee: "bob", workflowState: "backlogged" } as const;

async function snapshot(
  hub: TestHub,
  headers: Record<string, string> = compact,
) {
  const answer = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work", "inbox", "health"] }),
  );
  expect(answer.status).toBe(200);
  return answer.payload as unknown as ViewerSnapshotReply["payload"];
}

async function changes(hub: TestHub, cursor: string) {
  const answer = await ask(
    hub,
    "feed",
    "/feed/changes",
    compact,
    frame("viewer.changes", { cursor }),
  );
  expect(answer.status).toBe(200);
  const batch = answer.payload as unknown as ViewerBatchReply["payload"];
  if (!batch.cursor) throw new TypeError("The batch must have a watch cursor.");
  return { ...batch, cursor: batch.cursor };
}

async function grantMine(hub: TestHub) {
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
}

for (const kind of ["stop", "hold", "timed hold"] as const) {
  test(`${kind} outside Mine releases its hold but keeps an unfinished run visible`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await grantMine(hub);
    const started = scratch.clock.now();
    await keepIssue(hub, ISSUE, started, outside);
    const prior = await snapshot(hub);
    expect(prior.rows.some(({ workId }) => workId === ISSUE)).toBe(false);
    storeWork(hub, (db) => {
      db.run(
        "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,?,1,'{}')",
        [ISSUE, started],
      );
      db.run(
        "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'ended',?,NULL,NULL,'failed',?)",
        [ISSUE, "a".repeat(32), started + 60_000, started - 60_000],
      );
    });
    scratch.advance(1);
    const path = kind === "stop" ? "stop" : "hold";
    const before = (await snapshot(hub, asAlice)).rows.find(
      ({ workId }) => workId === ISSUE,
    );
    const placed = await ask(
      hub,
      "feed",
      `/feed/requests/${path}`,
      await browser(hub),
      frame(`work.${path}`, {
        workId: ISSUE,
        idempotencyKey: "place-control",
        reason: "Wait for a decision",
        ...(kind === "stop"
          ? { scope: "stage", stage: "pickup" }
          : {
              expectedEvidenceRevision: before?.evidenceRevision,
              ...(kind === "timed hold"
                ? { holdUntilAtMs: started + 60_000 }
                : {}),
            }),
      }),
    );
    expect(placed.status).toBe(200);
    const row = expect.objectContaining({
      workId: ISSUE,
      ...(kind === "stop" ? { state: "stopped" } : {}),
      blockerKinds: expect.arrayContaining([
        kind === "stop" ? "stopped" : "hold",
      ]),
    });
    expect((await snapshot(hub, asAlice)).rows).toContainEqual(row);
    const entered = await changes(hub, prior.cursor);
    expect(entered.updates).toContainEqual(row);
    const current = await snapshot(hub);
    expect(current.rows).toContainEqual(row);
    const held = current.rows.find(({ workId }) => workId === ISSUE);
    if (kind === "timed hold") {
      scratch.advance(60_000);
    } else {
      const released = await ask(
        hub,
        "feed",
        "/feed/requests/release",
        await browser(hub),
        frame("work.release", {
          workId: ISSUE,
          expectedEvidenceRevision: held?.evidenceRevision,
          holdId: held?.holds?.[0]?.holdId,
          idempotencyKey: "release-control",
        }),
      );
      expect(released.status).toBe(200);
    }
    expect((await changes(hub, entered.cursor)).removals).not.toContain(ISSUE);
    const released = (await snapshot(hub)).rows.find(
      ({ workId }) => workId === ISSUE,
    );
    expect(released).toBeDefined();
    expect(released?.holds ?? []).toEqual([]);
  });
}

for (const kind of [
  "hold label",
  "failed run",
  "exhausted attempts",
  "publication refusal",
] as const) {
  test(`${kind} retains the outside item until its recorded reason is cleared`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await grantMine(hub);
    await keepIssue(hub, ISSUE, scratch.clock.now(), outside);
    await keepIssue(hub, HIDDEN, scratch.clock.now(), outside);
    const prior = await snapshot(hub);
    expect(prior.rows.some(({ workId }) => workId === ISSUE)).toBe(false);
    for (const workId of [ISSUE, HIDDEN]) {
      const now = scratch.clock.now();
      if (kind !== "hold label") {
        storeWork(hub, (db) => {
          db.run(
            "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,NULL,?,'{}')",
            [workId, kind === "exhausted attempts" ? 0 : 1],
          );
          db.run(
            "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,?,?)",
            [
              workId,
              (workId === ISSUE ? "a" : "b").repeat(32),
              `ended-${workId}`,
              now + 60_000,
              kind === "publication refusal" ? "refused" : "failed",
              now - 60_000,
            ],
          );
          if (kind === "publication refusal")
            db.run(
              "INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments) VALUES ('work',?,?,'hold','hub',1,'{}')",
              [`refused:${workId}`, workId],
            );
        });
      }
      scratch.advance(1);
      await keepIssue(hub, workId, scratch.clock.now(), {
        ...outside,
        title: "Needs a person",
        ...(kind === "hold label" ? { issueLabels: ["jig:hold"] } : {}),
      });
    }
    if (kind !== "hold label") await publishSeededWork(hub, 1);
    const entered = await changes(hub, prior.cursor);
    expect(entered.updates.map(({ workId }) => workId)).toContain(ISSUE);
    expect(entered.updates.map(({ workId }) => workId)).not.toContain(HIDDEN);
    expect((await snapshot(hub)).rows.map(({ workId }) => workId)).toContain(
      ISSUE,
    );
    if (kind !== "hold label") {
      storeWork(hub, (db) => {
        db.run("UPDATE attempt SET terminal='completed' WHERE work_id=?", [
          ISSUE,
        ]);
        db.run("UPDATE work_order SET remaining=1 WHERE work_id=?", [ISSUE]);
        db.run(
          "UPDATE control_request SET disposition='superseded' WHERE target=?",
          [ISSUE],
        );
      });
    }
    scratch.advance(1);
    await keepIssue(hub, ISSUE, scratch.clock.now(), {
      ...outside,
      title: "Resolved",
      ...(kind === "hold label" ? { issueLabels: [] } : {}),
    });
    expect((await changes(hub, entered.cursor)).removals).toContain(ISSUE);
    expect(
      (await snapshot(hub)).rows.map(({ workId }) => workId),
    ).not.toContain(ISSUE);
  });
}

test("an outside decision still has a row beyond the Inbox card limit", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await grantMine(hub);
  const now = scratch.clock.now();
  await keepIssue(hub, ISSUE, now, outside);
  storeWork(hub, (db) => {
    db.run(`WITH RECURSIVE n(i) AS (VALUES(1000) UNION ALL SELECT i+1 FROM n WHERE i<1199)
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,assignee,presence)
      SELECT 'tracker:github.com',json_array('1001',CAST(i AS TEXT)), 'issue', 'open', '1001',
        CAST(i AS TEXT), '{}', i, 'Waiting issue', 'backlogged', 'bob', '{}' FROM n`);
    db.run(`INSERT INTO work_order
      SELECT 'work','issue:github.com:1001:'||issue_key,'refs/heads/main',1,1,NULL,0,'{}'
      FROM source_item WHERE p='tracker:github.com' AND evidence_rev>=1000`);
    db.run(
      `INSERT INTO attempt
      SELECT p,work_id,1,?,'boot',1,work_id,?,NULL,NULL,'failed',?
      FROM work_order WHERE remaining=0`,
      ["a".repeat(32), now + 60_000, now - 60_000],
    );
  });
  const prior = await snapshot(hub);
  expect(prior.inbox).toHaveLength(200);
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,NULL,0,'{}')",
      [ISSUE],
    );
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'newer',?,NULL,NULL,'failed',?)",
      [ISSUE, "a".repeat(32), now + 60_000, now],
    );
  });
  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    ...outside,
    title: "A newer decision",
  });
  await publishSeededWork(hub, 1);
  const next = await changes(hub, prior.cursor);
  expect(next.inboxUpdates ?? []).toEqual([]);
  expect(next.updates.map(({ workId }) => workId)).toContain(ISSUE);
  const answer = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    compact,
    frame("viewer.snapshot", { views: ["work", "inbox"], limit: 200 }),
  );
  const first = answer.payload as unknown as ViewerSnapshotReply["payload"];
  expect(first.page.totalEstimate).toBe(201);
  expect(first.inbox.map(({ workId }) => workId)).not.toContain(ISSUE);
  const hasRow = first.rows.some(({ workId }) => workId === ISSUE);
  if (!hasRow) {
    const answer = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      compact,
      frame("viewer.snapshot", {
        views: ["work", "inbox"],
        limit: 200,
        pageCursor: first.page.nextCursor,
      }),
    );
    const last = answer.payload as unknown as ViewerSnapshotReply["payload"];
    expect(last.rows.map(({ workId }) => workId)).toContain(ISSUE);
  }
});

test("a hold label in another case keeps its issue and pull outside Mine", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await grantMine(hub);
  // Beyond ASCII too, where SQLite's lower() would not fold.
  await hub.hub.recordRepoHoldLabels(
    WIDGETS.repositoryId,
    ["jig:hold", "ops:h\u00f6ld"],
    scratch.clock.now(),
  );
  const shown = async () =>
    (await snapshot(hub)).rows.map(({ workId }) => workId);
  for (const [issueLabel, pullLabel, held] of [
    ["JIG:Hold", "Ops:H\u00d6LD", true],
    ["Ops:H\u00d6LD", "JIG:Hold", true],
    ["jig:holder", "hold", false],
  ] as const) {
    scratch.advance(1);
    await keepIssue(hub, ISSUE, scratch.clock.now(), {
      ...outside,
      issueLabels: ["bug", issueLabel],
    });
    await keepPull(hub, scratch.clock.now(), undefined, {
      facts: { mergeableState: "dirty", pullLabels: ["bug", pullLabel] },
    });
    const rows = await shown();
    expect([rows.includes(ISSUE), rows.includes(PULL)]).toEqual([held, held]);
  }
});

test("a hold label keeps a conflicting pull outside Mine until its label is removed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await grantMine(hub);
  const prior = await snapshot(hub);
  expect(prior.rows.map(({ workId }) => workId)).not.toContain(PULL);
  scratch.advance(1);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { mergeableState: "dirty", pullLabels: ["jig:hold"] },
  });
  const added = await changes(hub, prior.cursor);
  expect(added.updates.map(({ workId }) => workId)).toContain(PULL);
  expect((await snapshot(hub)).rows.map(({ workId }) => workId)).toContain(
    PULL,
  );
  scratch.advance(1);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { mergeableState: "dirty", pullLabels: [] },
  });
  expect((await changes(hub, added.cursor)).removals).toContain(PULL);
  expect((await snapshot(hub)).rows.map(({ workId }) => workId)).not.toContain(
    PULL,
  );
});

test("an unresolved merge outcome holds its pull outside Mine until acknowledged", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await grantMine(hub);
  const prior = await snapshot(hub);
  expect(prior.rows.map(({ workId }) => workId)).not.toContain(PULL);
  const nowMs = scratch.clock.now();
  const requestId = "waiting-for-merge-outcome";
  storeWork(hub, (db) => {
    db.run("INSERT INTO merge_wish VALUES ('work',?,?,?)", [
      PULL,
      requestId,
      canonicalJson({
        pullId: PULL,
        repoId: terms.repositories[0],
        workId: PULL,
        heldBy: [PULL],
        principalId: "viewer",
        grantRevision: 1,
        epoch: hub.hub.fence.recoveryEpoch,
        baseRef: "main",
        baseSha: "a".repeat(40),
        evidenceRevision: 1,
        wish: {
          requestId,
          mode: "merge",
          stage: "needs-person",
          askedAtMs: nowMs,
          endsAtMs: nowMs + 60_000,
          headSha: "b".repeat(40),
        },
        send: {
          reservation: "merge-send",
          hostId: "a".repeat(32),
          evidence: "merge-evidence",
          revision: 1,
          tries: 1,
          until: nowMs,
          identity: "publisher",
        },
      }),
    ]);
  });
  scratch.advance(1);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { title: "Await merge confirmation" },
  });
  const added = await changes(hub, prior.cursor);
  expect(added.updates.map(({ workId }) => workId)).toContain(PULL);
  const waiting = await snapshot(hub);
  expect(waiting.rows.map(({ workId }) => workId)).toContain(PULL);
  expect(waiting.inbox).toContainEqual(
    expect.objectContaining({ workId: PULL, category: "escalated-effect" }),
  );
  expect(
    await hub.admin.acknowledgeMergeContradiction(
      requestId,
      "operator",
      "Checked the merge outcome",
    ),
  ).toEqual({ requestId, acknowledged: true });
  expect((await changes(hub, added.cursor)).removals).toContain(PULL);
  expect((await snapshot(hub)).rows.map(({ workId }) => workId)).not.toContain(
    PULL,
  );
});

for (const field of ["baseRefusal", "dispatchBaseRefusal"] as const) {
  test(`${field} keeps the reason current when an outside item is already in the roster`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await grantMine(hub);
    await keepIssue(hub, ISSUE, scratch.clock.now(), outside);
    const ref = sourceItemOf(ISSUE);
    if (!ref) throw new TypeError("The issue must have a source reference.");
    const source = hub.hub.captureSourceTarget({
      partition: ref.partition,
      target: ref.item,
    });
    const pickup = {
      workId: ISSUE,
      target: canonicalJson([ref.partition, ref.item]),
      watermark: source.watermark,
      evaluation: 1,
    };
    await hub.hub.keepPickups([{ ...pickup, record: {} }], []);
    const prior = await snapshot(hub);
    expect(prior.rows.map(({ workId }) => workId)).not.toContain(ISSUE);
    const keep = async (reason: string) => {
      scratch.advance(1);
      expect(
        await hub.hub.keepPickups(
          [{ ...pickup, record: { [field]: reason } }],
          [],
        ),
      ).toMatchObject({ ok: true, changed: true });
    };
    await keep("The managed base branch is missing.");
    const entered = await changes(hub, prior.cursor);
    expect(entered.updates.map(({ workId }) => workId)).toContain(ISSUE);
    expect((await snapshot(hub)).rows.map(({ workId }) => workId)).toContain(
      ISSUE,
    );
    await keep("The managed base branch cannot be read.");
    const updated = await changes(hub, entered.cursor);
    expect(updated.updates).toContainEqual(
      expect.objectContaining({
        workId: ISSUE,
        reason: expect.stringContaining("cannot be read"),
      }),
    );
    await keep("");
    expect((await changes(hub, updated.cursor)).removals).toContain(ISSUE);
    expect(
      (await snapshot(hub)).rows.map(({ workId }) => workId),
    ).not.toContain(ISSUE);
  });
}
