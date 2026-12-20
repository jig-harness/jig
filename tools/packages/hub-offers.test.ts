// Scope: one issue on its way to a host (OP-HOST-01): the administrator's
// dispatch decision over the real governed read, storage and refusals, and the
// feed that serves the offer to its host through the Hub's own listener.
import { expect, spyOn, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  createDispatch,
  type IssueSource,
} from "../../packages/hub/src/program/dispatch.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  type HostBatchReply,
  isHostBatchReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  type Scratch,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { BASE, FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  absentIssue,
  baseAnswer,
  issueAnswer,
  list,
  openReads,
  refused,
  REPOSITORY,
} from "./hub-read-fixture.ts";
import { CLOCK_MS, INSTANCE_ID } from "./hub-server-data.ts";

import {
  postgresAddress,
  recoveryDatabase,
} from "./recovery-log/postgres-fixture.ts";

const REPO = "example-owner/sample";
const ISSUE = { repo: REPO, number: "12" };
const WORK_ID = `issue:${FORGE}:${REPO_ID}:12`;
const PARTITION = trackerPartition(FORGE);
const TARGET = JSON.stringify([String(REPO_ID), "12"]);
const SCOPE = { repositories: [REPO], queues: ["default"] };
const OFFER_MS = 600_000;
const LEASE = "1".repeat(32);

type Served = HostBatchReply["payload"];

/** A host's requests for its feed, from its own enrollment file. */
function feedOf(
  host: ReturnType<typeof openHost>,
  hub: TestHub,
  scratch: Scratch,
) {
  async function ask(cursor: string | null, more: object = {}) {
    const enrollment = host.state.read();
    if (!enrollment) throw new Error("the host is not enrolled");
    const message = {
      kind: "host.feed",
      v: 1,
      id: "poll",
      payload: { cursor, waitMs: 0, ...more },
    };
    return await signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      "/v1/feed",
      message,
      { "x-jig-recovery-epoch": String(enrollment.recoveryEpoch) },
    )();
  }
  return {
    ask,
    async poll(cursor: string | null, more?: object): Promise<Served> {
      const reply = await ask(cursor, more);
      const { status, ...message } = reply;
      expect({ status, reply }).toMatchObject({ status: 200 });
      expect(isHostBatchReply(message)).toBe(true);
      return reply.payload as Served;
    },
  };
}

