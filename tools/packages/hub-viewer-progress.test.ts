// Scope: one piece of work from its claim to its draft pull request, as its
// viewers see it in the feed while its real host client reports each step.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  isLeaseRenewReply,
  type LeaseRenewRequest,
  type ViewerBatchReply,
  type ViewerRowUpdate,
  type ViewerSnapshotReply,
  type WorkListReply,
  type WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  holdNamed,
  asAlice,
  ask,
  browser,
  frame,
  terms,
} from "./hub-viewer-requests.ts";
import { FORGE, keepPull, storeWork } from "./hub-work-fixture.ts";
import {
  claimedWork,
  LEASE,
  repositories,
  WORK,
} from "./hub-work-result-fixture.ts";

const APPROVAL = "0123456789abcdef01234567";
const PULL = "pull:github.com:12345:7";
const WIDGETS = { repositoryId: "12345", repoId: "sample/widgets" };
const asBob = { ...asAlice, "x-jig-viewer": "bob@example.com" };

/** A viewer's rows, kept up to date from the feed as a page keeps them. */
async function follow(hub: TestHub, headers: Record<string, string>) {
  const first = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work", "merge"] }),
  );
  expect(first.status).toBe(200);
  const snapshot = first.payload as unknown as ViewerSnapshotReply["payload"];
  const rows = new Map(snapshot.rows.map((row) => [row.workId, row]));
  let { cursor } = snapshot;
  return {
    /** The row now, if the feed said that it changed. */
    async changed(workId = WORK): Promise<ViewerRowUpdate | undefined> {
      const reply = await ask(
        hub,
        "feed",
        "/feed/changes",
        headers,
        frame("viewer.changes", { cursor }),
      );
      const batch = reply.payload as unknown as ViewerBatchReply["payload"];
      assert(batch.cursor, JSON.stringify(batch));
      cursor = batch.cursor;
      for (const row of batch.updates) rows.set(row.workId, row);
      return batch.updates.find((row) => row.workId === workId);
    },
    row: (workId = WORK) => rows.get(workId),
  };
}

async function running(scratch: Scratch) {
  const hub = await openHub(scratch, "hub", { repositories });
  const host = await claimedWork(hub, scratch);
  const forge = await hub.hub.addPartition(repoPartition(FORGE, "12345"));
  assert(forge.ok);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "work.operate", "fleet.read"],
    fleetScope: "all",
  });
  await hub.admin.allowViewer({ ...terms, viewer: "front:bob@example.com" });
  const propose = (change: object = {}) =>
    host.report({
      idempotencyKey: "proposal",
      resultKind: "proposal",
      outcome: "proposed",
      patchDigest: PATCH,
      ...change,
    });
  return {
    hub,
    ...host,
    propose,
    alice: await follow(hub, asAlice),
    bob: await follow(hub, asBob),
  };
}

const lease = {
  workId: WORK,
  attempt: 1,
  leaseId: LEASE,
  grantRevision: 1,
  evidenceRevision: 1,
};
const hostLedger = (scratch: Scratch) =>
  openLedger(join(scratch.directory, "host"), "hub", scratch.clock.now);
const branch = async () => ({ applied: pushed });
const seven = async () => ({ applied: opened });

