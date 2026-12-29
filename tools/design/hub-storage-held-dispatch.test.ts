// Scope: a person's dispatch that another pull request holds back before a
// machine claims it, because GitHub did not say what that one closes. The Hub
// reads the issue again, and the same offer goes on once its list is known.
import { expect, test } from "bun:test";
import { reofferDispatches } from "../../packages/hub/src/program/dispatch.ts";
import { startPickups } from "../../packages/hub/src/program/pickups.ts";
import { openHost, request } from "../packages/hub-enrollment-fixture.ts";
import {
  claim,
  feedOf,
  OFFER_MS,
  REPO,
  SCOPE,
} from "../packages/hub-offers-fixture.ts";
import {
  LABEL,
  openPickups,
  type Pickups,
  signal,
  workId,
} from "../packages/hub-pickups-fixture.ts";
import { REPO_ID } from "../packages/hub-intake-fixture.ts";
import {
  absentIssue,
  issueAnswer,
  list,
  PULL,
  pullAnswer,
  REFRESHED,
  refused,
} from "../packages/hub-read-fixture.ts";

const MINUTE = 60_000;
const NONE = {
  labels: list([]),
  updatedAt: "2026-12-16T11:00:00Z",
  closedByPullRequestsReferences: list([]),
};
const NAMED = {
  ...NONE,
  closedByPullRequestsReferences: list([
    { number: 8, state: "OPEN", repository: { databaseId: REPO_ID } },
  ]),
};
const LIMIT_MS = 30_000;

