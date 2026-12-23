// Scope: one issue on its way to a host (OP-HOST-01): the administrator's
// dispatch decision over the real governed read, storage and refusals, and the
// feed that serves the offer to its host through the Hub's own listener.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createIssueLister } from "../../packages/hub/src/intake/index.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import type { IssueSource } from "../../packages/hub/src/program/issue-offers.ts";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  claim,
  deliver,
  feedOf,
  ISSUE,
  LEASE,
  OFFER_MS,
  type Offers,
  type Served,
  openOffers,
  PARTITION,
  REPO,
  refusal,
  SCOPE,
  stop,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import { BASE, FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  launch,
  launched,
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
  baseAnswer,
  issueAnswer,
  list,
  openIssuesAnswer,
  refused,
} from "./hub-read-fixture.ts";

test("a dispatched issue reaches its host once, also after the Hub restarts", async () => {
  await using offers = await openOffers();
  const { hub, scratch, feed, dispatch } = offers;
  const { hostId } = await offers.join();
  const empty = await feed.poll(null);
  expect(empty.events).toEqual([]);

  const offered = await dispatch();
  expect(offered).toEqual({
    workId: WORK_ID,
    offerId: expect.stringMatching(/^[a-f0-9]{32}$/),
    hostId,
    title: "Sample issue",
    baseBranch: "main",
    baseSha: BASE,
  });
  const first = await feed.poll(empty.cursor);
  expect(first.reset).toBeUndefined();
  expect(first.events).toMatchObject([
    {
      kind: "work.offered",
      payload: {
        offerId: offered.offerId,
        workId: WORK_ID,
        repo: REPO,
        actionKind: "pickup",
        target: {
          targetKind: "pickup",
          itemId: "12",
          baseSha: BASE,
          baseBranch: "main",
        },
        evaluationGeneration: 1,
        offerExpiresAtMs: scratch.clock.now() + OFFER_MS,
      },
    },
  ]);
  // The next position has nothing, and a host that lost the answer asks again.
  expect((await feed.poll(first.cursor)).events).toEqual([]);
  expect((await feed.poll(empty.cursor)).events).toEqual(first.events);

  await hub.restart(Number(new URL(hub.pin.hubUrl).port));
  expect((await feed.poll(null)).events).toEqual(first.events);
  expect((await feed.poll(first.cursor)).events).toEqual([]);
  expect(await claim(offers, first)).toMatchObject({ ok: true });
  expect((await feed.poll(null)).events).toEqual([]);
});

test("an offer ends with its time, its evidence, a hold, a stop or its host's process", async () => {
  for (const end of [
    ({ scratch }: Offers) => scratch.advance(OFFER_MS),
    deliver,
    (offers: Offers) => stop(offers, WORK_ID, "hold"),
    (offers: Offers) => stop(offers, WORK_ID, "stop"),
    ({ host }: Offers) => host.restart(),
  ]) {
    await using offers = await openOffers();
    await offers.join();
    await offers.dispatch();
    expect((await offers.feed.poll(null)).events).toHaveLength(1);
    await end(offers);
    expect((await offers.feed.poll(null)).events).toEqual([]);
  }
});

test("an offer waits while a read of its issue fails, and an attempt goes on", async () => {
  await using offers = await openOffers();
  const { hub, reads, feed } = offers;
  await offers.join();
  await offers.dispatch();
  const served = await feed.poll(null);
  expect(served.events).toHaveLength(1);
  const item = { partition: PARTITION, target: TARGET };
  const failedRead = async () => {
    reads.answer("JigIssue", () => refused("quota-wait"));
    const captured = hub.hub.captureSourceTarget(item);
    expect(await reads.refresher.refreshUnmoved(captured)).toMatchObject({
      kind: "unread",
    });
  };
  await failedRead();
  expect((await feed.poll(null)).events).toEqual([]);
  expect(await claim(offers, served)).toMatchObject({ code: "stale-evidence" });

  reads.answer("JigIssue", () => issueAnswer({ title: "Revised issue" }));
  await offers.dispatch();
  const again = await feed.poll(null);
  expect(await claim(offers, again, LEASE)).toMatchObject({ ok: true });
  await failedRead();
  expect(
    await reserve(offers, again, 1, "git.push", "jig/issue-12-1"),
  ).toMatchObject({ ok: true });
});