test("a result waits for its owner, is published, and links the pull request to its issue", async () => {
  using scratch = enrollmentScratch();
  const { hub, report, propose, alice, bob } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  expect(alice.row()).toMatchObject({ state: "running" });

  await propose({ approvalId: APPROVAL });
  const waiting = await alice.changed();
  expect(waiting).toMatchObject({
    state: "waiting",
    blockerKinds: ["human-decision"],
    reason: `Attempt 1 waits for approval. In its install folder, see \`proposals\`, then run \`bun --no-env-file --no-install main.js approve ${APPROVAL} --state <dir>\`. <dir>: its \`state\`, or ~/.jig/dispatcher.`,
  });

  const applied = await ledger.perform(lease, push, branch);
  expect(applied).toMatchObject({ state: "applied" });
  const publishing = await alice.changed();
  expect(publishing).toMatchObject({
    state: "running",
    reason: "The machine is publishing the result of attempt 1.",
  });
  expect(publishing).not.toHaveProperty("blockerKinds");

  // The forge may tell the Hub of the pull request before its host does.
  await keepPull(hub, scratch.clock.now(), undefined, {
    repository: WIDGETS,
    facts: { isDraft: true },
  });
  expect(await alice.changed(PULL)).not.toHaveProperty("linkedIssues");
  await ledger.perform(lease, pullRequest, seven);
  expect(await alice.changed()).toMatchObject({
    reason: "Attempt 1 opened draft pull request #7.",
    linkedPulls: [
      {
        prNumber: 7,
        state: "draft",
        linkSource: "dispatcher",
        url: "https://github.com/sample/widgets/pull/7",
      },
    ],
  });
  expect(alice.row(PULL)).toMatchObject({
    linkedIssues: [{ issueId: "7", linkSource: "dispatcher" }],
  });

  await report({}, "2".repeat(32));
  expect(await alice.changed()).toMatchObject({
    state: "waiting",
    reason: "Attempt 1 opened draft pull request #7.",
  });

  // Bob may see the repository and not the host, so nothing tells him of a
  // result, what it waits for or where it went.
  await bob.changed();
  expect(bob.row()).toMatchObject({
    state: "blocked",
    reason: "Attempt 1 ended. No attempts remain.",
  });
  expect(bob.row()).not.toHaveProperty("linkedPulls");
  expect(bob.row(PULL)).not.toHaveProperty("linkedIssues");
  const unclaimed = async (headers: Record<string, string>) => {
    const filter = { unclaimedOnly: true };
    const { payload } = await ask(
      hub,
      "feed",
      "/feed/work/list",
      headers,
      frame("work.list", { filter }),
    );
    const { items } = payload as unknown as WorkListReply["payload"];
    return items.map(({ workId }) => workId);
  };
  // Nor does a filter: only Alice learns that the work is free again.
  expect(await unclaimed(asAlice)).toEqual([WORK, PULL]);
  expect(await unclaimed(asBob)).toEqual([PULL]);
});

test("a pull request that names its issue still shows that an attempt opened it", async () => {
  using scratch = enrollmentScratch();
  const { hub, propose, alice, bob } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  await propose();
  await ledger.perform(lease, push, branch);
  await keepPull(hub, scratch.clock.now(), undefined, {
    repository: WIDGETS,
    closes: [WORK],
  });
  const stated = { linkedPulls: [{ prNumber: 7, linkSource: "pr-body" }] };
  expect(await alice.changed()).toMatchObject(stated);
  await ledger.perform(lease, pullRequest, seven);
  expect((await alice.changed())?.linkedPulls).toMatchObject([
    { prNumber: 7, linkSource: "dispatcher" },
  ]);
  // Who may not see the host learns only what the pull request says itself.
  await bob.changed();
  expect(bob.row()).toMatchObject(stated);
});

test("a pull request whose answer was lost is linked once the owner has found it", async () => {
  using scratch = enrollmentScratch();
  const { hub, propose, alice } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  await propose();
  await ledger.perform(lease, push, branch);
  await ledger.perform(lease, pullRequest, async () => {
    throw new Error("the answer is lost");
  });
  const { reservationId, invocationId } =
    ledger.history(WORK, 1).at(-1) ?? assert.fail("no effect");
  assert(reservationId && invocationId);
  await alice.changed();
  expect(alice.row()).toMatchObject({
    reason: "The machine is publishing the result of attempt 1.",
  });
  const found = await hub.hub.resolveEffect({
    reservationId,
    invocationId,
    operatorId: "owner",
    externalCheckSummary: "GitHub shows pull request 7.",
    decision: "applied",
    proof: opened,
  });
  expect(found).toMatchObject({ ok: true });
  expect(await alice.changed()).toMatchObject({
    reason: "Attempt 1 opened draft pull request #7.",
  });
});

