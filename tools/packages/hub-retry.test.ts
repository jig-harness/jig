import { expect, spyOn, test } from "bun:test";
import { strict as assert } from "node:assert";
import { isWorkGrantedReply } from "../../packages/protocol/src/contract/entry.ts";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  retryAfter,
  retryProof,
  retryPublication,
  retryRefuses,
  retryUnconsumed,
  retryWithLabel,
} from "./hub-retry-cases.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { FORGE } from "./hub-intake-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/index.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  claim,
  deliver,
  LEASE,
  type Offers,
  openOffers,
  PARTITION,
  REPO,
  type Served,
  stop,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { askWhileCarryHangs } from "./hub-slow-carry.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { issueAnswer, list } from "./hub-read-fixture.ts";
import {
  asAlice,
  ask,
  browser,
  frame,
  refused,
  signIn,
  terms,
} from "./hub-viewer-requests.ts";
import { postgresAddress } from "./recovery-log/postgres-fixture.ts";

const postgres = test.skipIf(!postgresAddress);
const label = "pickup";
const PULL_TARGET = '["pull",7]';

async function openAttempt(
  offers: Offers,
  capabilities: readonly ("work.read" | "work.operate")[] = terms.capabilities,
) {
  await offers.join();
  await offers.hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities,
  });
  await offers.dispatch();
  const served = await offers.feed.poll(null);
  expect(await claim(offers, served, LEASE)).toMatchObject({
    ok: true,
    value: { attempt: 1 },
  });
  return served;
}

async function askForClaim({ hub, host, scratch }: Offers, served: Served) {
  const event = served.events[0];
  assert(event?.kind === "work.offered");
  const {
    offerId,
    workId,
    evidenceRevision,
    evaluationGeneration,
    grantRevision,
  } = event.payload;
  const enrollment = host.state.current();
  const id = `claim-${offerId}`;
  return signedBy(
    enrollment,
    hub.pin,
    scratch.clock,
    "/v1/work/claim",
    {
      kind: "work.claim",
      v: 1,
      id,
      payload: {
        offerId,
        workId,
        expectedEvidenceRevision: evidenceRevision,
        evaluationGeneration,
        grantRevision,
        idempotencyKey: id,
      },
    },
    { "x-jig-recovery-epoch": String(enrollment.recoveryEpoch) },
  )();
}

async function claimFromListener(offers: Offers, served: Served) {
  const { status, ...answer } = await askForClaim(offers, served);
  expect(status).toBe(200);
  assert(isWorkGrantedReply(answer));
  return answer.payload;
}

function reservationOf(
  { hub, host, scratch }: Offers,
  claim: Pick<
    Awaited<ReturnType<typeof claimFromListener>>,
    | "workId"
    | "attempt"
    | "leaseId"
    | "evidenceRevision"
    | "grantRevision"
    | "authorityGeneration"
  >,
) {
  const {
    workId,
    attempt,
    leaseId,
    evidenceRevision,
    grantRevision,
    authorityGeneration,
  } = claim;
  const { hostId, incarnation: boot } = host.state.current();
  const nowMs = scratch.clock.now();
  const effect = {
    workId,
    attempt,
    effectKind: push.effectKind,
    target: { ...push.target, repo: REPO, branch: `jig/issue-12-${attempt}` },
  };
  const held = {
    id: `reserve-${attempt}`,
    hostId,
    boot,
    grantRevision,
    authorityGeneration,
    leaseId,
    expectedEvidenceRevision: evidenceRevision,
    reservationId: "3".repeat(32),
    nowMs,
  };
  return {
    held: { ...held, workId, attempt },
    reserve: () =>
      hub.hub.reserveEffect({
        ...effect,
        ...held,
        evidenceDeadlineAtMs: nowMs + 50_000,
        effectDigest: canonicalDigest(effect),
      }),
  };
}