test("a closed issue at the front does not hold back later offers", async () => {
  await using offers = await openOffers();
  const { reads, feed, dispatch } = offers;
  await offers.join();
  await dispatch();
  const front = await feed.poll(null);
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer(
      variables.number === 12
        ? {
            state: "CLOSED",
            stateReason: "COMPLETED",
            closedAt: "2026-12-16T11:00:00Z",
          }
        : { number: variables.number },
    ),
  );
  expect(
    await reads.refresher.refresh({ partition: PARTITION, target: TARGET }),
  ).toMatchObject({ kind: "refreshed" });
  expect(await claim(offers, front)).toMatchObject({ code: "stale-evidence" });
  const first = await dispatch({ repo: REPO, number: "13" });
  const second = await dispatch({ repo: REPO, number: "14" });

  const next = await feed.poll(null, { maxEvents: 1 });
  expect(next.events).toMatchObject([{ payload: { offerId: first.offerId } }]);
  expect(await claim(offers, next)).toMatchObject({ ok: true });
  const last = await feed.poll(next.cursor, { maxEvents: 1 });
  expect(last.events).toMatchObject([{ payload: { offerId: second.offerId } }]);
  expect(await claim(offers, last, LEASE)).toMatchObject({ ok: true });
  expect((await feed.poll(last.cursor)).events).toEqual([]);
  expect((await feed.poll(null)).events).toEqual([]);
});

test("the feed cursor revisits offers whose reads were suspended", async () => {
  await using offers = await openOffers();
  const { hub, reads, feed, dispatch } = offers;
  await offers.join();
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number }),
  );
  const first = await dispatch();
  const second = await dispatch({ repo: REPO, number: "13" });
  const targets = ["12", "13"].map((item) => ({
    partition: PARTITION,
    target: JSON.stringify([String(REPO_ID), item]),
  }));
  reads.answer("JigIssue", () => refused("quota-wait"));
  for (const target of targets)
    expect(
      await reads.refresher.refreshUnmoved(hub.hub.captureSourceTarget(target)),
    ).toMatchObject({ kind: "unread" });
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number }),
  );
  const later = await dispatch({ repo: REPO, number: "14" });
  const passed = await feed.poll(null, { maxEvents: 1 });
  expect(passed.events).toMatchObject([
    { payload: { offerId: later.offerId } },
  ]);
  expect((await feed.poll(passed.cursor)).events).toEqual([]);

  await hub.restart(Number(new URL(hub.pin.hubUrl).port));
  for (const target of targets)
    expect(await reads.refresher.refresh(target)).toMatchObject({
      kind: "refreshed",
    });
  const resumed = await feed.poll(passed.cursor, { maxEvents: 1 });
  expect(resumed.events).toMatchObject([
    { payload: { offerId: first.offerId } },
  ]);
  const last = await feed.poll(resumed.cursor);
  expect(last.events).toMatchObject([{ payload: { offerId: second.offerId } }]);
  expect(await claim(offers, resumed)).toMatchObject({ ok: true });
  expect(await claim(offers, last, LEASE)).toMatchObject({ ok: true });
  expect((await feed.poll(last.cursor)).events).toEqual([]);
});

test("a later offer of the same issue has its own position", async () => {
  await using offers = await openOffers();
  const { feed, scratch, dispatch } = offers;
  await offers.join();
  await dispatch();
  const first = await feed.poll(null);
  scratch.advance(OFFER_MS);
  const again = await dispatch();
  const second = await feed.poll(first.cursor);
  expect(second.events).toMatchObject([
    { payload: { offerId: again.offerId, evaluationGeneration: 2 } },
  ]);
  expect(await claim(offers, second)).toMatchObject({ ok: true });
});

const DIGEST = `sha256:${"c".repeat(64)}`;