test("an attempt names its agent and model to who may see its host", async () => {
  using scratch = enrollmentScratch();
  const { hub, report, propose, alice: legacy } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  const headers = withRunFacts;
  const alice = await follow(hub, headers);
  const bob = await follow(hub, { ...headers, ...asBob });
  expect(alice.row()).toMatchObject({ workId: WORK, state: "running" });
  expect(alice.row()).not.toHaveProperty("agentModel");

  const workerRunId = "7".repeat(32);
  const startedAtMs = scratch.clock.now();
  await ledger.perform(
    lease,
    {
      effectKind: "launch",
      target: {
        workflow: "pickup",
        model: "gpt-6.2-sol",
        workspaceDigest: PATCH,
        bindingAuthorityGeneration: 1,
      },
    },
    async () => ({
      applied: { kind: "launch-started", workerRunId, startedAtMs },
    }),
  );
  expect(await alice.changed()).toMatchObject({ agentModel: "gpt-6.2-sol" });
  for (const row of await readRows(hub, headers))
    expect(row).toMatchObject({ workId: WORK, agentModel: "gpt-6.2-sol" });
  expect(await legacy.changed()).toMatchObject({ workId: WORK });
  for (const row of [legacy.row(), ...(await readRows(hub, modern))]) {
    expect(row).toMatchObject({ workId: WORK });
    expect(row).not.toHaveProperty("agentModel");
  }
  expect(await bob.changed()).toMatchObject({ workId: WORK });
  for (const row of [
    bob.row(),
    ...(await readRows(hub, { ...headers, ...asBob })),
  ]) {
    expect(row).toMatchObject({ workId: WORK });
    expect(row).not.toHaveProperty("agentModel");
  }
  expect(alice.row()?.reason).toStartWith(
    "Attempt 1 (Codex, gpt-6.2-sol) is running; its lease ends at ",
  );
  await ledger.exited(WORK, 1, {
    kind: "launch-exited",
    workerRunId,
    exitCode: 0,
    zeroLiveProcesses: true,
    exitedAtMs: startedAtMs,
  });
  await propose({ approvalId: APPROVAL });
  await alice.changed();
  expect(alice.row()?.reason).toStartWith(
    "Attempt 1 (Codex, gpt-6.2-sol) waits for approval. ",
  );
  expect(alice.row()?.reason).toEndWith("or ~/.jig/dispatcher.");
  await report({ outcome: "failed" }, "2".repeat(32));
  await alice.changed();
  expect(alice.row()?.reason).toStartWith(
    "Attempt 1 (Codex, gpt-6.2-sol) ended: failed.",
  );
  await bob.changed();
  expect(JSON.stringify(bob.row())).not.toContain("gpt");
});

const launch = {
  effectKind: "launch",
  target: {
    workflow: "pickup",
    model: "gpt-6.2-sol",
    workspaceDigest: PATCH,
    bindingAuthorityGeneration: 1,
  },
} as const;
const RUN = "7".repeat(32);
const times = (row?: ViewerRowUpdate) => [
  row?.agentStartedAtMs,
  row?.agentEndedAtMs,
  row?.approvalAskedAtMs,
];

const modern = {
  ...asAlice,
  Accept: 'application/json; profile="urn:jig:work-timing"',
};
const withRunFacts = { ...modern, "x-jig-work-run-facts": "1" };

async function readRows(
  hub: TestHub,
  headers: Record<string, string>,
  workId = WORK,
) {
  const list = await ask(
    hub,
    "feed",
    "/feed/work/list",
    headers,
    frame("work.list", {}),
  );
  const detail = await ask(
    hub,
    "feed",
    "/feed/work/show",
    headers,
    frame("work.show", { workId }),
  );
  expect([list.status, detail.status]).toEqual([200, 200]);
  const { items } = list.payload as unknown as WorkListReply["payload"];
  const { row } = detail.payload as unknown as WorkShowReply["payload"];
  return [
    items.find((row) => row.workId === workId),
    row,
    (await follow(hub, headers)).row(workId),
  ];
}

