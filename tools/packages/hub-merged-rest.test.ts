// Scope: an issue that stays open after its pull request was merged, from the
// read of the issue on GitHub, which has no state for an open pull request, to
// the offer and to what the dashboard and the Inbox say of it.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type {
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { createRetryTurns } from "../../packages/hub/src/program/retry-turns.ts";
import {
  AUTHORS,
  BOT,
  botMerge,
  listsMerge,
  openAdoption,
} from "./hub-adoption-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  issueAnswer,
  list,
  PULL,
  pullAnswer,
  REFRESHED,
} from "./hub-read-fixture.ts";
import {
  ISSUE_WORK,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
  show,
} from "./hub-takeover-fixture.ts";
import {
  asAlice,
  ask,
  browser,
  frame,
  refused,
  terms,
} from "./hub-viewer-requests.ts";

const LABEL = "pickup";
const RESUME = "The rest of the issue is still open.";
const GRANTED = "Another attempt is available.";
const NEXT_STEP = "Choose Dispatch to start it.";
const CLOSES = {
  closingIssuesReferences: list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]),
};
type On = Awaited<ReturnType<typeof openTakeover>>;
type Lease = Exclude<Awaited<ReturnType<On["claim"]>>, string>;

const refusal = (code: string) => expect.objectContaining({ code });

/** A Hub that has read the issue, and a viewer who may work on it. */
async function world<T extends On>(opened: Promise<T>): Promise<T>;
async function world(): Promise<On>;
async function world(opened: Promise<On> = openTakeover()) {
  const on = await opened;
  await on.seedIssue();
  await on.hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "work.operate", "fleet.read"],
    fleetScope: "all",
    repositories: [REPO],
  });
  return on;
}

async function claimed(on: On, workId = ISSUE_WORK): Promise<Lease> {
  const lease = await on.claim(workId);
  assert(typeof lease === "object", String(lease));
  return lease;
}