/** Ask to push an attempt's work to a branch, or to open its pull request. */
function reserve(
  { hub, host, scratch }: Offers,
  served: Served,
  attempt: number,
  effectKind: "git.push" | "forge.write",
  branch: string,
  repo = REPO,
) {
  const [event] = served.events;
  const enrollment = host.state.read();
  if (event?.kind !== "work.offered" || !enrollment)
    throw new Error("nothing was offered");
  const nowMs = scratch.clock.now();
  const target =
    effectKind === "git.push"
      ? {
          repo,
          branch,
          expectedHeadSha: null,
          expectedNewHeadSha: "b".repeat(40),
          patchDigest: DIGEST,
          bindingAuthorityGeneration: 1,
        }
      : {
          action: "pr-open" as const,
          repo,
          baseBranch: "main",
          headBranch: branch,
          titleDigest: DIGEST,
          bodyDigest: DIGEST,
          bindingAuthorityGeneration: 1,
        };
  const effect = { effectKind, workId: WORK_ID, attempt, target };
  return hub.hub.reserveEffect({
    ...effect,
    id: `${effectKind}-${attempt}-${repo}-${branch}`,
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
    authorityGeneration: 1,
    leaseId: LEASE,
    expectedEvidenceRevision: event.payload.evidenceRevision,
    reservationId: randomBytes(16).toString("hex"),
    effectDigest: canonicalDigest(effect),
    evidenceDeadlineAtMs: nowMs + 50_000,
    nowMs,
  });
}

async function report(
  offers: Offers,
  served: Served,
  outcome?: "completed" | "failed",
) {
  const { hub, host, scratch } = offers;
  const event = served.events[0];
  const enrollment = host.state.read();
  if (event?.kind !== "work.offered" || !enrollment)
    throw new Error("nothing was offered");
  const nowMs = scratch.clock.now();
  return hub.hub.recordWorkResult({
    hostId: enrollment.hostId,
    id: outcome ?? "proposal",
    authorityGeneration: 1,
    nowMs,
    result: {
      workId: WORK_ID,
      attempt: 1,
      leaseId: LEASE,
      idempotencyKey: outcome ?? "proposal",
      ...(outcome
        ? { resultKind: "terminal", outcome }
        : { resultKind: "proposal", outcome: "proposed", patchDigest: PATCH }),
      evidenceRevision: event.payload.evidenceRevision,
      completedAtMs: nowMs,
    },
  });
}

const PICKUP_LABEL = "pickup";

async function evaluate(offers: Offers) {
  const { hub, scratch, source, inTurn } = offers;
  return createPickups({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" },
    source,
    inTurn,
    label: PICKUP_LABEL,
    random: randomBytes,
  }).evaluate(AbortSignal.timeout(5_000));
}

/** The regular listing pass sees the update without a webhook. */
async function listPickup(
  offers: Offers,
  labels: readonly string[],
  updatedAt: string,
) {
  const { reads, hub, scratch } = offers;
  reads.answer("JigOpenIssues", () =>
    openIssuesAnswer({ 12: updatedAt }, undefined, { 12: labels }),
  );
  reads.answer("JigIssue", () =>
    issueAnswer({ updatedAt, labels: list(labels.map((name) => ({ name }))) }),
  );
  const lister = createIssueLister({
    forgeId: FORGE,
    storage: hub.hub,
    reader: reads.github,
    refresher: reads.refresher,
    nowMs: scratch.clock.now,
    onDefect: (defect) => reads.defects.push(defect),
  });
  const result = await lister.list(String(REPO_ID), AbortSignal.timeout(5_000));
  expect(result.read).toBe(1);
  expect(reads.defects).toEqual([]);
}

test("a listing preserves an hour-old attempt until its pickup label is withdrawn", async () => {
  await using offers = await openOffers();
  const { feed, scratch, host, hub } = offers;
  await offers.join();
  await listPickup(offers, [PICKUP_LABEL], "2026-12-16T13:00:00Z");
  await evaluate(offers);
  const served = await feed.poll(null);
  expect(await claim(offers, served, LEASE, 120_000)).toMatchObject({
    ok: true,
  });
  const enrollment = host.state.current();
  for (let minute = 0; minute < 60; minute += 1) {
    scratch.advance(60_000);
    expect(
      await hub.hub.renewLeases({
        hostId: enrollment.hostId,
        boot: enrollment.incarnation,
        grantRevision: enrollment.grantRevision,
        authorityGeneration: 1,
        nowMs: scratch.clock.now(),
        leases: [{ leaseId: LEASE, workId: WORK_ID, attempt: 1 }],
      }),
    ).toMatchObject({ ok: true, value: [{ status: "renewed" }] });
  }
  await deliver(offers);
  await listPickup(offers, [PICKUP_LABEL], "2026-12-16T14:00:00Z");
  expect(
    await reserve(offers, served, 1, "git.push", "jig/issue-12-1"),
  ).toMatchObject({ ok: true });
  await listPickup(offers, [], "2026-12-16T14:05:00Z");
  expect(
    await reserve(offers, served, 1, "forge.write", "jig/issue-12-1"),
  ).toMatchObject({ code: "stale-evidence" });
  await evaluate(offers);
  expect((await feed.poll(null)).events).toEqual([]);
});