test("attempt contact and account are visible only to opted-in viewers who can see its host", async () => {
  using scratch = enrollmentScratch();
  const { hub, client, signer, report } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  const headers = { ...withRunFacts, "x-jig-work-attempt-contact": "1" };
  const alice = await follow(hub, headers);
  const bob = await follow(hub, { ...headers, ...asBob });
  const earlier = await follow(hub, withRunFacts);
  const absent = (row: ViewerRowUpdate | undefined) => {
    expect(row).toMatchObject({ workId: WORK });
    expect(row).not.toHaveProperty("agentAccount");
    expect(row).not.toHaveProperty("lastContactAtMs");
  };
  absent(alice.row());

  const started = scratch.clock.now();
  await ledger.perform(
    lease,
    {
      ...launch,
      target: {
        ...launch.target,
        route: { runner: "sample", account: "Cedar" },
      },
    },
    async () => ({
      applied: {
        kind: "launch-started",
        workerRunId: RUN,
        startedAtMs: started,
      },
    }),
  );
  expect(await alice.changed()).toMatchObject({
    agentModel: launch.target.model,
    agentAccount: "Cedar",
    lastContactAtMs: started,
  });
  const oldRow = await earlier.changed();
  expect(oldRow).toMatchObject({ agentModel: launch.target.model });
  absent(oldRow);
  await bob.changed();
  absent(bob.row());

  scratch.advance(60_000);
  const renewed = scratch.clock.now();
  const request: LeaseRenewRequest = {
    kind: "lease.renew",
    v: 1,
    id: "8".repeat(32),
    payload: { leases: [{ leaseId: LEASE, workId: WORK, attempt: 1 }] },
  };
  const renewal = await client.signed(
    "/v1/lease/renew",
    request,
    signer(),
    isLeaseRenewReply,
  );
  expect(renewal.payload.results).toMatchObject([{ status: "renewed" }]);
  expect(await alice.changed()).toMatchObject({ lastContactAtMs: renewed });
  for (const row of await readRows(hub, headers))
    expect(row).toMatchObject({
      agentAccount: "Cedar",
      lastContactAtMs: renewed,
    });
  for (const row of await readRows(hub, { ...headers, ...asBob })) absent(row);
  for (const row of await readRows(hub, withRunFacts)) absent(row);

  scratch.advance(60_000);
  await report();
  expect(await alice.changed()).toMatchObject({
    agentAccount: "Cedar",
    lastContactAtMs: scratch.clock.now(),
  });
});

async function readTimes(
  hub: TestHub,
  headers: Record<string, string>,
  workId = WORK,
) {
  return (await readRows(hub, headers, workId)).map(times);
}

test("a row says since when its agent runs, when it ended and since when it waits", async () => {
  using scratch = enrollmentScratch();
  const { hub, report, propose } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  const alice = await follow(hub, modern);
  const bob = await follow(hub, { ...modern, ...asBob });
  const legacy = await follow(hub, asAlice);
  // The grant says nothing of a start.
  expect(times(alice.row())).toEqual([undefined, undefined, undefined]);

  const started = scratch.clock.now();
  await ledger.perform(lease, launch, async () => ({
    applied: {
      kind: "launch-started",
      workerRunId: RUN,
      startedAtMs: started,
    },
  }));
  expect(times(await alice.changed())).toEqual([started, undefined, undefined]);
  expect(await readTimes(hub, modern)).toEqual(
    Array(3).fill([started, undefined, undefined]),
  );
  expect(await readTimes(hub, asAlice)).toEqual(
    Array(3).fill([undefined, undefined, undefined]),
  );
  expect(times(await legacy.changed())).toEqual([
    undefined,
    undefined,
    undefined,
  ]);

  scratch.advance(60_000);
  const ended = scratch.clock.now();
  await ledger.exited(WORK, 1, {
    kind: "launch-exited",
    workerRunId: RUN,
    exitCode: 0,
    zeroLiveProcesses: true,
    exitedAtMs: ended,
  });
  expect(times(await alice.changed())).toEqual([started, ended, undefined]);

  scratch.advance(5_000);
  const asked = scratch.clock.now();
  await propose({ approvalId: APPROVAL });
  expect(times(await alice.changed())).toEqual([started, ended, asked]);

  await ledger.perform(lease, push, branch);
  expect(times(await alice.changed())).toEqual([started, ended, undefined]);

  // The pull request tells of the run that opened it.
  await keepPull(hub, scratch.clock.now(), undefined, { repository: WIDGETS });
  await ledger.perform(lease, pullRequest, seven);
  await alice.changed();
  expect(times(alice.row(PULL))).toEqual([started, ended, undefined]);
  expect(await readTimes(hub, modern, PULL)).toEqual(
    Array(3).fill([started, ended, undefined]),
  );

  await report({}, "2".repeat(32));
  await alice.changed();
  expect(times(alice.row())).toEqual([started, ended, undefined]);
  // Who may not see the host learns of no run on it.
  await bob.changed();
  for (const [workId, row] of [
    [WORK, bob.row()],
    [PULL, bob.row(PULL)],
  ] as const) {
    expect(row).toMatchObject({ workId });
    expect(times(row)).toEqual([undefined, undefined, undefined]);
  }
});