function end(
  offers: Offers,
  served: Served,
  outcome: "failed" | "refused" | "aborted" | "completed",
  attempt = 1,
  leaseId = LEASE,
) {
  const { hub, host, scratch } = offers;
  const event = served.events[0];
  if (event?.kind !== "work.offered") throw new Error("nothing was offered");
  const nowMs = scratch.clock.now();
  return hub.hub.recordWorkResult({
    hostId: host.state.current().hostId,
    id: `result-${attempt}`,
    authorityGeneration: 1,
    nowMs,
    result: {
      workId: WORK_ID,
      attempt,
      leaseId,
      idempotencyKey: `result-${attempt}`,
      resultKind: "terminal",
      outcome,
      evidenceRevision: event.payload.evidenceRevision,
      completedAtMs: nowMs,
    },
  });
}

function retry(
  offers: Offers,
  headers: Record<string, string>,
  key = "retry",
  listener: "feed" | "auth" = "feed",
  revision?: number,
  expectedInboxId?: string,
) {
  const { hub } = offers;
  const work = hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  return ask(
    hub,
    listener,
    "/feed/requests/retry",
    headers,
    frame("work.retry", {
      workId: WORK_ID,
      expectedEvidenceRevision: revision ?? work?.order?.evidenceRevision,
      idempotencyKey: key,
      ...(expectedInboxId === undefined
        ? { attempt: work?.attempt?.number }
        : { expectedInboxId }),
    }),
  );
}

async function changeIssue(offers: Offers, fields: Record<string, unknown>) {
  await deliver(offers);
  const { reads } = offers;
  reads.answer("JigIssue", () =>
    issueAnswer({
      updatedAt: "2026-12-16T13:00:00Z",
      ...fields,
    }),
  );
  expect(
    await reads.refresher.refresh({ partition: PARTITION, target: TARGET }),
  ).toMatchObject({ kind: "refreshed" });
}

for (const outcome of ["failed", "refused", "aborted"] as const) {
  postgres(retryAfter[outcome], async () => {
    await using offers = await openOffers();
    const first = await openAttempt(offers);
    expect(await end(offers, first, outcome)).toMatchObject({ ok: true });
    const { hub, feed } = offers;
    const { write } = await signIn(hub);
    if (outcome === "refused") {
      const current = hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
      const release = await ask(
        hub,
        "auth",
        "/feed/requests/release",
        write,
        frame("work.release", {
          workId: WORK_ID,
          idempotencyKey: "release-refusal",
          expectedEvidenceRevision: current?.order?.evidenceRevision,
          holdId: current?.holds?.[0]?.holdId,
        }),
      );
      expect(release.status).toBe(200);
    }
    await expect(offers.dispatch()).rejects.toMatchObject({
      code: "attempts-exhausted",
    });
    const keys = ["retry", "second-press"];
    const results = await Promise.all(
      keys.map((key) => retry(offers, write, key, "auth")),
    );
    const accepted = results.find(({ status }) => status === 200);
    const duplicate = results.find(({ status }) => status !== 200);
    expect(accepted).toMatchObject({
      status: 200,
      payload: { state: "recorded", requestRevision: 1 },
    });
    assert(accepted);
    const key = keys[results.indexOf(accepted)];
    const replayed = await retry(offers, write, key, "auth");
    expect(replayed).toEqual(accepted);
    expect(duplicate).toEqual(refused(409, "budget-exhausted"));

    await offers.dispatch();
    await hub.restart(Number(new URL(hub.pin.hubUrl).port));
    const second = await feed.poll(null);
    const next = await claimFromListener(offers, second);
    expect(next.attempt).toBe(2);
    expect(await reservationOf(offers, next).reserve()).toMatchObject({
      ok: true,
    });
    expect(
      await end(offers, second, "failed", next.attempt, next.leaseId),
    ).toMatchObject({ ok: true });
    expect(hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order?.remaining).toBe(
      0,
    );
    expect((await feed.poll(null)).events).toEqual([]);
  });
}