test("an issue refused for its base is offered once the base can be read", async () => {
  await using offers = await openOffers();
  const { reads, hub, dispatch } = offers;
  await offers.join();
  const kept = () =>
    hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order?.baseRefusal;
  reads.answer("JigBase", () => baseAnswer(null));
  await expect(dispatch()).rejects.toMatchObject({ code: "source-unread" });
  expect(kept()).toContain("managed base branch");

  // The evaluator says the same of a labelled issue, and then no more.
  await listPickup(offers, [PICKUP_LABEL], "2026-12-16T13:00:00Z");
  await evaluate(offers);
  await listPickup(offers, [], "2026-12-16T14:00:00Z");
  await evaluate(offers);
  expect(kept()).toContain("managed base branch");

  reads.answer("JigBase", () => baseAnswer());
  expect(await dispatch()).toMatchObject({ baseBranch: "main" });
  expect(kept()).toBeUndefined();
});

test("completed work and exhausted work are not offered again", async () => {
  for (const [outcome, code] of [
    ["completed", "work-completed"],
    ["failed", "attempts-exhausted"],
  ] as const) {
    await using offers = await openOffers();
    await offers.join();
    await offers.dispatch();
    const served = await offers.feed.poll(null);
    expect(await claim(offers, served, LEASE)).toMatchObject({ ok: true });
    expect(await report(offers, served, outcome)).toMatchObject({ ok: true });
    await listPickup(offers, [PICKUP_LABEL], "2026-12-16T13:00:00Z");
    await evaluate(offers);
    await expect(offers.dispatch()).rejects.toEqual(refusal(code));
    expect((await offers.feed.poll(null)).events).toEqual([]);
  }
});