test("a run that ended at once is no unknown one, and a launch that failed never started", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  const alice = await follow(hub, withRunFacts);
  const at = scratch.clock.now();
  await ledger.perform(lease, launch, async () => ({
    refused: {
      kind: "launch-spawn-failed",
      refusedAtMs: at,
      reason: "No program",
    },
  }));
  await alice.changed();
  expect(times(alice.row())).toEqual([undefined, undefined, undefined]);
  expect(alice.row()).not.toHaveProperty("agentModel");
  await ledger.perform(lease, launch, async () => ({
    applied: { kind: "launch-started", workerRunId: RUN, startedAtMs: at },
  }));
  await ledger.exited(WORK, 1, {
    kind: "launch-exited",
    workerRunId: RUN,
    exitCode: 0,
    zeroLiveProcesses: true,
    exitedAtMs: at,
  });
  await alice.changed();
  expect(times(alice.row())).toEqual([at, at, undefined]);
  expect(alice.row()).toMatchObject({ agentModel: launch.target.model });
});

test("an issue shows the rounds of its pull request only to who may see that link", async () => {
  using scratch = enrollmentScratch();
  const { hub, propose } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  await propose();
  await keepPull(hub, scratch.clock.now(), undefined, { repository: WIDGETS });
  await ledger.perform(lease, push, branch);
  await ledger.perform(lease, pullRequest, seven);
  const rounds = { "x-jig-work-rounds": "1" };
  const alice = await follow(hub, { ...asAlice, ...rounds });
  const bob = await follow(hub, { ...asBob, ...rounds });
  const unread = {
    count: 1,
    newComments: ["absent"],
    comments: "absent",
    openThreads: "absent",
  };
  expect(alice.row()?.reviewRounds).toEqual(unread as never);
  expect(alice.row(PULL)?.reviewRounds).toEqual(unread as never);
  // Bob may read the pull request, and not which work opened it.
  expect(bob.row(PULL)?.reviewRounds).toEqual(unread as never);
  expect(bob.row()).toMatchObject({ workId: WORK });
  expect(bob.row()).not.toHaveProperty("reviewRounds");

  await hub.hub.recordReviewPage({
    sourceInstanceId: FORGE,
    repositoryId: WIDGETS.repositoryId,
    prNumber: 7,
    headSha: "a".repeat(40),
    observedAtMs: scratch.clock.now(),
    reviewPage: {
      inventoryDigest: `sha256:${"a".repeat(64)}`,
      offset: 0,
      total: 0,
    },
    summaryFindings: [],
    threads: [],
  });
  // Both rows follow one read of the review.
  await alice.changed();
  for (const workId of [WORK, PULL])
    expect(alice.row(workId)?.reviewRounds).toMatchObject({
      newComments: [0],
      openThreads: 0,
    });
});

test("a pull request of another repository is not taken for one of this", async () => {
  using scratch = enrollmentScratch();
  const { hub, propose } = await running(scratch);
  await using _ = hub;
  using ledger = hostLedger(scratch);
  const startedAtMs = scratch.clock.now();
  await ledger.perform(lease, launch, async () => ({
    applied: { kind: "launch-started", workerRunId: RUN, startedAtMs },
  }));
  await ledger.exited(WORK, 1, {
    kind: "launch-exited",
    workerRunId: RUN,
    exitCode: 0,
    zeroLiveProcesses: true,
    exitedAtMs: startedAtMs,
  });
  await propose();
  await keepPull(hub, scratch.clock.now(), undefined, { repository: WIDGETS });
  await ledger.perform(lease, push, branch);
  await ledger.perform(lease, pullRequest, seven);
  const linked = await follow(hub, withRunFacts);
  expect(linked.row()).toHaveProperty("linkedPulls");
  expect(linked.row(PULL)).toMatchObject({ repairRounds: 0 });
  expect(linked.row(PULL)).toMatchObject({ agentStartedAtMs: startedAtMs });
  // As if the host's scope held a second repository, with a number 7 too.
  storeWork(hub, (db) => {
    db.run(
      "UPDATE effect SET target_body=json_set(target_body,'$.repo','sample/other')",
    );
  });
  const after = await follow(hub, withRunFacts);
  expect(after.row()).not.toHaveProperty("linkedPulls");
  expect(after.row(PULL)).not.toHaveProperty("repairRounds");
  expect(after.row(PULL)).not.toHaveProperty("linkedIssues");
  expect(after.row(PULL)).not.toHaveProperty("agentStartedAtMs");
});