async function openOffers({ partition = true } = {}) {
  const scratch = enrollmentScratch();
  const database = postgresAddress
    ? await recoveryDatabase(INSTANCE_ID, ["directory", "work"])
    : undefined;
  const recovery = database && {
    log: database.use(openPostgresRecoveryLog(database.login("writer"))),
    coordinator: database.use(
      openPostgresRecoveryCoordinator(database.login("operator")),
    ),
  };
  const hub = await openHub(scratch, INSTANCE_ID, recovery ? { recovery } : {});
  if (partition) expect((await hub.hub.addPartition(PARTITION)).ok).toBe(true);
  const host = openHost(scratch, hub);
  const asked = { ...request, scope: SCOPE };
  const reads = await openReads({
    storage: hub.hub,
    nowMs: scratch.clock.now,
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigIssue", () => issueAnswer());
  const command = (
    change: Partial<IssueSource> = {},
    storage: RecoveredHubStorage = hub.hub,
  ) =>
    createDispatch({
      storage,
      clock: { wallMs: scratch.clock.now },
      random: randomBytes,
      source: {
        forgeId: FORGE,
        repositories: [REPOSITORY],
        scope: reads.scope,
        refresher: reads.refresher,
        reader: reads.github,
        ...change,
      },
    });
  // The Hub has one command, which its callers share.
  const shared = command();
  const dispatch = (
    issue: { repo: string; number: string } = ISSUE,
    ...own: Parameters<typeof command>
  ) => (own.length === 0 ? shared : command(...own))(issue);
  return {
    scratch,
    hub,
    host,
    reads,
    dispatch,
    join: () => host.join(asked),
    feed: feedOf(host, hub, scratch),
    async [Symbol.asyncDispose]() {
      reads[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
      await database?.[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

type Offers = Awaited<ReturnType<typeof openOffers>>;

const refusal = (code: string) => expect.objectContaining({ code });

/** A webhook delivery for the issue, as the intake records it. */
let deliveries = 0;
async function deliver({ hub }: Offers) {
  deliveries += 1;
  const delivery = await hub.hub.recordWebhookDelivery({
    partition: PARTITION,
    target: TARGET,
    authenticatedIdentity: `delivery-${deliveries}`,
    bodyDigest: `sha256:${"d".repeat(64)}`,
    receivedAtMs: CLOCK_MS,
  });
  expect(delivery.ok).toBe(true);
}

const stop = ({ hub }: Offers, target: string, action: "hold" | "stop") =>
  hub.hub.recordWorkControl({
    requestId: `${action}-1`,
    revision: 1,
    target,
    action,
    actor: "operator",
  });

/** Claim the served offer as its host would. */
function claim(
  { hub, host, scratch }: Offers,
  served: Served,
  leaseId = "lease",
  leaseMs = 60_000,
) {
  const [event] = served.events;
  const enrollment = host.state.read();
  if (event?.kind !== "work.offered" || !enrollment)
    throw new Error("nothing was offered");
  const nowMs = scratch.clock.now();
  const { offerId, workId, evidenceRevision, evaluationGeneration } =
    event.payload;
  return hub.hub.claimWork({
    id: `claim-${leaseId}`,
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: event.payload.grantRevision,
    authorityGeneration: 1,
    offerId,
    workId,
    expectedEvidenceRevision: evidenceRevision,
    evaluationGeneration,
    leaseId,
    expiresAtMs: nowMs + leaseMs,
    nowMs,
  });
}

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
        target: { targetKind: "pickup", itemId: "12", baseSha: BASE },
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

test("the feed cursor cannot skip an offer while its read is suspended", async () => {
  await using offers = await openOffers();
  const { hub, reads, feed, dispatch } = offers;
  await offers.join();
  await dispatch();
  const target = { partition: PARTITION, target: TARGET };
  reads.answer("JigIssue", () => refused("quota-wait"));
  expect(
    await reads.refresher.refreshUnmoved(hub.hub.captureSourceTarget(target)),
  ).toMatchObject({ kind: "unread" });
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number }),
  );
  await dispatch({ repo: REPO, number: "13" });
  const held = await feed.poll(null);
  expect(held.events).toEqual([]);

  expect(await reads.refresher.refresh(target)).toMatchObject({
    kind: "refreshed",
  });
  expect((await feed.poll(held.cursor)).events).toMatchObject([
    { payload: { target: { itemId: "12" } } },
    { payload: { target: { itemId: "13" } } },
  ]);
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

test("a claimed offer lets its attempt publish to its own branch, and to no other", async () => {
  for (const kind of ["git.push", "forge.write"] as const) {
    await using offers = await openOffers();
    const { feed, dispatch } = offers;
    await offers.join();
    await dispatch();
    const served = await feed.poll(null);
    expect(await claim(offers, served, LEASE)).toMatchObject({ ok: true });
    const ask = (branch: string, repo?: string) =>
      reserve(offers, served, 1, kind, branch, repo);
    for (const other of ["main", "jig/issue-12-2"])
      expect(await ask(other)).toMatchObject({ code: "effect-forbidden" });
    const own = "jig/issue-12-1";
    expect(await ask(own, "example-owner/other")).toMatchObject({
      code: "effect-forbidden",
    });
    expect(await ask(own)).toMatchObject({ ok: true });
  }
});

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
    await expect(offers.dispatch()).rejects.toEqual(refusal(code));
    expect((await offers.feed.poll(null)).events).toEqual([]);
  }
});

test("an attempt that published its pull request is not offered again after a failed result", async () => {
  await using offers = await openOffers();
  const { scratch, feed, dispatch, reads } = offers;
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
      async () => ({ applied: opened }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  expect(await report(offers, served, "failed")).toMatchObject({ ok: true });
  expect(
    await reads.refresher.refresh(
      { partition: PARTITION, target: TARGET },
      AbortSignal.timeout(5_000),
    ),
  ).toMatchObject({ kind: "refreshed" });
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
    ["several-hosts", [only, only]],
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
    boot: host.state.read()?.incarnation ?? "",
  };
  const open = (id: string) =>
    hub.hub.openOffers({ ...mine, grantRevision, hostId: id });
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

  // A restored Hub serves from its first open offer again.
  await hub.restart(Number(new URL(hub.pin.hubUrl).port), "restore");
  await host.status();
  expect(await feed.poll(changed.cursor)).toMatchObject({
    reset: true,
    resetReason: "restore-resync",
  });
});