test("only the claimed branch and repository may publish, and a published attempt is not offered again", async () => {
  await using offers = await openOffers();
  const { scratch, feed, dispatch } = offers;
  await offers.join();
  await dispatch();
  const served = await feed.poll(null);
  expect(await claim(offers, served, LEASE)).toMatchObject({ ok: true });
  expect(await report(offers, served)).toMatchObject({ ok: true });
  const event = served.events[0];
  if (event?.kind !== "work.offered") throw new Error("nothing was offered");
  const { grantRevision, evidenceRevision } = event.payload;
  const lease = {
    workId: WORK_ID,
    attempt: 1,
    leaseId: LEASE,
    grantRevision,
    evidenceRevision,
  };
  using ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const own = "jig/issue-12-1";
  for (const kind of ["git.push", "forge.write"] as const) {
    for (const branch of ["main", "jig/issue-12-2"])
      expect(await reserve(offers, served, 1, kind, branch)).toMatchObject({
        code: "effect-forbidden",
      });
    expect(
      await reserve(offers, served, 1, kind, own, "example-owner/other"),
    ).toMatchObject({
      code: "effect-forbidden",
    });
  }
  expect(
    await ledger.perform(
      lease,
      { ...push, target: { ...push.target, repo: REPO, branch: own } },
      async () => ({ applied: pushed }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  expect(
    await ledger.perform(
      lease,
      {
        ...pullRequest,
        target: { ...pullRequest.target, repo: REPO, headBranch: own },
      },
      async () => ({
        applied: {
          ...opened,
          pullRequest: { ...opened.pullRequest, repo: REPO, headBranch: own },
        },
      }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  expect(await report(offers, served, "failed")).toMatchObject({ ok: true });
  await listPickup(offers, [PICKUP_LABEL], "2026-12-16T13:00:00Z");
  await evaluate(offers);
  await expect(dispatch()).rejects.toEqual(refusal("already-published"));
  expect((await feed.poll(null)).events).toEqual([]);
});

test("repeated reads preserve an unchanged offer and an hour-old attempt can still publish", async () => {
  await using offers = await openOffers();
  const { hub, reads, feed, scratch } = offers;
  const source = { partition: PARTITION, target: TARGET };
  const refresh = async (issue: Record<string, unknown> = {}) => {
    reads.answer("JigIssue", () => issueAnswer(issue));
    expect(
      await reads.refresher.refresh(source, AbortSignal.timeout(5_000)),
    ).toMatchObject({ kind: "refreshed" });
  };
  await offers.join();
  await offers.dispatch();
  const original = await feed.poll(null);
  const event = original.events[0];
  if (event?.kind !== "work.offered") throw new Error("nothing was offered");
  await refresh();
  expect((await feed.poll(null)).events).toEqual(original.events);
  expect(await claim(offers, original, LEASE, 7_200_000)).toMatchObject({
    ok: true,
  });
  scratch.advance(3_600_000);
  for (const updatedAt of ["2026-12-16T13:00:00Z", "2026-12-16T13:05:00Z"]) {
    await deliver(offers);
    await refresh({ updatedAt });
  }
  expect(
    hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order?.evidenceRevision,
  ).toEqual(event.payload.evidenceRevision);
  expect(
    await reserve(offers, original, 1, "git.push", "jig/issue-12-1"),
  ).toMatchObject({ ok: true });
  await deliver(offers);
  await refresh({ state: "CLOSED", updatedAt: "2026-12-16T13:10:00Z" });
  expect(
    await reserve(offers, original, 1, "forge.write", "jig/issue-12-1"),
  ).toMatchObject({ code: "stale-evidence" });
});

test("the command names each reason not to offer, and records nothing then", async () => {
  await using offers = await openOffers();
  const { hub, reads, dispatch, feed } = offers;
  await expect(dispatch()).rejects.toEqual(refusal("no-host"));
  await offers.join();
  for (const [code, issue, change] of [
    ["not-bound", { repo: "example-owner/other", number: "12" }, {}],
    [
      "not-bound",
      ISSUE,
      { scope: { check: async () => ({ kind: "outside" }) } },
    ],
    [
      "binding-unverified",
      ISSUE,
      {
        scope: { check: async () => ({ kind: "unavailable", cause: "down" }) },
      },
    ],
  ] as const)
    await expect(
      dispatch(issue, change as Partial<IssueSource>),
    ).rejects.toEqual(refusal(code));
  const from = reads.requests.length;
  expect(from).toBe(0);

  for (const [code, operation, answer] of [
    ["source-unread", "JigBase", () => baseAnswer(null)],
    ["source-unread", "JigBase", () => refused("quota-wait")],
    ["not-found", "JigIssue", () => absentIssue],
    ["closed", "JigIssue", () => issueAnswer({ state: "CLOSED" })],
    [
      "held",
      "JigIssue",
      () =>
        issueAnswer({
          updatedAt: "2026-12-16T10:01:00Z",
          labels: list([{ name: "jig:hold" }]),
        }),
    ],
    [
      "source-unread",
      "JigIssue",
      () =>
        issueAnswer({
          updatedAt: "2026-12-16T10:02:00Z",
          labels: list([{ name: "ready" }], "more"),
        }),
    ],
  ] as const) {
    reads.answer(operation, answer);
    const number = code === "not-found" ? "13" : "12";
    await expect(dispatch({ repo: REPO, number })).rejects.toEqual(
      refusal(code),
    );
    reads.answer("JigBase", () => baseAnswer());
  }
  expect((await feed.poll(null)).events).toEqual([]);
  const { enrollments } = hub.hub;
  const [only] = enrollments();
  if (!only) throw new Error("the host is enrolled");
  for (const [code, hosts] of [
    ["no-host", [{ ...only, role: "integration" }]],
    ["no-host", [{ ...only, status: "revoked" }]],
    ["no-host", [{ ...only, grantExpiresAtMs: 1 }]],
    ["outside-scope", [{ ...only, scope: request.scope }]],
  ] as const)
    await expect(
      dispatch(ISSUE, {}, { ...hub.hub, enrollments: () => hosts as never }),
    ).rejects.toEqual(refusal(code));
});

test("an offered, claimed or stopped issue is refused before it is read again", async () => {
  await using offers = await openOffers();
  const { reads, feed, dispatch } = offers;
  await offers.join();
  const racing = await Promise.allSettled([dispatch(), dispatch()]);
  expect(racing.map(({ status }) => status).toSorted()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  const served = await feed.poll(null);
  expect(served.events).toHaveLength(1);
  const read = reads.requests.length;
  await expect(dispatch()).rejects.toEqual(refusal("already-offered"));
  expect(await claim(offers, served)).toMatchObject({ ok: true });
  await expect(dispatch()).rejects.toEqual(refusal("already-claimed"));
  await stop(offers, WORK_ID, "stop");
  await expect(dispatch()).rejects.toEqual(refusal("work-held"));
  expect(reads.requests).toHaveLength(read);
});

test("a delivery during the read leads to another read", async () => {
  await using offers = await openOffers();
  const { hub, reads, dispatch, feed } = offers;
  await offers.join();
  const overtaken = (times: number) => {
    let left = times;
    return {
      ...hub.hub,
      offerWork: async (...[terms]: Parameters<typeof hub.hub.offerWork>) => {
        if (left > 0) await deliver(offers);
        left -= 1;
        return await hub.hub.offerWork(terms);
      },
    };
  };
  await expect(dispatch(ISSUE, {}, overtaken(3))).rejects.toEqual(
    refusal("stale-evidence"),
  );
  reads.answer("JigIssue", async () => {
    await deliver(offers);
    return issueAnswer();
  });
  await expect(dispatch()).rejects.toEqual(refusal("stale-evidence"));
  reads.answer("JigIssue", () => issueAnswer());
  await dispatch(ISSUE, {}, overtaken(2));
  expect((await feed.poll(null)).events).toHaveLength(1);
  expect(reads.defects).toEqual([]);
});

test("a second command for the issue does not end the first one's offer", async () => {
  await using offers = await openOffers();
  const { reads, dispatch, feed } = offers;
  await offers.join();
  // Only the first base answer is late, so the second command could overtake.
  const late = Promise.withResolvers<void>();
  let asked = 0;
  reads.answer("JigBase", async () => {
    asked += 1;
    if (asked === 1) await late.promise;
    return baseAnswer();
  });
  const both = [dispatch(), dispatch()];
  await Bun.sleep(50);
  late.resolve();
  const [first, second] = await Promise.allSettled(both);
  expect(second).toMatchObject({ reason: { code: "already-offered" } });
  expect((await feed.poll(null)).events).toMatchObject([
    {
      payload: {
        offerId: first?.status === "fulfilled" && first.value.offerId,
      },
    },
  ]);
});

test("a claim made while the base is read is left alone", async () => {
  await using offers = await openOffers();
  const { reads, dispatch, feed } = offers;
  await offers.join();
  reads.answer("JigBase", async () => {
    reads.answer("JigBase", () => baseAnswer());
    await createOffer();
    return baseAnswer();
  });
  /** What another way of offering does between the check and the read. */
  async function createOffer() {
    await dispatch(ISSUE, {});
    expect(await claim(offers, await feed.poll(null))).toMatchObject({
      ok: true,
    });
  }
  const before = () =>
    reads.requests.filter(({ operation }) => operation === "JigIssue").length;
  await expect(dispatch()).rejects.toEqual(refusal("already-claimed"));
  expect(before()).toBe(1);
});

test("an offer does not leave under a grant that ended before its reply was signed", async () => {
  await using offers = await openOffers();
  const { hub, feed, dispatch } = offers;
  const { hostId } = await offers.join();
  await dispatch();
  const open = hub.hub.openOffers;
  let changed: Promise<unknown> | undefined;
  using _spy = spyOn(hub.hub, "openOffers").mockImplementation((position) => {
    const found = open(position);
    changed ??= hub.admin.changeGrant({
      hostId,
      scope: { repositories: [], queues: ["default"] },
      ownerEligible: false,
      actor: "operator",
    });
    return found;
  });
  expect(await feed.ask(null)).toMatchObject({
    status: 403,
    payload: { code: "grant-stale" },
  });
  await changed;
  expect((await feed.poll(null)).events).toEqual([]);
});

test("the claim checks the stored offer repository against the live grant", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch();
  const served = await offers.feed.poll(null);
  using db = new Database(offers.hub.config.databasePath);
  db.run(
    `UPDATE stream_delta SET delta=json_set(delta,'$.repo','sample/other')
      WHERE p='work' AND json_extract(delta,'$.offerId')=?`,
    [offerId],
  );
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
  db.run(
    `UPDATE stream_delta SET delta=json_set(delta,'$.repo',?)
      WHERE p='work' AND json_extract(delta,'$.offerId')=?`,
    [REPO, offerId],
  );
  expect(
    db.run(
      `UPDATE offer SET payload=json_set(payload,'$.targets[0].id',?)
        WHERE p='work' AND offer_id=? AND json_extract(payload,'$.targets[0].kind')='branch'`,
      [JSON.stringify([FORGE, "9999", "refs/heads/topic"]), offerId],
    ).changes,
  ).toBe(1);
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
  expect(db.query("SELECT COUNT(*) FROM attempt").values()).toEqual([[0]]);
});

test("a feed checkpoint is bound to the host and the position in its cursor", async () => {
  await using offers = await openOffers();
  const { feed, host, hub, scratch } = offers;
  await offers.join();
  const { cursor: start } = await feed.poll(null);
  await offers.dispatch();
  const { cursor, events } = await feed.poll(null);
  const event = events.find(({ kind }) => kind === "work.offered");
  if (event?.kind !== "work.offered" || !cursor || !start)
    throw new Error("expected an offered work cursor");
  const { streamSeq } = event.payload;
  const ack = (cursor: string, streamSeq: number, from = host) =>
    signedBy(from.state.current(), hub.pin, scratch.clock, "/v1/ack", {
      kind: "host.ack",
      v: 1,
      id: crypto.randomUUID(),
      payload: { cursor, streamSeq },
    })();

  const other = openHost(scratch, hub, "other");
  await other.join({ ...request, scope: SCOPE });
  for (const result of [
    await ack(cursor, streamSeq + 1),
    await ack(cursor, streamSeq, other),
  ])
    expect(result.payload).toMatchObject({ code: "invalid-cursor" });
  expect(
    await feed.ask(cursor, { ackedStreamSeq: streamSeq + 1 }),
  ).toMatchObject({
    payload: { code: "invalid-cursor" },
  });
  expect(await feed.ask(cursor, { ackedStreamSeq: streamSeq })).toMatchObject({
    status: 200,
  });
  const forged = `${start.startsWith("A") ? "B" : "A"}${start.slice(1)}`;
  for (const at of [null, cursor, forged])
    expect(await feed.ask(at, { ackedStreamSeq: 0 })).toMatchObject({
      payload: { code: "invalid-cursor" },
    });
  expect((await feed.ask(start, { ackedStreamSeq: 0 })).status).toBe(200);
  expect(await ack(cursor, streamSeq)).toMatchObject({
    status: 200,
    payload: { ackedStreamSeq: streamSeq },
  });
  await host.restart();
  expect(await ack(cursor, streamSeq)).toMatchObject({
    payload: { code: "invalid-cursor" },
  });
});

test("a held poll answers when an offer comes, when the Hub stops, and when the host is revoked", async () => {
  await using offers = await openOffers();
  const { hub, feed, dispatch } = offers;
  const { hostId } = await offers.join();
  const { cursor } = await feed.poll(null);
  const held = () => feed.ask(cursor, { waitMs: 30_000 });

  const offered = held();
  await dispatch();
  expect((await offered).payload).toMatchObject({ events: [{}] });

  const began = performance.now();
  const { cursor: after } = await feed.poll(cursor);
  const waited = await feed.poll(after, { waitMs: 700 });
  expect(waited.events).toEqual([]);
  expect(performance.now() - began).toBeGreaterThan(690);

  const stopped = feed.ask(after, { waitMs: 30_000 });
  await Bun.sleep(100);
  await hub.restart(Number(new URL(hub.pin.hubUrl).port));
  expect(await stopped).toMatchObject({ status: 200, payload: { events: [] } });

  const revoked = feed.ask(after, { waitMs: 30_000 });
  await Bun.sleep(100);
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  expect(await revoked).toMatchObject({
    status: 401,
    payload: { code: "credential-revoked" },
  });
  expect(performance.now() - began).toBeLessThan(20_000);
}, 40_000);

test("a cursor is worth something only to its own host and grant", async () => {
  await using offers = await openOffers();
  const { hub, host, feed, scratch, dispatch } = offers;
  const { hostId } = await offers.join();
  await dispatch();
  const { cursor, grantRevision } = await feed.poll(null);
  const invalid = { status: 400, payload: { code: "invalid-cursor" } };
  const bytes = Buffer.from(cursor ?? "", "base64url");
  const forged = Buffer.concat([
    createHmac("sha256", "guess").update(bytes.subarray(32)).digest(),
    bytes.subarray(32),
  ]).toString("base64url");
  for (const wrong of ["short", forged])
    expect(await feed.ask(wrong)).toMatchObject(invalid);

  // Another host sees none of it, with its own place or with this one's.
  const other = openHost(scratch, hub, "other");
  await other.join({ ...request, scope: SCOPE, label: "other" });
  const theirs = feedOf(other, hub, scratch);
  expect((await theirs.poll(null)).events).toEqual([]);
  expect(await theirs.ask(cursor)).toMatchObject(invalid);
  // Not even when its process took the same incarnation.
  const mine = {
    after: 0,
    limit: 9,
    takesOver: true,
    deferred: [],
    boot: host.state.read()?.incarnation ?? "",
  };
  const open = (id: string) =>
    hub.hub.openOffers({ ...mine, grantRevision, hostId: id }).ready;
  expect(open(hostId)).toHaveLength(1);
  expect(open(other.state.read()?.hostId ?? "")).toEqual([]);

  // A changed grant starts the feed again, from what it still allows.
  await hub.admin.changeGrant({
    hostId,
    scope: { repositories: [REPO, "example-owner/other"], queues: ["default"] },
    ownerEligible: false,
    actor: "operator",
  });
  const changed = await feed.poll(cursor, { waitMs: 30_000 });
  expect(changed).toMatchObject({
    reset: true,
    resetReason: "grant-narrowed",
    grantRevision: grantRevision + 1,
    events: [],
  });
  expect((await feed.poll(changed.cursor)).reset).toBeUndefined();
  await dispatch(
    ISSUE,
    {},
    {
      ...hub.hub,
      enrollments: () =>
        hub.hub.enrollments().filter((found) => found.hostId === hostId),
    },
  );
  expect((await feed.poll(changed.cursor)).events).toHaveLength(1);

  // A restored Hub starts the feed again, without the offers of its backup.
  await hub.restart(Number(new URL(hub.pin.hubUrl).port), "restore");
  await host.status();
  expect(await feed.poll(changed.cursor)).toMatchObject({
    reset: true,
    resetReason: "restore-resync",
    events: [],
  });
});

test("an unclaimed offer cannot start after the repository restricts its providers", async () => {
  await using offers = await openOffers({ checkProviderPolicy: true });
  const { hub, host, feed, scratch, reads } = offers;
  await offers.join();
  await offers.dispatch(ISSUE);
  const [event] = (await feed.poll(null)).events;
  if (event?.kind !== "work.offered") throw new Error("no offer");
  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "dispatch: {allowed_providers: [openai]}",
    }),
  );
  const {
    offerId,
    workId,
    evidenceRevision,
    evaluationGeneration,
    grantRevision,
  } = event.payload;
  const send = signedBy(
    host.state.current(),
    hub.pin,
    scratch.clock,
    "/v1/work/claim",
    {
      kind: "work.claim",
      v: 1,
      id: "provider-change",
      payload: {
        offerId,
        workId,
        expectedEvidenceRevision: evidenceRevision,
        evaluationGeneration,
        grantRevision,
        idempotencyKey: "claim-provider-change",
      },
    },
  );
  expect(await send()).toMatchObject({
    kind: "error",
    payload: { code: "offer-expired" },
  });
  expect((await feed.poll(null)).events).toEqual([]);
  expect(hub.hub.declinedDispatches()).toHaveLength(1);
});

test("a claimed attempt cannot launch if its provider policy changes before admission", async () => {
  await using offers = await openOffers({ checkProviderPolicy: true });
  const { feed, scratch, reads } = offers;
  await offers.join();
  await offers.dispatch(ISSUE);
  const served = await feed.poll(null);
  const [event] = served.events;
  if (event?.kind !== "work.offered") throw new Error("no offer");
  expect(await claim(offers, served, LEASE)).toMatchObject({ ok: true });

  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "dispatch: {allowed_providers: []}",
    }),
  );
  using ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  let starts = 0;
  const { workId, grantRevision, evidenceRevision } = event.payload;
  const result = await ledger.perform(
    { workId, attempt: 1, leaseId: LEASE, grantRevision, evidenceRevision },
    launch,
    async () => {
      starts += 1;
      return { applied: launched };
    },
  );
  expect(result.state).toBe("not-started");
  expect(starts).toBe(0);
});