/** The host publishes the attempt's result as pull request `number`. */
async function publish(on: On, lease: Lease, number = 7) {
  const nowMs = on.scratch.clock.now();
  const { workId, attempt, leaseId, evidenceRevision } = lease;
  const held = {
    ...lease,
    grantRevision: on.host().grantRevision,
  };
  expect(
    await on.store().recordWorkResult({
      hostId: on.host().hostId,
      id: `proposal-${attempt}`,
      authorityGeneration: 1,
      nowMs,
      result: {
        workId,
        attempt,
        leaseId,
        evidenceRevision,
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: PATCH,
        idempotencyKey: `proposal-${attempt}`,
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
  using ledger = openLedger(
    join(on.scratch.directory, "host"),
    INSTANCE_ID,
    on.scratch.clock.now,
  );
  const headBranch = `jig/issue-12-${attempt}`;
  const target = { ...push.target, repo: REPO, branch: headBranch };
  expect(
    await ledger.perform(held, { ...push, target }, async () => ({
      applied: pushed,
    })),
  ).toMatchObject({ state: "applied", reported: true });
  expect(
    await ledger.perform(
      held,
      {
        ...pullRequest,
        target: { ...pullRequest.target, repo: REPO, headBranch },
      },
      async () => ({
        applied: {
          ...opened,
          forgeRecordId: String(number),
          pullRequest: { ...opened.pullRequest, repo: REPO, headBranch },
        },
      }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  expect(await on.complete(lease)).toMatchObject({ ok: true });
}

/** The first attempt opens pull request 7, which names the issue in its text
 * only, as one part of several does. */
async function firstPart(on: On) {
  await on.dispatch();
  await publish(on, await claimed(on));
  await on.read({ more: { isDraft: true } });
}

/** The follow-up of the merge ran, and left the issue open. */
async function followedUp(on: On, workId = PULL_WORK) {
  expect(await on.offer("offerFollowup", workId)).toMatchObject({ ok: true });
  expect(await on.complete(await claimed(on, workId))).toMatchObject({
    ok: true,
  });
}

async function rowOf(on: On, workId = ISSUE_WORK): Promise<ViewerRowUpdate> {
  const { status, payload } = await ask(
    on.hub,
    "feed",
    "/feed/work/show",
    asAlice,
    frame("work.show", { workId }),
  );
  expect(status).toBe(200);
  return (payload as unknown as { row: ViewerRowUpdate }).row;
}

/** The rows the dashboard keeps without being asked for them. */
const isOnDashboard = (on: On) =>
  on
    .store()
    .dashboardUnfinishedWork([String(REPO_ID)], on.scratch.clock.now())
    .members.has(ISSUE_WORK);

async function inboxOf(on: On) {
  const { payload } = await ask(
    on.hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["inbox"] }),
  );
  const { inbox } = payload as unknown as ViewerSnapshotReply["payload"];
  return (inbox ?? []).filter(({ workId }) => workId === ISSUE_WORK);
}

function retry(on: On, headers: Record<string, string>, key: string) {
  const work = on.store().workItem(ISSUE_WORK, [String(REPO_ID)]);
  return ask(
    on.hub,
    "feed",
    "/feed/requests/retry",
    headers,
    frame("work.retry", {
      workId: ISSUE_WORK,
      expectedEvidenceRevision: work?.order?.evidenceRevision,
      idempotencyKey: key,
      attempt: work?.attempt?.number,
    }),
  );
}

/** What the Hub answers a service token that asks for another attempt. */
async function serviceRetry(on: On) {
  let answer: unknown;
  await on.store().decideViewerWork("service-retry", (rows) => {
    answer = rows.record({
      requestId: "service-retry",
      key: "service-retry",
      principalId: "robot",
      principalKind: "service",
      workId: ISSUE_WORK,
      attempt: null,
      action: "retry",
      requestRevision: 1,
      repoId: REPO,
      arguments: { attempt: 1 },
      reason: null,
      payloadDigest: `sha256:${"0".repeat(64)}`,
      outcome: { ok: true },
    });
    return { keep: answer === undefined, value: true };
  });
  return answer;
}

/** A pull request that somebody else opened is handed over and merged. */
async function handedOverPart(on: On) {
  show(on.reads, { more: CLOSES });
  await on.takeOver();
  await on.read({ more: { ...CLOSES, ...merged } });
}

/** The issue gets the pickup label, and the Hub looks for work once. */
async function pickUp(on: On) {
  on.scratch.advance(1_000);
  on.reads.answer("JigIssue", () =>
    issueAnswer({
      updatedAt: on.at(),
      labels: list([{ name: LABEL }]),
    }),
  );
  await on.seedIssue();
  await createPickups({
    storage: on.store(),
    clock: { wallMs: on.scratch.clock.now, sleep: async () => "elapsed" },
    source: on.source,
    inTurn: on.inTurn,
    label: LABEL,
    random: randomBytes,
  }).evaluate(AbortSignal.timeout(5_000));
}

test("an issue whose pull request is open is neither picked up again nor shown as stalled", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: { ...CLOSES, isDraft: true } });
  await pickUp(on);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  await expect(on.dispatch()).rejects.toBeDefined();
  expect(await retry(on, await browser(on.hub), "early")).toEqual(
    refused(409, "budget-exhausted"),
  );
  const row = await rowOf(on);
  expect(row.state).toBe("waiting");
  expect(row.linkedPulls).toMatchObject([{ prNumber: 7, state: "draft" }]);
  expect(row.reason).not.toContain("No attempts remain");
  expect(row.reason).not.toContain(RESUME);
  // GitHub names no state for an open pull request.
  expect(row).not.toHaveProperty("workflowState");
  expect(await inboxOf(on)).toEqual([]);
});

test("an issue that somebody else's open pull request closes is not picked up", async () => {
  await using on = await world();
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  await pickUp(on);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  const row = await rowOf(on);
  expect(row).toMatchObject({
    state: "waiting",
    linkedPulls: [{ prNumber: 7, state: "open" }],
  });
  expect(await inboxOf(on)).toEqual([]);
});

test("a merged pull request is progress, and a person resumes the rest once its follow-up is done", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  const headers = await browser(on.hub);

  // The follow-up may still close the issue, so nobody starts the rest yet.
  expect((await rowOf(on)).reason).not.toContain(RESUME);
  expect(await retry(on, headers, "before-followup")).toEqual(
    refused(409, "budget-exhausted"),
  );
  await followedUp(on);

  const row = await rowOf(on);
  expect(row.state).toBe("waiting");
  expect(row.reason).toContain("Pull request #7 was merged as cccccccccccc.");
  expect(row.reason).toContain(RESUME);
  expect(row.reason).not.toContain("No attempts remain");
  expect(row.linkedPulls).toMatchObject([{ prNumber: 7, state: "merged" }]);
  expect(await inboxOf(on)).toEqual([]);
  expect(isOnDashboard(on)).toBe(true);

  // Nothing starts it by itself, with the pickup label or without.
  await pickUp(on);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  await expect(on.dispatch()).rejects.toEqual(refusal("work-completed"));

  expect((await retry(on, headers, "resume")).status).toBe(200);
  const granted = await rowOf(on);
  expect(granted.reason).toContain(GRANTED);
  expect(granted.reason).not.toContain(RESUME);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("the pickup label starts the rest once a person resumed it", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  await followedUp(on);
  expect((await retry(on, await browser(on.hub), "resume")).status).toBe(200);
  // It goes before automatic work, as any retry that a person asked for.
  expect(on.store().askedRetries()).toMatchObject([
    { workId: ISSUE_WORK, attempt: 1 },
  ]);
  expect((await rowOf(on)).reason).toContain("is queued.");
  await pickUp(on);
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("only a person resumes the rest", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  await followedUp(on);
  expect(await serviceRetry(on)).toMatchObject({ code: "person-required" });
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
});

test("a resumed attempt that fails is shown as one, and can be tried again", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  await followedUp(on);
  const headers = await browser(on.hub);
  expect((await retry(on, headers, "resume")).status).toBe(200);
  await on.dispatch();
  expect(await on.end(await claimed(on), "failed")).toMatchObject({ ok: true });
  // The merge of the first part doesn't hide that the second one failed.
  const row = await rowOf(on);
  expect(row.state).toBe("blocked");
  expect(row.reason).toContain("No attempts remain.");
  expect(await inboxOf(on)).toMatchObject([
    { inboxId: `exhausted:${ISSUE_WORK}:2`, category: "budget-exhausted" },
  ]);
  expect((await retry(on, headers, "again")).status).toBe(200);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 3 });
});