postgres("an old Inbox card cannot retry a newer failed attempt", async () => {
  await using offers = await openOffers();
  const first = await openAttempt(offers);
  expect(await end(offers, first, "failed")).toMatchObject({ ok: true });
  const firstDevice = await browser(offers.hub);
  const secondDevice = (await signIn(offers.hub)).write;
  const evidence = offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order
    ?.evidenceRevision;
  const oldInboxId = `exhausted:${WORK_ID}:1`;
  const send = (key: string) =>
    retry(offers, firstDevice, key, "feed", evidence, oldInboxId);
  const accepted = await send("first-device");
  expect(accepted.status).toBe(200);
  expect(await send("first-device")).toEqual(accepted);
  expect(await send("other-press")).toEqual(refused(409, "budget-exhausted"));

  await offers.dispatch();
  const second = await offers.feed.poll(null);
  const next = await claimFromListener(offers, second);
  expect(next.attempt).toBe(2);
  expect(
    await end(offers, second, "failed", next.attempt, next.leaseId),
  ).toMatchObject({ ok: true });
  const newerEvidence = offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)])
    ?.order?.evidenceRevision;
  expect(
    await retry(
      offers,
      secondDevice,
      "old-card",
      "auth",
      newerEvidence,
      oldInboxId,
    ),
  ).toEqual(refused(409, "stale-revision"));
  expect(
    offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order?.remaining,
  ).toBe(0);
  expect(
    (
      await retry(
        offers,
        secondDevice,
        "fresh-card",
        "auth",
        newerEvidence,
        `exhausted:${WORK_ID}:2`,
      )
    ).status,
  ).toBe(200);
});

postgres(retryWithLabel, async () => {
  await using offers = await openOffers();
  const first = await openAttempt(offers);
  expect(await end(offers, first, "failed")).toMatchObject({ ok: true });
  const headers = await browser(offers.hub);
  const pickups = createPickups({
    storage: offers.hub.hub,
    clock: { wallMs: offers.scratch.clock.now, sleep: async () => "elapsed" },
    source: offers.source,
    inTurn: offers.inTurn,
    label,
    random: randomBytes,
  });
  const [accepted] = await Promise.all([
    retry(offers, headers),
    changeIssue(offers, { labels: list([{ name: label }]) }),
    pickups.evaluate(AbortSignal.timeout(5_000)),
  ]);
  expect(accepted.status).toBe(200);
  await pickups.evaluate(AbortSignal.timeout(5_000));
  const second = await offers.feed.poll(null);
  expect(second.events).toHaveLength(1);
  expect(await claim(offers, second, "2".repeat(32))).toMatchObject({
    ok: true,
    value: { attempt: 2 },
  });
  await pickups.evaluate(AbortSignal.timeout(5_000));
  expect((await offers.feed.poll(null)).events).toEqual([]);
});

postgres(retryUnconsumed, async () => {
  await using offers = await openOffers();
  const first = await openAttempt(offers);
  const { hub } = offers;
  const event = first.events[0];
  assert(event?.kind === "work.offered");
  const { held, reserve } = reservationOf(offers, {
    ...event.payload,
    attempt: 1,
    leaseId: LEASE,
    authorityGeneration: 1,
  });
  expect(await reserve()).toMatchObject({ ok: true });
  // A refusal before launch spends the try, so exercise the manual Retry path.
  // The host never consumed the reservation and does not name it on release.
  expect(
    await hub.hub.releaseLease({
      ...held,
      id: "release",
      idempotencyKey: "release",
      reason: "refused-before-launch",
    }),
  ).toMatchObject({ ok: true });
  expect((await retry(offers, await browser(hub))).status).toBe(200);
  await offers.dispatch();
  const second = await offers.feed.poll(null);
  expect((await claimFromListener(offers, second)).attempt).toBe(2);
  expect(
    await hub.hub.consumeEffect({
      ...held,
      id: "late-consume",
      invocationId: "4".repeat(32),
      journalTipSeq: 0,
      journalTipDigest: `sha256:${"0".repeat(64)}`,
      patchDigest: PATCH,
    }),
  ).toMatchObject({ ok: false, code: "lease-lost" });
});

