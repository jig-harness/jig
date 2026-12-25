// Scope: a dispatched issue without the pickup label over a whole Hub, after an
// attempt whose try came back: the Hub offers it again by itself, holds and
// other work keep it back, and the Inbox names it once no try is left.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import { WORK_LEASE_MS } from "../../packages/hub/src/storage/lease.ts";
import type { ViewerInboxItem } from "../../packages/protocol/src/contract/entry.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, REPO, stop } from "./hub-offers-fixture.ts";
import {
  LABEL,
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
