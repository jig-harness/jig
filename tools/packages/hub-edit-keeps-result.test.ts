// Scope: an issue edited while its agent works (OP-EFF-01): which changes let
// the finished result reach its branch and its draft pull request on the
// running Hub, and which still stop it.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  claim,
  deliver,
  LEASE,
  type Offers,
  openOffers,
  PARTITION,
  REPO,
  stop,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import {
  absentIssue,
  issueData,
  list,
  person,
  refused as denied,
  success,
} from "./hub-read-fixture.ts";

const BRANCH = "jig/issue-12-1";
const NATIVE = "issue_tracker: { facets: { priority: { store: native } } }";

/** The issue as GitHub answers it, with its native priority. */
function issueRead(fields: Record<string, unknown> = {}) {
  const { priority = "High", ...rest } = fields;
  return success({
    repository: {
      databaseId: REPO_ID,
      nameWithOwner: "Example-Owner/Sample",
      owner: { databaseId: OWNER_ID },
      priorityPolicy: { text: NATIVE, isTruncated: false },
      issue: issueData({
        issueFieldValues: list([
          { field: { name: "Priority" }, name: priority },
        ]),
        ...rest,
      }),
    },
  });
}

/** An attempt that claimed the issue, finished and proposed its result. */
async function started() {
  const offers = await openOffers();
  const { hub, host, reads, scratch, feed } = offers;
  reads.answer("JigIssue", () => issueRead());
  await offers.join();
  await offers.dispatch();
  const served = await feed.poll(null);
  expect(await claim(offers, served, LEASE, 7_200_000)).toMatchObject({
    ok: true,
  });
  const [event] = served.events;
  const enrollment = host.state.read();
  if (event?.kind !== "work.offered" || !enrollment)
    throw new Error("nothing was offered");
  const { grantRevision, evidenceRevision } = event.payload;
  const nowMs = scratch.clock.now();
  expect(
    await hub.hub.recordWorkResult({
      hostId: enrollment.hostId,
      id: "proposal",
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: WORK_ID,
        attempt: 1,
        leaseId: LEASE,
        idempotencyKey: "proposal",
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: PATCH,
        evidenceRevision,
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
  const ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const lease = {
    workId: WORK_ID,
    attempt: 1,
    leaseId: LEASE,
    grantRevision,
    evidenceRevision,
  };
  let opens = 0;
  return {
    offers,
    /** How many times the forge was asked to open the draft. */
    opens: () => opens,
    push: () =>
      ledger.perform(
        lease,
        { ...push, target: { ...push.target, repo: REPO, branch: BRANCH } },
        async () => ({ applied: pushed }),
      ),
    draft: () =>
      ledger.perform(
        lease,
        {
          ...pullRequest,
          target: { ...pullRequest.target, repo: REPO, headBranch: BRANCH },
        },
        async () => {
          opens += 1;
          return {
            applied: {
              ...opened,
              pullRequest: {
                ...opened.pullRequest,
                repo: REPO,
                headBranch: BRANCH,
              },
            },
          };
        },
      ),
    async [Symbol.asyncDispose]() {
      ledger[Symbol.dispose]();
      await offers[Symbol.asyncDispose]();
    },
  };
}

let edits = 0;
/** A person changes the issue, and the Hub reads it again. */
async function edit(offers: Offers, fields: Record<string, unknown>) {
  edits += 1;
  const updatedAt = `2026-12-16T13:${String(edits % 60).padStart(2, "0")}:00Z`;
  offers.reads.answer("JigIssue", () => issueRead({ updatedAt, ...fields }));
  await deliver(offers);
  expect(
    await offers.reads.refresher.refresh(
      { partition: PARTITION, target: TARGET },
      AbortSignal.timeout(5_000),
    ),
  ).toMatchObject({ kind: "refreshed" });
}

const done = { state: "applied", reported: true };
const refused = { state: "not-started", code: "stale-revision" };

const PASSING: readonly (readonly [string, Record<string, unknown>])[] = [
  ["title", { title: "A clearer title" }],
  ["labels", { labels: list([{ name: "area:docs" }]) }],
  ["priority", { priority: "Low" }],
  ["assignee", { assignees: list([person(502)]) }],
  ["parent", { parent: { number: 3, repository: { databaseId: REPO_ID } } }],
  ["time of change", {}],
];

test.each([
  ...PASSING,
  ["everything at once", Object.assign({}, ...PASSING.map(([, f]) => f))],
])(
  "a changed %s lets the finished result open its draft once",
  async (_, fields) => {
    await using attempt = await started();
    await edit(attempt.offers, fields);
    expect(await attempt.push()).toMatchObject(done);
    expect(await attempt.draft()).toMatchObject(done);
    expect(await attempt.draft()).toMatchObject(done);
    expect(attempt.opens()).toBe(1);
  },
);

const CLOSED = {
  state: "CLOSED",
  stateReason: "COMPLETED",
  closedAt: "2026-12-16T12:59:00Z",
};

test.each([
  ["closed", CLOSED],
  ["held by jig:hold", { labels: list([{ name: "jig:hold" }]) }],
  ["held by ci:hold", { labels: list([{ name: "ci:hold" }]) }],
] as const)(
  "an issue %s during the run publishes nothing",
  async (_, fields) => {
    await using attempt = await started();
    await edit(attempt.offers, fields);
    expect(await attempt.push()).toMatchObject(refused);
    expect(attempt.opens()).toBe(0);
  },
);

test("a hold label put on between the push and the draft stops the draft until it is off", async () => {
  await using attempt = await started();
  expect(await attempt.push()).toMatchObject(done);
  await edit(attempt.offers, { labels: list([{ name: "jig:hold" }]) });
  expect(await attempt.draft()).toMatchObject(refused);
  expect(attempt.opens()).toBe(0);
  // Once the label is off again, the same result publishes.
  await edit(attempt.offers, { title: "A clearer title" });
  expect(await attempt.draft()).toMatchObject(done);
  expect(attempt.opens()).toBe(1);
});

test.each([
  ["held", "hold"],
  ["stopped", "stop"],
] as const)("work %s during the run publishes nothing", async (_, action) => {
  await using attempt = await started();
  await edit(attempt.offers, { title: "A clearer title" });
  expect((await stop(attempt.offers, WORK_ID, action)).ok).toBe(true);
  expect(await attempt.push()).not.toMatchObject(done);
  expect(attempt.opens()).toBe(0);
});

test.each([
  ["the issue is gone", absentIssue],
  ["the Hub lost its access", denied("access-missing")],
] as const)("a read that says %s stops the result", async (_, answer) => {
  await using attempt = await started();
  const { reads } = attempt.offers;
  reads.answer("JigIssue", () => answer);
  await deliver(attempt.offers);
  await reads.refresher.refresh(
    { partition: PARTITION, target: TARGET },
    AbortSignal.timeout(5_000),
  );
  expect(await attempt.push()).not.toMatchObject(done);
  expect(attempt.opens()).toBe(0);
});

test("a read that fails after an edit stops the result until a read succeeds", async () => {
  await using attempt = await started();
  const { hub, reads } = attempt.offers;
  await edit(attempt.offers, { title: "A clearer title" });
  // The next read fails: a hold or a close may hide behind it.
  reads.answer("JigIssue", () => denied("quota-wait"));
  const item = { partition: PARTITION, target: TARGET };
  expect(
    await reads.refresher.refreshUnmoved(hub.hub.captureSourceTarget(item)),
  ).toMatchObject({ kind: "unread" });
  expect(await attempt.push()).not.toMatchObject(done);
  await edit(attempt.offers, { title: "A clearer title" });
  expect(await attempt.push()).toMatchObject(done);
});

test("an edited issue whose labels are not all read publishes nothing", async () => {
  await using attempt = await started();
  const { reads } = attempt.offers;
  reads.answer("JigIssue", () =>
    issueRead({
      title: "A clearer title",
      updatedAt: "2026-12-16T14:00:00Z",
      labels: list([{ name: "area:docs" }], "more"),
    }),
  );
  await deliver(attempt.offers);
  await reads.refresher.refresh(
    { partition: PARTITION, target: TARGET },
    AbortSignal.timeout(5_000),
  );
  expect(await attempt.push()).not.toMatchObject(done);
  expect(attempt.opens()).toBe(0);
});