for (const obstacle of ["running", "closed", "hold", "stop"] as const) {
  postgres(retryRefuses[obstacle], async () => {
    await using offers = await openOffers();
    const first = await openAttempt(offers);
    if (obstacle !== "running")
      expect(await end(offers, first, "failed")).toMatchObject({ ok: true });
    if (obstacle === "closed") await changeIssue(offers, { state: "CLOSED" });
    if (obstacle === "hold" || obstacle === "stop")
      expect(await stop(offers, WORK_ID, obstacle)).toMatchObject({ ok: true });
    const answer = await retry(offers, await browser(offers.hub));
    expect(answer).toMatchObject({
      status: 409,
      payload: {
        reason: expect.stringMatching(
          new RegExp(obstacle === "hold" ? "held" : obstacle, "i"),
        ),
      },
    });
  });
}

postgres(retryProof, async () => {
  await using offers = await openOffers();
  const first = await openAttempt(offers, ["work.read"]);
  expect(await end(offers, first, "failed")).toMatchObject({ ok: true });
  expect(await retry(offers, {})).toEqual(refused(401, "unauthorized"));
  expect(await retry(offers, asAlice)).toEqual(refused(403, "csrf-failed"));
  expect(await retry(offers, await browser(offers.hub))).toEqual(
    refused(403, "outside-scope"),
  );
  await offers.hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  const headers = await browser(offers.hub);
  expect(await retry(offers, headers, "retry", "feed", 999)).toEqual(
    refused(409, "stale-revision"),
  );
  expect((await retry(offers, headers)).status).toBe(200);
  expect(await retry(offers, headers, "retry", "feed", 999)).toEqual(
    refused(409, "key-reused"),
  );
});

