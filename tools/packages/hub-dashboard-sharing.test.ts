import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  openWork,
  PULL,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const views = ["work", "inbox", "merge"] as const;
const reader = {
  instanceId: "trial-hub",
  principalId: "viewer-a",
  principalKind: "human" as const,
  teamIds: [],
  audience: "browser" as const,
  scopeDigest: "widget-scope",
  grantRevision: 1,
  grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
  capabilities: ["work.read"] as const,
  repositories: [WIDGETS.repoId],
  visibleHostIds: [],
  fleetScope: "none" as const,
  workIdentities: [{ source: FORGE, id: "alice" }],
  activeWork: true,
};

test("same grant and query share a pinned Inbox and roster while each cursor gets its own updates", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  let groups = 0;
  let inbox = 0;
  let journal = 0;
  const readViewer: RecoveredHubStorage["readViewer"] = (at, run, signal) =>
    hub.hub.readViewer(
      at,
      (read, turn) =>
        run(
          {
            ...read,
            dashboardGroups(...args) {
              groups++;
              return read.dashboardGroups(...args);
            },
            feedChangesInSlices(...args) {
              journal++;
              return read.feedChangesInSlices(...args);
            },
            inboxCandidateWorkIds(...args) {
              inbox++;
              return read.inboxCandidateWorkIds(...args);
            },
          },
          turn,
        ),
      signal,
    );
  const feed = createRecoveredFeed({
    storage: { ...hub.hub, readViewer },
    repositories: [WIDGETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: hub.hub.fence.recoveryEpoch,
    now: scratch.clock.now,
  });
  const signal = new AbortController().signal;
  async function snapshot(access = reader, scoped = false) {
    const result = await feed.snapshotInSlices(
      { views: [...views], ...(scoped ? { repoFilter: WIDGETS.repoId } : {}) },
      access,
      false,
      signal,
      async () => access,
      true,
    );
    assert(result.ok, JSON.stringify(result));
    return result.value.cursor;
  }
  async function delta(cursor: string, access = reader) {
    const request = { cursor, waitMs: 0 };
    const prepared = await feed.prepareChanges(request, access, signal);
    const result = feed.changes(request, access, false, undefined, prepared);
    assert(result.ok, JSON.stringify(result));
    assert(result.value.cursor);
    return { ...result.value, cursor: result.value.cursor };
  }

  const old = await snapshot();
  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "alice",
    workflowState: "in-progress",
  });
  const current = await snapshot();
  const scoped = await snapshot(reader, true);
  const another = { ...reader, principalId: "viewer-b" };
  const separate = await snapshot(another);
  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "bob",
    workflowState: "backlogged",
  });
  // A placement label changed in another repository invalidates the stored
  // Inbox even though these readers cannot see the label's issue.
  scratch.advance(1);
  await keepIssue(hub, HIDDEN, scratch.clock.now(), {
    issueLabels: ["jig:hold"],
  });
  groups = 0;
  inbox = 0;
  journal = 0;
  const [a, b, c] = await Promise.all([
    delta(old),
    delta(current),
    delta(current),
  ]);
  expect(a.removals).not.toContain(ISSUE);
  expect(b.removals).toContain(ISSUE);
  expect(c).toEqual(b);
  expect(b.updates.map(({ workId }) => workId)).not.toContain(PULL);
  expect({ groups, inbox, journal }).toEqual({
    groups: 1,
    inbox: 1,
    journal: 2,
  });
  await delta(scoped);
  await delta(separate, another);
  expect({ groups, inbox }).toEqual({ groups: 3, inbox: 3 });

  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "bob",
    workflowState: "backlogged",
    title: "Ordinary backlog read",
  });
  const unrelated = await delta(b.cursor);
  expect(unrelated.updates).toEqual([]);
  expect(groups).toBe(3);
  expect(inbox).toBe(3);
});

test("a hold that expires during snapshot authorization withholds current confirmation", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();
  await keepIssue(hub, ISSUE, nowMs, {
    assignee: "bob",
    workflowState: "backlogged",
  });
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments) VALUES ('work','timed-hold',?,'hold','operator',1,?)",
      [ISSUE, JSON.stringify({ args: { holdUntilAtMs: nowMs + 1_000 } })],
    );
  });
  const feed = createRecoveredFeed({
    storage: hub.hub,
    repositories: [WIDGETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: hub.hub.fence.recoveryEpoch,
    now: scratch.clock.now,
  });
  const signal = new AbortController().signal;
  const result = await feed.snapshotInSlices(
    { views: ["work", "inbox"] },
    reader,
    false,
    signal,
    async () => {
      scratch.advance(1_000);
      return reader;
    },
    true,
  );
  assert(result.ok, JSON.stringify(result));
  expect(result.value.rows.map(({ workId }) => workId)).toContain(ISSUE);
  expect(result.value.currentActiveWork).toBeUndefined();
  const request = { cursor: result.value.cursor, waitMs: 0 };
  const prepared = await feed.prepareChanges(request, reader, signal);
  const next = feed.changes(request, reader, false, undefined, prepared);
  assert(next.ok, JSON.stringify(next));
  expect(next.value.removals).toContain(ISSUE);
});