test("who may not see the host sees only a running attempt while a result waits", async () => {
  using scratch = enrollmentScratch();
  const { hub, propose, bob } = await running(scratch);
  await using _ = hub;
  const before = bob.row();
  await propose({ approvalId: APPROVAL });
  await bob.changed();
  expect(bob.row()).toEqual(before as ViewerRowUpdate);
  expect(before).toMatchObject({
    state: "running",
    reason: "Attempt 1 is running.",
  });
});

test("a host that asks nobody is publishing at once", async () => {
  using scratch = enrollmentScratch();
  const { hub, propose, alice } = await running(scratch);
  await using _ = hub;
  await propose();
  expect(await alice.changed()).toMatchObject({
    state: "running",
    reason: "The machine is publishing the result of attempt 1.",
  });
  await expect(propose({ approvalId: "0; rm -rf ~" })).rejects.toMatchObject({
    code: "invalid-request",
  });
});

test("work is asked to stop until its host confirms, and stopped from then on", async () => {
  using scratch = enrollmentScratch();
  const { hub, report, propose, alice, bob } = await running(scratch);
  await using _ = hub;
  await propose({ approvalId: APPROVAL });
  const write = await browser(hub);
  const send = (verb: "hold" | "stop" | "release", payload: object) =>
    ask(
      hub,
      "feed",
      `/feed/requests/${verb}`,
      write,
      frame(`work.${verb}`, {
        workId: WORK,
        idempotencyKey: verb,
        reason: "Checking",
        ...payload,
      }),
    );
  const requestOf = async (answer: ReturnType<typeof send>) => {
    const { status, payload } = await answer;
    expect(status).toBe(200);
    return (payload as unknown as { requestId: string }).requestId;
  };
  const held = await requestOf(send("hold", { expectedEvidenceRevision: 1 }));
  expect(await alice.changed()).toMatchObject({
    state: "running",
    blockerKinds: ["hold"],
    reason: expect.stringContaining(
      "Asked to hold. The machine has not confirmed it yet.",
    ),
  });
  const stopped = await requestOf(
    send("stop", { scope: "attempt", attempt: 1 }),
  );
  const asked = {
    state: "running",
    blockerKinds: ["stopped", "hold"],
    reason: expect.stringContaining(
      "Asked to stop. The machine has not confirmed it yet.",
    ),
  };
  expect(await alice.changed()).toMatchObject(asked);
  expect(await bob.changed()).toMatchObject({
    state: "running",
    blockerKinds: ["stopped", "hold"],
    reason: expect.stringContaining("Asked to stop. Waiting for confirmation."),
  });

  await report({ outcome: "aborted" }, "2".repeat(32));
  expect(await alice.changed()).toMatchObject({
    state: "stopped",
    reason:
      "Stopped until a person releases it. On hold. Attempt 1 ended: aborted. No attempts remain.",
  });
  for (const holdId of [stopped, held].map(holdNamed))
    await requestOf(
      send("release", {
        expectedEvidenceRevision: 1,
        idempotencyKey: holdId,
        holdId,
      }),
    );
  expect(await alice.changed()).not.toHaveProperty("blockerKinds");
});

test("a lease that ends stops the work, whether or not its host answers", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice } = await running(scratch);
  await using _ = hub;
  await ask(
    hub,
    "feed",
    "/feed/requests/stop",
    await browser(hub),
    frame("work.stop", {
      workId: WORK,
      idempotencyKey: "stop",
      scope: "attempt",
      attempt: 1,
      reason: "Checking",
    }),
  );
  expect(await alice.changed()).toMatchObject({ state: "running" });
  scratch.advance(300_001);
  expect(await alice.changed()).toMatchObject({ state: "stopped" });
});