async function publish(offers: Offers, served: Served, uncertain: boolean) {
  const { hub, scratch, host } = offers;
  const event = served.events[0];
  if (event?.kind !== "work.offered") throw new Error("nothing was offered");
  const { evidenceRevision, grantRevision } = event.payload;
  const nowMs = scratch.clock.now();
  expect(
    await hub.hub.recordWorkResult({
      hostId: host.state.current().hostId,
      id: "proposal",
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: WORK_ID,
        attempt: 1,
        leaseId: LEASE,
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: PATCH,
        idempotencyKey: "proposal",
        evidenceRevision,
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
  const lease = {
    workId: WORK_ID,
    attempt: 1,
    leaseId: LEASE,
    evidenceRevision,
    grantRevision,
  };
  using ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const branch = "jig/issue-12-1";
  expect(
    await ledger.perform(
      lease,
      { ...push, target: { ...push.target, repo: REPO, branch } },
      async () => ({ applied: pushed }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  const outcome = await ledger.perform(
    lease,
    {
      ...pullRequest,
      target: { ...pullRequest.target, repo: REPO, headBranch: branch },
    },
    async () => {
      if (uncertain) throw new Error("lost forge reply");
      return {
        applied: {
          ...opened,
          pullRequest: {
            ...opened.pullRequest,
            repo: REPO,
            headBranch: branch,
          },
        },
      };
    },
  );
  expect(outcome).toMatchObject({ state: uncertain ? "uncertain" : "applied" });
}

type PullState = "open" | "closed" | "merged";
const PULLS = repoPartition(FORGE, String(REPO_ID));

/** The Hub has read the pull request and shows it. The work partition is not
 * told yet. */
async function storePull({ hub, scratch }: Offers, state: PullState) {
  const partition = PULLS;
  expect((await hub.hub.addPartition(partition)).ok).toBe(true);
  const now = scratch.clock.now();
  expect(
    await hub.hub.recordTrustedRead({
      captured: hub.hub.captureSourceTarget({
        partition,
        target: '["pull",7]',
      }),
      sourceUpdatedAtMs: now,
      coverage: "complete",
      reads: [
        {
          kind: "forge",
          repositoryId: String(REPO_ID),
          observation: {
            sourceInstanceId: FORGE,
            repo: REPO,
            prNumber: 7,
            state,
            observedAtMs: now,
            headSha: "a".repeat(40),
            baseSha: "b".repeat(40),
            mergeableState: "clean",
            unresolvedThreadCount: 0,
          },
        },
      ],
    }),
  ).toMatchObject({ ok: true });
}

async function observePull(offers: Offers, state: PullState) {
  const { hub, scratch } = offers;
  await storePull(offers, state);
  expect(
    await drainSourceInvalidations(hub.hub, PULLS, {
      nowMs: scratch.clock.now,
    }),
  ).toMatchObject({ end: "drained" });
}

for (const state of [
  "uncertain",
  "open",
  "merged",
  "closed",
  "merged-after-offer",
] as const) {
  postgres(retryPublication[state], async () => {
    await using offers = await openOffers();
    const first = await openAttempt(offers);
    await publish(offers, first, state === "uncertain");
    expect(
      await end(offers, first, state === "uncertain" ? "failed" : "completed"),
    ).toMatchObject({ ok: true });
    const headers = await browser(offers.hub);
    if (state !== "uncertain") {
      expect(await retry(offers, headers)).toMatchObject({
        status: 409,
        payload: { reason: expect.stringMatching(/pull request/) },
      });
      await observePull(
        offers,
        state === "merged-after-offer" ? "closed" : state,
      );
    }
    const answer = await retry(offers, headers);
    if (state !== "closed" && state !== "merged-after-offer") {
      expect(answer).toMatchObject({
        status: 409,
        payload: {
          reason: expect.stringMatching(
            state === "uncertain" ? /unsettled/ : /pull request/,
          ),
        },
      });
      expect(
        offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order?.remaining,
      ).toBe(0);
      return;
    }
    expect(answer.status).toBe(200);
    const retryOffer = await offers.dispatch();
    const served = await offers.feed.poll(null);
    const partition = repoPartition(FORGE, String(REPO_ID));
    expect(
      await offers.hub.hub.recordWebhookDelivery({
        partition,
        target: '["pull",7]',
        authenticatedIdentity: "pull-reopened",
        bodyDigest: `sha256:${"f".repeat(64)}`,
        receivedAtMs: offers.scratch.clock.now(),
      }),
    ).toMatchObject({ ok: true });

    offers.reads.answer("JigIssue", ({ variables }) =>
      issueAnswer({ number: variables.number }),
    );
    const later = await offers.dispatch({ repo: REPO, number: "13" });
    const passed = await offers.feed.poll(null);
    expect(passed.events).toMatchObject([
      { payload: { offerId: later.offerId } },
    ]);
    expect(await askForClaim(offers, served)).toMatchObject({
      status: 409,
      payload: { code: "offer-expired" },
    });

    if (state === "merged-after-offer") {
      await observePull(offers, "merged");
      expect((await offers.feed.poll(passed.cursor)).events).toEqual([]);
      expect(await askForClaim(offers, served)).toMatchObject({
        status: 409,
      });
    } else {
      await observePull(offers, "closed");
      const resumed = await offers.feed.poll(passed.cursor);
      expect(
        resumed.events.map(
          ({ kind, payload }) => kind === "work.offered" && payload.offerId,
        ),
      ).toEqual([retryOffer.offerId]);
      expect((await claimFromListener(offers, resumed)).attempt).toBe(2);
    }
  });
}

/** An ended attempt whose pull request is open, and a person who may retry. */
async function openPublished() {
  const offers = await openOffers();
  const first = await openAttempt(offers);
  await publish(offers, first, false);
  expect(await end(offers, first, "completed")).toMatchObject({ ok: true });
  await observePull(offers, "open");
  return { offers, headers: await browser(offers.hub) };
}

const remaining = ({ hub }: Offers) =>
  hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.order?.remaining;

/** A webhook says the pull request changed; the Hub has not read it since. */
const pullChanged = ({ hub, scratch }: Offers, name: string) =>
  hub.hub.recordWebhookDelivery({
    partition: PULLS,
    target: PULL_TARGET,
    authenticatedIdentity: name,
    bodyDigest: `sha256:${"f".repeat(64)}`,
    receivedAtMs: scratch.clock.now(),
  });

for (const carried of ["nothing", "half"] as const)
  test(`two presses with ${carried} of a close carried over start one attempt`, async () => {
    const { offers, headers } = await openPublished();
    await using _ = offers;
    const { hub, feed } = offers;
    await storePull(offers, "closed");
    if (carried === "half") {
      const next = hub.hub.nextSourceInvalidation(PULLS);
      assert(next);
      expect(await hub.hub.applySourceInvalidation(next)).toMatchObject({
        ok: true,
      });
    }
    const presses = await Promise.all([
      retry(offers, headers, "first"),
      retry(offers, headers, "second"),
    ]);
    expect(presses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(remaining(offers)).toBe(1);
    await offers.dispatch();
    expect(
      (await claimFromListener(offers, await feed.poll(null))).attempt,
    ).toBe(2);
    expect(remaining(offers)).toBe(0);
  });

test("a retry that is refused just before the Hub finishes carrying the close over is accepted", async () => {
  const { offers, headers } = await openPublished();
  await using _ = offers;
  await storePull(offers, "closed");
  const { hub } = offers.hub;
  const decide = hub.decideViewerWork.bind(hub);
  using decisions = spyOn(hub, "decideViewerWork");
  decisions.mockImplementationOnce(async (...asked) => {
    const refusal = await decide(...asked);
    await drainSourceInvalidations(hub, PULLS, {
      nowMs: offers.scratch.clock.now,
    });
    return refusal;
  });
  expect((await retry(offers, headers)).status).toBe(200);
  expect(decisions).toHaveBeenCalledTimes(2);
  expect(remaining(offers)).toBe(1);
});

for (const state of ["open", "merged", "changed since"] as const)
  test(`a retry is refused as before while the newest news of its pull request is: ${state}`, async () => {
    const { offers, headers } = await openPublished();
    await using _ = offers;
    if (state === "changed since") {
      await storePull(offers, "closed");
      expect(await pullChanged(offers, "after-close")).toMatchObject({
        ok: true,
      });
    } else await storePull(offers, state);
    expect(await retry(offers, headers)).toMatchObject({
      status: 409,
      payload: {
        code: "budget-exhausted",
        reason:
          "A prior attempt's pull request is open, merged, or its state is unknown.",
      },
    });
    expect(remaining(offers)).toBe(0);
  });

test("a dispatch after a retry carries the close over too", async () => {
  const { offers, headers } = await openPublished();
  await using _ = offers;
  await observePull(offers, "closed");
  expect((await retry(offers, headers)).status).toBe(200);
  // It was opened again and closed once more before anyone dispatched.
  await observePull(offers, "open");
  await expect(offers.dispatch()).rejects.toMatchObject({
    code: "already-published",
  });
  await storePull(offers, "closed");
  expect(await offers.dispatch()).toMatchObject({ workId: WORK_ID });
});

test("a dispatch without a retry stays refused after the close", async () => {
  const { offers } = await openPublished();
  await using _ = offers;
  await storePull(offers, "closed");
  await expect(offers.dispatch()).rejects.toMatchObject({
    code: "work-completed",
  });
});

test("a wait for the close that takes too long asks the person to press again", async () => {
  const { offers, headers } = await openPublished();
  await using _ = offers;
  await storePull(offers, "closed");
  expect(
    await askWhileCarryHangs(offers.hub.hub, () =>
      retry(offers, headers, "early"),
    ),
  ).toMatchObject({
    status: 503,
    payload: {
      code: "hub-busy",
      reason: expect.stringContaining("try again in a moment"),
    },
  });
  expect(remaining(offers)).toBe(0);
  expect((await retry(offers, headers, "again")).status).toBe(200);
});