test("a resumed attempt that its host gave back can be resumed again", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  await followedUp(on);
  const headers = await browser(on.hub);
  expect((await retry(on, headers, "resume")).status).toBe(200);
  await on.dispatch();
  expect(await on.end(await claimed(on), "host-shutdown")).toMatchObject({
    ok: true,
  });
  expect((await rowOf(on)).reason).toContain(RESUME);
  expect((await retry(on, headers, "again")).status).toBe(200);
  expect(await retry(on, headers, "twice")).toEqual(
    refused(409, "budget-exhausted"),
  );
  expect((await rowOf(on)).reason).toContain(GRANTED);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 3 });
});

test("a hold on the rest is released, and then the rest waits for a person", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  await followedUp(on);
  const headers = await browser(on.hub);
  const request = async (verb: "hold" | "release", more: object = {}) =>
    ask(
      on.hub,
      "feed",
      `/feed/requests/${verb}`,
      headers,
      frame(`work.${verb}`, {
        workId: ISSUE_WORK,
        expectedEvidenceRevision: (await rowOf(on)).evidenceRevision,
        idempotencyKey: verb,
        ...more,
      }),
    );
  expect((await request("hold", { reason: "later" })).status).toBe(200);
  expect(await retry(on, headers, "held")).toEqual(
    refused(409, "work-stopped"),
  );
  expect((await rowOf(on)).reason).toContain("On hold.");
  const holdId = on.store().workItem(ISSUE_WORK, [String(REPO_ID)])
    ?.holds?.[0]?.holdId;
  expect(await request("release", { holdId })).toMatchObject({ status: 200 });
  await pickUp(on);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  expect((await rowOf(on)).reason).toContain(RESUME);
  expect((await retry(on, headers, "released")).status).toBe(200);
});

test("a person starts the rest after a pull request that was handed over is merged", async () => {
  await using on = await world();
  await handedOverPart(on);
  // Until its follow-up is done, it may still close the issue.
  await expect(on.dispatch()).rejects.toEqual(refusal("already-published"));
  await followedUp(on);
  expect(isOnDashboard(on)).toBe(true);
  await pickUp(on);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 1 });
});

