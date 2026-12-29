// Scope: a dispatched issue without the pickup label over a whole Hub, after an
// attempt whose try came back: the Hub offers it again by itself, holds and
// other work keep it back, and the Inbox names it once no try is left.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  keptPickup,
  refusedPickup,
} from "../../packages/hub/src/program/pickup-input.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import { WORK_LEASE_MS } from "../../packages/hub/src/storage/lease.ts";
import type { ViewerInboxItem } from "../../packages/protocol/src/contract/entry.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, OFFER_MS, REPO, stop } from "./hub-offers-fixture.ts";
import {
  blockedBy,
  LABEL,
  MARKED,
  openPickups,
  type Pickups,
  signal,
  workId,
} from "./hub-pickups-fixture.ts";
import { openQuestions, WORK_ID } from "./hub-question-fixture.ts";
import {
  issueAnswer,
  list,
  PULL,
  pullAnswer,
  REFRESHED,
} from "./hub-read-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";

const UNMARKED = { labels: list([]) };

async function start(on: Pickups, attempt: number) {
  const served = await on.feed.poll(null);
  expect(served.events).toHaveLength(1);
  expect(
    await claim(on, served, `lease-${attempt}`, WORK_LEASE_MS),
  ).toMatchObject({ ok: true, value: { attempt } });
}

