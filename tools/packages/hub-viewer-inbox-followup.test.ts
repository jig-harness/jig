import { expect, test } from "bun:test";
import { SOURCE_INELIGIBLE_COOLDOWN_MS } from "../../packages/hub/src/storage/repo-hold-labels.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  askChanges,
  askSnapshot,
  assignOutsideMine,
  compactHeaders,
  enrollHost,
  keepManagedPull,
  MERGE_SHA,
  mine,
  publishSeededWork,
  takeOver,
  watchOutsideAttention,
} from "./hub-viewer-inbox-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  storeWork,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Batch = ViewerBatchReply["payload"];

function seedPublishedPull(hub: TestHub, number: string) {
  storeWork(hub, (db) => {
    db.run("INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')", [
      ISSUE,
      ISSUE,
    ]);
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease',1,NULL,NULL,'published',1)",
      [ISSUE, "a".repeat(32)],
    );
    db.run(
      `INSERT INTO effect VALUES ('work','opening',?,1,?,'forge.write',
          '{"action":"pr-open","repo":"sample/widgets","baseBranch":"main"}',
          'digest',1,'confirmed-applied',?,1)`,
      [
        ISSUE,
        "1".repeat(32),
        JSON.stringify({ appliedProof: { forgeRecordId: number } }),
      ],
    );
  });
}

test.each(["taken over", "published"])(
  "a closed issue holding a merged follow-up stays visible when its pull was %s",
  async (origin) => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await enrollHost(hub, scratch);
    await hub.admin.allowViewer({ ...terms, ...mine });
    assignOutsideMine(hub);
    const watchPull = await watchOutsideAttention(hub, PULL);
    const watchIssue = await watchOutsideAttention(hub, ISSUE);
    await keepManagedPull(
      hub,
      scratch.clock.now(),
      7,
      "Follow-up work",
      "feat/followup",
      "open",
      {},
      [ISSUE],
    );
    if (origin === "taken over") {
      await takeOver(hub, 7);
    } else {
      seedPublishedPull(hub, "7");
    }
    const detail = async () => {
      const reply = await ask(
        hub,
        "feed",
        "/feed/work/show",
        asAlice,
        frame("work.show", { workId: PULL }),
      );
      expect(reply.status).toBe(200);
      return (reply.payload as unknown as { row: { reason: string } }).row
        .reason;
    };
    scratch.advance(1_000);
    await keepIssue(hub, ISSUE, scratch.clock.now(), {
      state: "closed",
      assignee: "bob",
      issueLabels: ["jig:hold"],
    });
    scratch.advance(1_000);
    await keepManagedPull(
      hub,
      scratch.clock.now(),
      7,
      "Follow-up work",
      "feat/followup",
      "merged",
      { mergeSha: MERGE_SHA },
    );
    expect(await detail()).toContain(
      "Its follow-up waits until the hold or stop is released",
    );
    await watchPull(true);
    await watchIssue(true);
    scratch.advance(1_000);
    await keepIssue(hub, ISSUE, scratch.clock.now(), {
      state: "closed",
      assignee: "bob",
      issueLabels: [],
    });
    expect(await detail()).toContain("Its follow-up is next");
    await watchPull(true);
    await watchIssue(false);

    scratch.advance(1_000);
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO event_record VALUES
        ('work','source-ineligible',?,1,?,?, '{"attempt":1,"leaseId":"old","version":1}')`,
        [PULL, PULL, scratch.clock.now()],
      );
    });
    await publishSeededWork(hub, 1);
    expect(await detail()).toContain(
      "Its follow-up waits until the hold or stop is released",
    );
    const cooldown = await watchOutsideAttention(hub, PULL, true);
    scratch.advance(SOURCE_INELIGIBLE_COOLDOWN_MS);
    expect(await detail()).toContain("Its follow-up is next");
    await cooldown(true);

    // A request limit names when it ends, and the page follows the clock.
    const waitsUntilMs = scratch.clock.now() + 1_800_000;
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO event_record VALUES ('work','followup-wait',?,1,?,?,?)`,
        [
          PULL,
          PULL,
          scratch.clock.now(),
          JSON.stringify({ untilMs: waitsUntilMs, version: 1 }),
        ],
      );
    });
    await publishSeededWork(hub, 100);
    const until =
      Temporal.Instant.fromEpochMilliseconds(waitsUntilMs).toString();
    expect(await detail()).toContain(
      `Its follow-up waits: the tracker's request limit is used up, or its evidence could not be read. No machine starts it before ${until}.`,
    );
    const limit = await watchOutsideAttention(hub, PULL, true);
    scratch.advance(1_800_000);
    expect(await detail()).toContain("Its follow-up is next");
    await limit(true);

    storeWork(hub, (db) => {
      db.run("INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')", [
        PULL,
        PULL,
      ]);
      db.run(
        "INSERT INTO offer VALUES ('work','followup',?,'boot',?,1,1,'claimed',1,?)",
        [
          "a".repeat(32),
          PULL,
          JSON.stringify({ followup: { mergeSha: MERGE_SHA, issue: ISSUE } }),
        ],
      );
      db.run(
        "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'followup-lease',1,NULL,NULL,'completed',1)",
        [PULL, "a".repeat(32)],
      );
      db.run("INSERT INTO attempt_recovery VALUES ('work',?,1,'followup',1)", [
        PULL,
      ]);
    });
    scratch.advance(1_000);
    await keepManagedPull(
      hub,
      scratch.clock.now(),
      7,
      "Follow-up complete",
      "feat/followup",
      "merged",
      { mergeSha: MERGE_SHA },
    );
    await watchPull(false);
  },
);