let deliveries = 0;
/** News of a pull request that nobody has read yet. */
async function heard({ hub, scratch }: Pickups, number = 8) {
  deliveries += 1;
  expect(
    await hub.hub.recordWebhookDelivery({
      partition: PULL.partition,
      target: `["pull",${number}]`,
      authenticatedIdentity: `held-${deliveries}`,
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
}

/** The Hub's own loop, one look at a time on the clock of the test. */
function looks(on: Pickups) {
  const { scratch } = on;
  const defects: number[] = [];
  let sleeping = Promise.withResolvers<() => void>();
  const loop = startPickups({
    ...on.options(),
    source: { ...on.source, pickupLabel: LABEL },
    clock: {
      wallMs: scratch.clock.now,
      async sleep(_ms, signal) {
        const step = Promise.withResolvers<void>();
        signal?.addEventListener("abort", () => step.resolve(), { once: true });
        if (signal?.aborted) step.resolve();
        sleeping.resolve(step.resolve);
        await step.promise;
        return signal?.aborted ? "aborted" : "elapsed";
      },
    },
    onDefect: () => defects.push(scratch.clock.now()),
  });
  return {
    settled: () => sleeping.promise,
    async after(ms: number) {
      const wake = await sleeping.promise;
      sleeping = Promise.withResolvers();
      scratch.advance(ms);
      wake();
      await sleeping.promise;
    },
    async [Symbol.asyncDispose]() {
      await loop?.[Symbol.asyncDispose]();
      expect(defects).toEqual([]);
    },
  };
}

/** When each read of an issue began, counted from now. */
function issueReads(
  on: Pickups,
  answer = () => issueAnswer(NONE),
  isMissing = () => false,
) {
  const began = on.scratch.clock.now();
  const reads: number[] = [];
  on.reads.answer("JigIssue", ({ variables }) => {
    reads.push(on.scratch.clock.now() - began);
    if (isMissing()) return absentIssue;
    const reply = answer();
    return reply.kind === "success"
      ? issueAnswer({ ...NONE, number: variables.number })
      : reply;
  });
  return reads;
}

async function dispatched(readCapacity?: number) {
  const on = await openPickups(true, readCapacity);
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await on.change(12, NONE);
  const { offerId } = await on.dispatch();
  on.scratch.advance(1);
  return { on, offerId };
}

const offerIds = async (on: Pickups) =>
  (await on.feed.poll(null)).events.map(({ payload }) =>
    "offerId" in payload ? payload.offerId : "",
  );

test(
  "a claim that other news refused goes through after one more read of the issue",
  async () => {
    const { on, offerId } = await dispatched();
    await using _ = on;
    const served = await on.feed.poll(null);
    expect(served.events).toHaveLength(1);
    await heard(on);
    expect(await claim(on, served)).toMatchObject({ code: "stale-evidence" });
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.after(MINUTE - 1);
    expect(reads).toEqual([]);
    expect(await offerIds(on)).toEqual([]);
    await loop.after(1);
    expect(reads).toEqual([MINUTE]);
    expect(await offerIds(on)).toEqual([offerId]);
    const claims = [
      await claim(on, served, "first"),
      await claim(on, served, "second"),
    ];
    expect(claims.map(({ ok }) => ok)).toEqual([true, false]);
    await loop.after(OFFER_MS);
    expect(reads).toEqual([MINUTE]);
  },
  LIMIT_MS,
);

test(
  "an offer that no machine saw yet is served after one more read of the issue",
  async () => {
    const { on, offerId } = await dispatched();
    await using _ = on;
    await heard(on);
    expect(await offerIds(on)).toEqual([]);
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.settled();
    // The wait is stored, so a stop in between loses nothing.
    await loop.after(MINUTE / 2);
    await loop[Symbol.asyncDispose]();
    await on.hub.restart();
    await using again = looks(on);
    await again.settled();
    expect(reads).toEqual([]);
    await again.after(MINUTE / 2);
    expect(reads).toEqual([MINUTE]);
    expect(await offerIds(on)).toEqual([offerId]);
    expect(await claim(on, await on.feed.poll(null))).toMatchObject({
      ok: true,
    });
  },
  LIMIT_MS,
);

test(
  "an offer that waited while its one machine was off is still claimed after such news",
  async () => {
    const { on, offerId } = await dispatched();
    await using _ = on;
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.settled();
    await loop.after(5 * MINUTE);
    expect(await offerIds(on)).toEqual([offerId]);
    await heard(on);
    expect(await offerIds(on)).toEqual([]);
    await loop.after(MINUTE);
    expect(reads).toEqual([6 * MINUTE]);
    expect(await claim(on, await on.feed.poll(null))).toMatchObject({
      ok: true,
    });
  },
  LIMIT_MS,
);

test(
  "a 60 s offer on a Hub with several machines waits a minute before reading",
  async () => {
    const { on } = await dispatched();
    await using _ = on;
    const second = openHost(on.scratch, on.hub, "second");
    await second.join({ ...request, scope: SCOPE, totalSlots: 1 });
    const other = feedOf(second, on.hub, on.scratch);
    const first = await on.feed.poll(null);
    await other.poll(null);
    const [event] = first.events;
    const host = on.host.state.read();
    if (event?.kind !== "work.offered" || !host) throw new Error("no offer");
    expect(
      await on.hub.hub.declineOffer({
        id: "decline-1",
        idempotencyKey: "decline-1",
        hostId: host.hostId,
        boot: host.incarnation,
        offerId: event.payload.offerId,
        workId: workId(12),
        reason: "tool-mismatch",
        toolRetryInMs: 1_000,
        grantRevision: event.payload.grantRevision,
        authorityGeneration: 1,
        nowMs: on.scratch.clock.now(),
      }),
    ).toMatchObject({ ok: true });
    await reofferDispatches(on.options(), on.source, signal);
    expect((await other.poll(null)).events).toHaveLength(1);
    on.scratch.advance(1);
    await heard(on);
    const heardAt = on.scratch.clock.now();
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.settled();
    await loop.after(1_000);
    await loop.after(MINUTE - 2_000);
    expect(reads).toEqual([]);
    expect(on.hub.hub.heldDispatches()).toMatchObject([
      { workId: workId(12), dueAtMs: heardAt + MINUTE },
    ]);
  },
  LIMIT_MS,
);

test(
  "a read that succeeded ends its wait when another pull request becomes unread in the same second",
  async () => {
    const { on, offerId } = await dispatched();
    await using _ = on;
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.settled();
    await loop.after(10_000);
    await heard(on, 8);
    await loop.after(MINUTE);
    expect(reads).toEqual([70_000]);
    on.scratch.advance(500);
    await heard(on, 9);
    await loop.after(500);
    await loop.after(4_000);
    for (let step = 0; step < 12; step += 1) await loop.after(5_000);
    expect(reads).toEqual([70_000, 135_000]);
    on.scratch.advance(500);
    await heard(on, 10);
    await loop.after(500);
    await loop.after(4_000);
    for (let step = 0; step < 12; step += 1) await loop.after(5_000);
    expect(reads).toEqual([70_000, 135_000, 200_000]);
    expect(await offerIds(on)).toEqual([offerId]);
  },
  LIMIT_MS,
);

test(
  "an offer that went past an unread pull request is not read again",
  async () => {
    await using on = await openPickups();
    expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
    await heard(on, 7);
    for (const operation of ["JigPull", "JigPullReadiness"])
      on.reads.answer(operation, () => refused("access-missing"));
    await on.reads.refresher.refresh(PULL);
    on.scratch.advance(1);
    on.set(12, { ...NONE, closedByPullRequestsReferences: list([null]) });
    const { offerId } = await on.dispatch();
    expect(on.hub.hub.heldDispatches()).toEqual([]);
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.settled();
    await loop.after(2 * MINUTE);
    expect(reads).toEqual([]);
    expect(await offerIds(on)).toEqual([offerId]);
  },
  LIMIT_MS,
);

test(
  "an unread pull request does not schedule reads while a known open pull request closes the issue",
  async () => {
    const { on } = await dispatched();
    await using _ = on;
    await heard(on, 7);
    for (const operation of ["JigPull", "JigPullReadiness"])
      on.reads.answer(operation, () =>
        pullAnswer({
          number: 7,
          state: "OPEN",
          closingIssuesReferences: list([
            { number: 12, repository: { databaseId: REPO_ID } },
          ]),
        }),
      );
    expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    await heard(on, 8);
    expect(on.hub.hub.heldDispatches()).toEqual([]);
    const reads = issueReads(on);
    await using loop = looks(on);
    await loop.settled();
    await loop.after(2 * MINUTE);
    expect(reads).toEqual([]);
    expect(await offerIds(on)).toEqual([]);
  },
  LIMIT_MS,
);

test(
  "an offer stays held back while the issue's new list names the open pull request",
  async () => {
    const { on } = await dispatched();
    await using _ = on;
    const served = await on.feed.poll(null);
    await heard(on);
    on.set(12, NAMED);
    await using loop = looks(on);
    for (let look = 0; look < 11; look += 1) {
      await loop.after(MINUTE);
      expect(await offerIds(on)).toEqual([]);
      expect(await claim(on, served, `try-${look}`)).toMatchObject({
        ok: false,
      });
    }
  },
  LIMIT_MS,
);

test(
  "failed reads of the issue are tried again after a wait that doubles",
  async () => {
    const { on, offerId } = await dispatched();
    await using _ = on;
    await heard(on);
    let isCut = true;
    const reads = issueReads(on, () =>
      isCut ? refused("invalid-reply") : issueAnswer(),
    );
    await using loop = looks(on);
    await loop.settled();
    for (let second = 5; second <= 300; second += 5) {
      // Other decisions wake the loop at every look.
      await on.hub.hub.recordWorkControl({
        requestId: `other-${second}`,
        revision: 1,
        target: workId(900 + second),
        action: "hold",
        actor: "operator",
      });
      await loop.after(5_000);
    }
    expect(reads).toEqual([MINUTE, 2 * MINUTE, 4 * MINUTE]);
    isCut = false;
    await loop.after(3 * MINUTE);
    expect(reads).toHaveLength(4);
    expect(await offerIds(on)).toEqual([offerId]);
  },
  LIMIT_MS,
);

test(
  "a read that did not find the issue does not hold the offer back for good",
  async () => {
    const { on, offerId } = await dispatched();
    await using _ = on;
    await heard(on, 7);
    let isMissing = true;
    const reads = issueReads(
      on,
      () => issueAnswer(),
      () => isMissing,
    );
    await using loop = looks(on);
    await loop.settled();
    await loop.after(MINUTE);
    expect(reads).toEqual([MINUTE]);
    for (const operation of ["JigPull", "JigPullReadiness"])
      on.reads.answer(operation, () => pullAnswer());
    expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(on.hub.hub.linkedPullsInTheWay(workId(12))).toEqual([]);
    expect(await offerIds(on)).toEqual([]);
    isMissing = false;
    await loop.after(MINUTE);
    expect(reads).toEqual([MINUTE, 2 * MINUTE]);
    expect(await offerIds(on)).toEqual([offerId]);
  },
  LIMIT_MS,
);

test(
  "many offers held back at once are read one after the other, a few at each look",
  async () => {
    const { on } = await dispatched(2_000);
    await using _ = on;
    for (let number = 13; number < 27; number += 1)
      await on.dispatch({ repo: REPO, number: String(number) });
    on.scratch.advance(1);
    await heard(on);
    let running = 0;
    let most = 0;
    const read: unknown[] = [];
    on.reads.answer("JigIssue", async ({ variables }) => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      read.push(variables.number);
      return issueAnswer({ ...NONE, number: variables.number });
    });
    await using loop = looks(on);
    await loop.settled();
    await loop.after(MINUTE);
    expect(read).toHaveLength(10);
    await loop.after(1_000);
    await loop.after(1_000);
    expect(new Set(read).size).toBe(15);
    expect({ reads: read.length, most }).toEqual({ reads: 15, most: 1 });
  },
  LIMIT_MS,
);

test.each(["stopped", "expired", "claimed"] as const)(
  "an offer that is %s during the read is not offered again",
  async (end) => {
    const { on } = await dispatched();
    await using _ = on;
    const served = await on.feed.poll(null);
    await heard(on);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<ReturnType<typeof issueAnswer>>();
    let reads = 0;
    on.reads.answer("JigIssue", ({ variables }) => {
      reads += 1;
      asked.resolve();
      return variables.number === 12 ? answer.promise : issueAnswer(NONE);
    });
    await using loop = looks(on);
    const looking = loop.after(MINUTE);
    await Promise.race([asked.promise, looking]);
    if (end === "expired") on.scratch.advance(OFFER_MS);
    if (end === "stopped")
      await on.hub.hub.recordWorkControl({
        requestId: "stop",
        revision: 1,
        target: workId(12),
        action: "stop",
        actor: "operator",
      });
    if (end === "claimed") {
      // Another read of the same issue came first.
      on.reads.answer("JigIssue", () => issueAnswer(NONE));
      await on.change(12, NONE);
      expect(await claim(on, served)).toMatchObject({ ok: true });
    }
    answer.resolve(issueAnswer(NONE));
    await looking;
    await loop.after(1_000);
    expect(await claim(on, served, "late")).toMatchObject({ ok: false });
    expect(await offerIds(on)).toEqual([]);
    await loop.after(5 * MINUTE);
    expect(reads).toBe(1);
  },
  LIMIT_MS,
);

test(
  "an automatic pickup that is held back the same way goes on by itself",
  async () => {
    await using on = await openPickups();
    expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
    await on.change(12, { closedByPullRequestsReferences: list([]) });
    await on.evaluate();
    expect(await on.offered()).toEqual([workId(12)]);
    on.scratch.advance(1);
    await heard(on);
    expect(await on.offered()).toEqual([]);
    await using loop = looks(on);
    await loop.settled();
    await loop.after(MINUTE);
    await loop.after(MINUTE);
    expect(await on.offered()).toEqual([workId(12)]);
  },
  LIMIT_MS,
);

test(
  "Work names the button once an offer that was held back has expired",
  async () => {
    const { on } = await dispatched();
    await using _ = on;
    await heard(on);
    on.scratch.advance(OFFER_MS);
    expect(await on.workReason(12)).toContain("Choose Dispatch to start it.");
  },
  LIMIT_MS,
);