test("only a person tries the rest again after a pull request that was handed over", async () => {
  await using on = await world();
  await on.dispatch();
  expect(await on.end(await claimed(on), "failed")).toMatchObject({ ok: true });
  await handedOverPart(on);
  const headers = await browser(on.hub);
  expect(await retry(on, headers, "before-followup")).toEqual(
    refused(409, "budget-exhausted"),
  );
  await followedUp(on);
  expect(await serviceRetry(on)).toMatchObject({ code: "person-required" });
  expect((await retry(on, headers, "resume")).status).toBe(200);
  // Only a dispatch starts it, so it neither waits its turn nor came too late.
  expect(on.store().askedRetries()).toEqual([]);
  const { reason } = await rowOf(on);
  expect(reason).toContain(GRANTED);
  expect(reason).not.toContain("The retry asked for");
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

/** A host gives the attempt back unused, and then a pull request for the issue
 * that this Hub never worked on is merged. */
async function mergedByAuthor(
  authors: readonly string[],
  end: "host-shutdown" | "failed" = "host-shutdown",
) {
  const on = await world(openAdoption(authors));
  await on.look();
  await on.dispatch();
  expect(await on.end(await claimed(on), end)).toMatchObject({
    ok: true,
  });
  await on.sees({
    more: {
      ...BOT,
      ...CLOSES,
      ...merged,
      mergedAt: on.at(1),
      mergeCommit: {
        ...merged.mergeCommit,
        parents: list([{ oid: "d".repeat(40) }]),
      },
    },
  });
  return on;
}

test("a person resumes the rest after a listed author's merge when the earlier attempt was given back unused", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  expect(on.isTaken()).toBe(true);
  await followedUp(on);
  expect((await rowOf(on)).reason).toContain(RESUME);
  expect(await serviceRetry(on)).toMatchObject({
    code: "retry-slot-available",
  });
  const headers = await browser(on.hub);
  expect((await retry(on, headers, "resume")).status).toBe(200);
  // It grants one attempt, and no second one beside it.
  expect(await retry(on, headers, "twice")).toEqual(
    refused(409, "budget-exhausted"),
  );
  expect((await rowOf(on)).reason).toContain(GRANTED);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
});

const SECOND_PULL = PULL_WORK.replace(/:7$/, ":8");
type Adopted = Awaited<ReturnType<typeof mergedByAuthor>>;

/** The Hub reads another listed author's merge for the same issue whole, and
 * has not adopted it yet. */
async function readsSecondMerge(on: Adopted) {
  on.scratch.advance(300_000);
  listsMerge(on, {
    ...botMerge(on.at()),
    ...CLOSES,
    number: 8,
    databaseId: 7_008,
    url: "https://forge.example/example-owner/sample/pull/8",
    updatedAt: on.at(),
  });
  const second = { ...PULL, target: '["pull",8]' };
  await on.reads.refresher.refresh(second);
  on.scratch.advance(1_000);
  expect(await on.reads.refresher.refresh(second)).toEqual(REFRESHED);
  const [, forgeId = "", repositoryId = ""] = PULL_WORK.split(":");
  expect(
    on.store().mergesToSettle(forgeId, repositoryId, "main").toAdopt,
  ).toMatchObject([{ number: 8, issue: ISSUE_WORK }]);
}

/** Another listed author's merge for the same issue, not followed up yet. */
async function mergedAgain(on: Adopted) {
  await readsSecondMerge(on);
  await on.look();
  expect(on.followups()).toEqual([SECOND_PULL]);
}

async function resume(on: On, key = "resume") {
  expect((await retry(on, await browser(on.hub), key)).status).toBe(200);
}

/** Whether a follow-up lets a retry that a person asked for go first. */
const followupWaits = (on: On) =>
  createRetryTurns({
    storage: on.store(),
    clock: { wallMs: on.scratch.clock.now },
    onLongWait: () => undefined,
  }).defers({ repo: REPO, workId: SECOND_PULL, stage: "followup" });

const offersOf = async (on: On, cursor: string | null) => {
  const served = await on.feed.poll(cursor, { takenOverPulls: true });
  return {
    cursor: served.cursor,
    offered: served.events.flatMap((event) =>
      event.kind === "work.offered" ? [event.payload.workId] : [],
    ),
  };
};

test("resuming the rest after a listed author's merge starts nothing and takes no turn", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  await followedUp(on);
  await resume(on);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  expect(on.store().askedRetries()).toEqual([]);
  expect((await rowOf(on)).reason).not.toContain("is queued.");
  await on.restart();
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  expect((await rowOf(on)).reason).toContain(`${GRANTED} ${NEXT_STEP}`);
  // The pickup label starts the attempt, as it does without the request.
  await pickUp(on);
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

for (const [when, arrives] of [
  ["read but not adopted", readsSecondMerge],
  ["adopted", mergedAgain],
] as const)
  for (const isPressedFirst of [true, false])
    test(`a merge that is ${when} ${isPressedFirst ? "after" : "before"} the press gets its follow-up first, also after a restart`, async () => {
      await using on = await mergedByAuthor(AUTHORS);
      await followedUp(on);
      if (isPressedFirst) await resume(on);
      await arrives(on);
      if (!isPressedFirst)
        await retry(on, await browser(on.hub), "after-merge");
      await on.restart();
      expect(on.store().askedRetries()).toEqual([]);
      expect(followupWaits(on)).toBe(false);
      expect(await on.claim(ISSUE_WORK)).toBe("not offered");
      await on.look();
      expect(on.followups()).toEqual([SECOND_PULL]);
      expect((await rowOf(on)).reason).not.toContain(GRANTED);
      await followedUp(on, SECOND_PULL);
      // The wish outlives the follow-up, and the one attempt is still there.
      const { reason } = await rowOf(on);
      expect(reason).toContain(
        isPressedFirst || arrives === readsSecondMerge ? GRANTED : RESUME,
      );
      await on.dispatch(undefined, {}, on.store());
      expect(await claimed(on)).toMatchObject({ attempt: 2 });
    });

for (const unused of [false, true]) {
  const capacity = unused ? "an unused attempt" : "a spent attempt";
  test(`Work offers Retry after a closed publication and adopted merge with ${capacity}`, async () => {
    await using on = await world(openAdoption(AUTHORS));
    await on.look();
    await firstPart(on);
    on.scratch.advance(1_000);
    await on.read({ more: { state: "CLOSED", updatedAt: on.at() } });
    if (unused) {
      await resume(on, "after-close");
      await on.dispatch();
      expect(await on.end(await claimed(on), "host-shutdown")).toMatchObject({
        ok: true,
      });
    }
    await mergedAgain(on);
    await followedUp(on, SECOND_PULL);

    const before = (await rowOf(on)).reason;
    expect(before).toContain("Pull request #8 was merged as");
    await resume(on, "after-adoption");
    expect(before).toContain(RESUME);
    expect((await rowOf(on)).reason).toContain(GRANTED);
  });
}

test("a request for the rest leaves the offer of a newer merge's follow-up alone", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  await followedUp(on);
  await readsSecondMerge(on);
  await resume(on);
  await on.look();
  await followedUp(on, SECOND_PULL);
  expect(on.followups()).toEqual([]);
});

test("a feed cursor never passes the offer of a resumed attempt while a newer merge is followed up", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  await followedUp(on);
  await resume(on);
  const { cursor } = await offersOf(on, null);
  await on.dispatch();
  await mergedAgain(on);
  // Its follow-up is due and nobody has claimed anything yet.
  expect((await offersOf(on, cursor)).offered).toEqual([ISSUE_WORK]);
  await followedUp(on, SECOND_PULL);
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("a request for the rest keeps an offer that a dispatch already made", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  await followedUp(on);
  await on.dispatch();
  await resume(on);
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("a resumed attempt that its host gave back unused can be resumed again after a listed author's merge", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  await followedUp(on);
  await resume(on);
  await on.dispatch();
  expect(await on.end(await claimed(on), "host-shutdown")).toMatchObject({
    ok: true,
  });
  // The earlier wish was for the attempt that ended, so a person asks again.
  expect((await rowOf(on)).reason).not.toContain(GRANTED);
  await resume(on, "again");
  expect((await rowOf(on)).reason).toContain(GRANTED);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 3 });
});