test("an open managed pull outside Mine remains visible until it is given up", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const read = async (state: "open" | "closed") => {
    scratch.advance(1_000);
    await keepManagedPull(
      hub,
      scratch.clock.now(),
      7,
      "Work outside Mine",
      "feat/managed",
      state,
      { mergeable: "CONFLICTING", mergeState: "DIRTY" },
    );
  };
  await read("open");
  const compact = await watchOutsideAttention(hub, PULL);
  await takeOver(hub, 7);
  await compact(true);
  await read("closed");
  await compact(false);
});

test("the feed refreshes an active pull when review permission expires", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const now = scratch.clock.now();
  await keepManagedPull(hub, now, 7, "Review task", "feat/review", "open", {
    reviewPermissionPoints: [
      { id: "thread", revision: 1, expiresAtMs: now + 10_000 },
    ],
  });
  await takeOver(hub, 7);
  const read = async () => {
    const reply = await askSnapshot(
      hub,
      { views: ["work", "inbox"] },
      compactHeaders,
    );
    expect(reply.status).toBe(200);
    return reply.payload as unknown as Snapshot;
  };
  const skipped = expect.objectContaining({
    workId: PULL,
    reason: expect.stringContaining("write access could not be verified"),
  });
  const before = await read();
  expect(before.rows).not.toContainEqual(skipped);
  scratch.advance(10_000);
  expect((await read()).rows).toContainEqual(skipped);
  const reply = await askChanges(
    hub,
    { cursor: before.cursor },
    compactHeaders,
  );
  expect(reply.status).toBe(200);
  expect((reply.payload as unknown as Batch).updates).toContainEqual(skipped);
});

test("an invalid opening record cannot pick another pull by its numeric prefix", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  scratch.advance(1_000);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { author: "bob", mergeableState: "dirty" },
  });
  const reply = await askSnapshot(
    hub,
    { views: ["work", "inbox"] },
    compactHeaders,
  );
  expect(reply.status).toBe(200);
  const { cursor, rows } = reply.payload as unknown as Snapshot;
  expect(rows.map(({ workId }) => workId)).not.toContain(PULL);
  seedPublishedPull(hub, "7bad");
  await publishSeededWork(hub, 1);
  const next = await askChanges(hub, { cursor }, compactHeaders);
  expect(next.status).toBe(200);
  expect(
    (next.payload as unknown as Batch).updates.map(({ workId }) => workId),
  ).not.toContain(PULL);
  await watchOutsideAttention(hub, PULL);
});