async function end(on: Pickups, attempt: number, reason: string) {
  if (reason === "lease-lapsed") {
    on.scratch.advance(WORK_LEASE_MS + LAPSE_GRACE_MS + 1);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({
      value: [{ workId: workId(12), attempt }],
    });
    return;
  }
  expect(
    await on.hub.hub.releaseLease({
      id: `end-${attempt}`,
      idempotencyKey: `end-${attempt}`,
      hostId: on.host.state.current().hostId,
      authorityGeneration: 1,
      workId: workId(12),
      attempt,
      leaseId: `lease-${attempt}`,
      reason,
      nowMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
}

/** Issue 12 is dispatched, issue 13 is not. Neither has the label. */
async function openReturned(reason: string) {
  const on = await openPickups();
  await on.hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  await on.change(12, UNMARKED);
  await on.change(13, UNMARKED);
  await on.dispatch();
  await start(on, 1);
  await end(on, 1, reason);
  return on;
}

async function inbox(on: Pickups) {
  const reply = await ask(
    on.hub,
    "feed",
    "/feed/snapshot",
    { ...(await browser(on.hub)), ...asAlice },
    frame("viewer.snapshot", { views: ["work", "inbox"] }),
  );
  expect(reply.status).toBe(200);
  const { inbox } = reply.payload as unknown as { inbox: ViewerInboxItem[] };
  return inbox.map(({ workId, category }) => ({ workId, category }));
}

test.each([
  "lease-lapsed",
  "tracker-rate-limited",
  "source-ineligible",
  "runner-budget-exhausted",
])(
  "a dispatched issue goes on by itself after %s, also after a restart of the Hub",
  async (reason) => {
    await using on = await openReturned(reason);
    await on.hub.restart();
    if (reason === "source-ineligible") {
      // The issue is read again first, as for one with the label.
      await on.evaluate();
      expect(await on.offered()).toEqual([]);
      on.scratch.advance(1_000);
      await on.change(12, UNMARKED);
    }
    await on.evaluate();
    expect(await on.offered()).toEqual([workId(12)]);
    expect(await inbox(on)).toEqual([]);
    await start(on, 2);
    // This one was no dispatch, and its try comes back all the same.
    await end(on, 2, "tracker-rate-limited");
    await on.hub.restart();
    await on.evaluate();
    expect(await on.offered()).toEqual([workId(12)]);
  },
  20_000,
);

test("a second lost machine ends the tries, and the Inbox says so", async () => {
  await using on = await openReturned("lease-lapsed");
  await on.evaluate();
  await start(on, 2);
  expect(await inbox(on)).toEqual([]);
  await end(on, 2, "lease-lapsed");
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(await inbox(on)).toEqual([
    { workId: workId(12), category: "budget-exhausted" },
  ]);
});

test.each(["label", "hold", "stop", "closed", "pull"] as const)(
  "a returned dispatch waits behind %s",
  async (obstacle) => {
    await using on = await openReturned("tracker-rate-limited");
    on.scratch.advance(1_000);
    if (obstacle === "label")
      await on.change(12, { labels: list([{ name: "jig:hold" }]) });
    if (obstacle === "closed") await on.change(12, { state: "CLOSED" });
    if (obstacle === "hold" || obstacle === "stop")
      expect(await stop(on, workId(12), obstacle)).toMatchObject({ ok: true });
    if (obstacle === "pull") {
      await on.hub.hub.addPartition(PULL.partition);
      on.reads.answer("JigPull", () =>
        pullAnswer({
          closingIssuesReferences: list([
            { number: 12, repository: { databaseId: REPO_ID } },
          ]),
        }),
      );
      expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    }
    await on.evaluate();
    expect(await on.offered()).toEqual([]);
  },
  20_000,
);

test("a returned try that asks a question goes on once a person answered", async () => {
  await using on = await openQuestions();
  on.reads.answer("JigIssue", () => issueAnswer(UNMARKED));
  const pickups = createPickups({
    storage: on.hub.hub,
    clock: { wallMs: on.scratch.clock.now, sleep: async () => "elapsed" },
    random: randomBytes,
    source: on.source,
    label: LABEL,
    inTurn: on.inTurn,
  });
  const first = await on.start();
  expect(
    await on.hub.hub.releaseLease({
      id: "end-1",
      idempotencyKey: "end-1",
      hostId: on.hostId,
      authorityGeneration: 1,
      workId: WORK_ID,
      attempt: first.attempt,
      leaseId: first.leaseId,
      reason: "tracker-rate-limited",
      nowMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  await pickups.evaluate(signal);
  expect(await on.report(await on.take(await on.next()))).toMatchObject({
    status: 200,
    payload: { attemptClosed: true },
  });
  await pickups.evaluate(signal);
  expect((await on.next()).events).toEqual([]);
  expect(await on.send(await on.intent())).toMatchObject({ status: 200 });
  await on.settle();
  await pickups.evaluate(signal);
  expect((await on.next()).events).toMatchObject([
    { payload: { workId: WORK_ID, answers: [expect.anything()] } },
  ]);
}, 20_000);

test("an answered question goes on by itself, and Work asks for no dispatch", async () => {
  await using on = await openQuestions();
  on.reads.answer("JigIssue", () => issueAnswer(UNMARKED));
  const isByHand = () =>
    on.hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.startsByHand;
  expect(await on.report(await on.start())).toMatchObject({
    status: 200,
    payload: { attemptClosed: true },
  });
  expect(isByHand()).toBeUndefined();
  expect(await on.send(await on.intent())).toMatchObject({ status: 200 });
  await on.hub.hub.endQuestions();
  // Nothing holds it any more, and the Hub offers the dispatch again itself.
  expect(on.hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.controls).toEqual([]);
  expect(on.hub.hub.declinedDispatches()).toHaveLength(1);
  expect(isByHand()).toBeUndefined();
}, 20_000);

const BY_HAND = "Jig does not start it by itself. Choose Dispatch to start it.";

/** Issue 12 lost its pickup label before any offer, and nothing holds it. */
async function openUnlabelled() {
  const on = await openPickups();
  await on.change(8, UNMARKED);
  await on.change(12, { blockedBy: blockedBy(8) });
  await on.evaluate();
  await on.change(12, UNMARKED);
  await on.evaluate();
  expect(await on.workReason(12)).toContain(BY_HAND);
  return on;
}

/** A pull request that says it closes issue 12. */
async function closingPull(on: Pickups, state: "OPEN" | "CLOSED") {
  await on.hub.hub.addPartition(PULL.partition);
  on.scratch.advance(1_000);
  const at = Temporal.Instant.fromEpochMilliseconds(
    on.scratch.clock.now(),
  ).toString();
  on.reads.answer("JigPull", () =>
    pullAnswer({
      state,
      updatedAt: at,
      ...(state === "CLOSED" ? { closedAt: at } : {}),
      closingIssuesReferences: list([
        { number: 12, repository: { databaseId: REPO_ID } },
      ]),
    }),
  );
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
}

/** What an open page is told to read again since a decision. */
const changedSince = (on: Pickups, serial: number) => {
  const atMs = on.scratch.clock.now();
  const changes = on.hub.hub.feedChanges({ serial, atMs }, atMs, [
    String(REPO_ID),
  ]);
  return [...(changes?.work.keys() ?? [])];
};

/** The Hub makes no offer, and Work says what would start the issue. */
async function expectByHand(on: Pickups, remaining = 1) {
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(await on.workReason(12)).toContain(BY_HAND);
  await on.change(12, { labels: MARKED });
  expect(on.stored(12)).toMatchObject({ record: {}, remaining });
  await on.evaluate();
  expect(await on.offered()).toContain(workId(12));
  expect(await on.workReason(12)).not.toContain(BY_HAND);
}

test("an issue with a returned try and no pickup label any more says what starts it", async () => {
  await using on = await openPickups();
  await on.change(12);
  await on.evaluate();
  await start(on, 1);
  await end(on, 1, "tracker-rate-limited");
  await on.evaluate();
  expect(await on.offered()).toEqual([workId(12)]);
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  on.scratch.advance(OFFER_MS + 1);
  await on.change(12, UNMARKED);
  await expectByHand(on);
});

test("an issue that lost its pickup label before any offer says what starts it", async () => {
  await using on = await openPickups();
  await on.change(8, UNMARKED);
  await on.change(12, { blockedBy: blockedBy(8) });
  await on.evaluate();
  expect(on.reasons(12)).toEqual(["blocked-by"]);
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  await on.change(12, UNMARKED);
  const before = on.hub.hub.decisions();
  await on.evaluate();
  // An open page learns of it: the evaluation is a change of the row.
  expect(changedSince(on, before)).toContain(workId(12));
  await expectByHand(on);
});

test("an issue behind an open pull request that closes it goes on by its label alone", async () => {
  await using on = await openUnlabelled();
  await on.change(12, { labels: MARKED });
  await closingPull(on, "OPEN");
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  await expect(on.dispatch()).rejects.toHaveProperty("code", "pull-open");
  await closingPull(on, "CLOSED");
  // Not looked at yet, and the Hub still offers it with no person involved.
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  await on.evaluate();
  expect(await on.offered()).toEqual([workId(12)]);
});

test("without the label, an open pull request that closes the issue silences the advice until it is closed", async () => {
  await using on = await openUnlabelled();
  await closingPull(on, "OPEN");
  await on.evaluate();
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  await expect(on.dispatch()).rejects.toHaveProperty("code", "pull-open");
  const before = on.hub.hub.decisions();
  await closingPull(on, "CLOSED");
  expect(changedSince(on, before)).toContain(workId(12));
  expect(await on.workReason(12)).toContain(BY_HAND);
  await on.dispatch();
  expect(await on.offered()).toEqual([workId(12)]);
});

test("a refused offer does not say that only a person starts the issue", async () => {
  await using on = await openUnlabelled();
  await on.change(12, { labels: MARKED });
  const { hub } = on.hub;
  const storage = new Proxy(hub, {
    get(_, name) {
      if (name === "offerWork")
        return async () => ({ ok: false, code: "stale-evidence" });
      const value = Reflect.get(hub, name, hub);
      return typeof value === "function" ? value.bind(hub) : value;
    },
  });
  const refused = createPickups({ ...on.options(), storage });
  await refused.evaluate(signal);
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  // The same refusal again is no decision, so it asks for no further look.
  const before = hub.decisions();
  await refused.evaluate(signal);
  expect(hub.decisions()).toBe(before);
  await on.evaluate();
  expect(await on.offered()).toEqual([workId(12)]);
  // Without its label it is not up for pickup any more, refused or not.
  await on.change(12, UNMARKED);
  on.scratch.advance(OFFER_MS + 1);
  await expectByHand(on);
});

test("an issue that waits for another one names that and not Dispatch", async () => {
  await using on = await openUnlabelled();
  await on.change(12, { ...UNMARKED, blockedBy: blockedBy(8) });
  await on.evaluate();
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  const before = on.hub.hub.decisions();
  await on.change(8, { ...UNMARKED, state: "CLOSED" });
  expect(changedSince(on, before)).toContain(workId(12));
  expect(await on.workReason(12)).toContain(BY_HAND);
});

test("a Hub in its recovery quarantine advises no dispatch, which it would refuse", async () => {
  await using on = await openUnlabelled();
  storeWork(on.hub, (db) =>
    db.run("UPDATE instance_root SET quarantine_until=?", [
      on.scratch.clock.now() + 1,
    ]),
  );
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  await expect(on.dispatch()).rejects.toHaveProperty(
    "code",
    "quarantine-active",
  );
  on.scratch.advance(1);
  expect(await on.workReason(12)).toContain(BY_HAND);
});

test("a hold policy that cannot be read silences the advice", async () => {
  await using on = await openUnlabelled();
  await on.hub.hub.recordRepoHoldLabels(
    String(REPO_ID),
    null,
    on.scratch.clock.now(),
  );
  expect(await on.workReason(12)).not.toContain(BY_HAND);
});

test("a dispatch whose offer nobody took says what starts the issue", async () => {
  await using on = await openPickups();
  await on.change(12, UNMARKED);
  await on.dispatch();
  await on.evaluate();
  expect(await on.workReason(12)).not.toContain(BY_HAND);
  on.scratch.advance(OFFER_MS + 1);
  await expectByHand(on);
});

test.each(["hold", "stop", "closed", "label"] as const)(
  "an issue behind %s names that and not the pickup label",
  async (obstacle) => {
    await using on = await openPickups();
    await on.change(8, UNMARKED);
    await on.change(12, { blockedBy: blockedBy(8) });
    await on.evaluate();
    await on.change(12, UNMARKED);
    await on.evaluate();
    if (obstacle === "label")
      await on.change(12, { labels: list([{ name: "jig:hold" }]) });
    else if (obstacle === "closed") await on.change(12, { state: "CLOSED" });
    else
      expect(await stop(on, workId(12), obstacle)).toMatchObject({ ok: true });
    await on.evaluate();
    expect(await on.offered()).toEqual([]);
    expect(await on.workReason(12)).not.toContain(BY_HAND);
  },
);

test.each(["label", "dispatch", "label and dispatch"] as const)(
  "an issue whose try just came back goes on by its %s, and Work asks for nothing",
  async (by) => {
    await using on = await openPickups();
    await on.change(12, by === "dispatch" ? UNMARKED : {});
    if (by !== "label") await on.dispatch();
    await on.evaluate();
    await start(on, 1);
    await on.evaluate();
    await end(on, 1, "tracker-rate-limited");
    // The next evaluation has not come yet.
    expect(await on.workReason(12)).not.toContain(BY_HAND);
    await on.evaluate();
    expect(await on.offered()).toEqual([workId(12)]);
  },
);

test("a listed issue whose attempt runs keeps a record, also without an overlap", async () => {
  await using on = await openPickups();
  await on.change(12);
  await on.evaluate();
  await start(on, 1);
  const { record } = keptPickup(
    on.stored(12),
    {
      workId: workId(12),
      repo: REPO,
      status: "active",
      reasons: [{ code: "active-lease", attempt: 1, releaseAtMs: 1 }],
      nextDeadlineMs: null,
    },
    undefined,
  );
  // An empty record would say that the issue is not up for pickup.
  expect(record).not.toEqual({});
});

test("a refused offer adds a record only where one is empty", async () => {
  await using on = await openPickups();
  await on.change(12);
  // The Hub never considered it, and a refusal alone makes no order for it.
  expect(on.stored(12)).toMatchObject({ evaluation: 0, record: {} });
  expect(refusedPickup(on.stored(12), false)).toEqual([]);
  await on.change(8, UNMARKED);
  await on.change(12, { blockedBy: blockedBy(8) });
  await on.evaluate();
  const waiting = on.stored(12);
  expect(waiting.record).toHaveProperty("waiting");
  expect(refusedPickup(waiting, false)).toEqual([]);
  expect(refusedPickup({ ...waiting, record: {} }, false)).toMatchObject([
    { workId: workId(12), record: { offerRefused: true } },
  ]);
});