test("a retry after a failed attempt does not wait for a listed author's merge", async () => {
  await using on = await mergedByAuthor(AUTHORS, "failed");
  await resume(on, "failed");
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

const STOPPED_BY = {
  closed: { state: "CLOSED" },
  held: { labels: list([{ name: "jig:hold" }]) },
};
for (const [how, change] of Object.entries(STOPPED_BY))
  test(`a resumed attempt that is already offered is not claimed once the issue is ${how}`, async () => {
    await using on = await mergedByAuthor(AUTHORS);
    await followedUp(on);
    await resume(on);
    await on.dispatch();
    on.scratch.advance(1_000);
    on.reads.answer("JigIssue", () =>
      issueAnswer({
        updatedAt: on.at(),
        ...change,
        ...(how === "closed" ? { closedAt: on.at() } : {}),
      }),
    );
    await on.seedIssue();
    expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  });

test("the follow-up of a listed author's merge comes before the rest", async () => {
  await using on = await mergedByAuthor(AUTHORS);
  const headers = await browser(on.hub);
  expect((await rowOf(on)).reason).not.toContain(RESUME);
  expect(await retry(on, headers, "before-followup")).toEqual(
    refused(409, "budget-exhausted"),
  );
});

test("without a list of authors, a merge leaves the unused attempt as it was", async () => {
  await using on = await mergedByAuthor([]);
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);
  expect((await rowOf(on)).reason).not.toContain(RESUME);
  expect(await retry(on, await browser(on.hub), "unused")).toEqual(
    refused(409, "budget-exhausted"),
  );
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("the rest stays on the dashboard after an attempt without a pull request and one that was handed over", async () => {
  await using on = await world();
  await on.dispatch();
  expect(await on.complete(await claimed(on))).toMatchObject({ ok: true });
  expect(isOnDashboard(on)).toBe(false);
  await handedOverPart(on);
  await followedUp(on);
  expect(isOnDashboard(on)).toBe(true);
  expect((await rowOf(on)).reason).toContain(RESUME);
  expect((await retry(on, await browser(on.hub), "resume")).status).toBe(200);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("a second part that an attempt opened is resumed from Work after a first one that was handed over", async () => {
  await using on = await world();
  await handedOverPart(on);
  await followedUp(on);
  await on.dispatch();
  await publish(on, await claimed(on), 8);
  on.scratch.advance(1_000);
  show(on.reads, { more: { number: 8, databaseId: 7_008, ...merged } });
  expect(
    await on.reads.refresher.refresh({ ...PULL, target: '["pull",8]' }),
  ).toEqual(REFRESHED);
  expect((await rowOf(on)).reason).not.toContain(RESUME);
  await followedUp(on, PULL_WORK.replace(/:7$/, ":8"));
  const row = await rowOf(on);
  expect(row.reason).toContain("Pull request #8 was merged as cccccccccccc.");
  expect(row.reason).toContain(RESUME);
  // The list of all work says the same.
  const listed = on
    .store()
    .openWorkItems([String(REPO_ID)], 100, 0)
    .items.find(({ workId }) => workId === ISSUE_WORK);
  expect(listed?.settled).toMatchObject({ prNumber: 8, followup: "done" });
  expect((await retry(on, await browser(on.hub), "third")).status).toBe(200);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("a merged pull request of somebody else is named beside a failed attempt, which can be tried again", async () => {
  await using on = await world();
  await on.dispatch();
  expect(await on.end(await claimed(on), "failed")).toMatchObject({ ok: true });
  on.reads.answer("JigPull", () => pullAnswer({ ...CLOSES, ...merged }));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  // The Hub can't tell which came last, so the failure stays in sight.
  const row = await rowOf(on);
  expect(row.linkedPulls).toMatchObject([{ prNumber: 7, state: "merged" }]);
  expect(row.reason).toContain("No attempts remain.");
  expect(await inboxOf(on)).toHaveLength(1);
  expect((await retry(on, await browser(on.hub), "resume")).status).toBe(200);
  await on.dispatch();
  expect(await claimed(on)).toMatchObject({ attempt: 2 });
});

test("an issue that the follow-up closed is over", async () => {
  await using on = await world();
  await firstPart(on);
  await on.read({ more: merged });
  await followedUp(on);
  on.scratch.advance(1_000);
  on.reads.answer("JigIssue", () =>
    issueAnswer({ updatedAt: on.at(), closedAt: on.at(), state: "CLOSED" }),
  );
  await on.seedIssue();
  const row = await rowOf(on);
  expect(row.state).toBe("closed");
  expect(row.reason).not.toContain(RESUME);
  expect(isOnDashboard(on)).toBe(false);
  expect(await retry(on, await browser(on.hub), "late")).toEqual(
    refused(409, "budget-exhausted"),
  );
});
