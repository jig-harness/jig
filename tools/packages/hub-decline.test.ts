import { expect, test } from "bun:test";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { issueAnswer, list } from "./hub-read-fixture.ts";
import type {
  HostStatusRequest,
  WorkDeclineRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { randomBytes } from "node:crypto";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { startPickups } from "../../packages/hub/src/program/pickups.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import {
  claim,
  feedOf,
  ISSUE,
  type Offers,
  openOffers,
  refusal,
  SCOPE,
  WORK_ID,
} from "./hub-offers-fixture.ts";

type Reason = WorkDeclineRequest["payload"]["reason"];

function decline(
  { hub, host, scratch }: Offers,
  offerId: string,
  reason: Reason = "policy-refused",
) {
  return signedBy(
    host.state.current(),
    hub.pin,
    scratch.clock,
    "/v1/work/decline",
    {
      kind: "work.decline",
      v: 1,
      id: "declining",
      payload: {
        offerId,
        workId: WORK_ID,
        reason,
        idempotencyKey: `decline:${offerId}`,
      },
    },
  )();
}

function schedule({ hub, scratch, source, inTurn }: Offers) {
  return startPickups({
    storage: hub.hub,
    clock: {
      wallMs: scratch.clock.now,
      async sleep() {
        await Bun.sleep(10);
        return "elapsed";
      },
    },
    random: randomBytes,
    inTurn,
    source,
    onDefect: () => {
      throw new Error("Offer scheduling failed");
    },
  });
}

test("a single policy decline survives retry, status and Hub restart", async () => {
  await using offers = await openOffers();
  const { hub, host, feed, scratch } = offers;
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({
    status: 200,
    kind: "work.declined",
  });
  expect(await decline(offers, offerId)).toMatchObject({
    status: 200,
    kind: "work.declined",
  });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("policy-refused"),
  );
  await hub.restart();
  await using _scheduler = schedule(offers);
  expect(
    await signedBy(host.state.current(), hub.pin, scratch.clock, "/v1/status", {
      kind: "host.status",
      v: 1,
      id: "ample-room",
      payload: {
        hostSampleSeq: 1,
        sampledAtMs: scratch.clock.now(),
        usableSlots: 1,
        availableSlots: 1,
        activeAttempts: 0,
        degraded: false,
        accountWalls: [],
      },
    })(),
  ).toMatchObject({ status: 200 });
  expect(
    hostChoice(hub.hub, scratch.clock.now()).pick(
      ISSUE.repo,
      undefined,
      WORK_ID,
    ),
  ).toEqual({ why: "policy-refused" });
  expect((await feed.poll(null)).events).toEqual([]);
  expect(hub.hub.workItem(WORK_ID, [String(REPO_ID)])).toMatchObject({
    lastDecline: "policy-refused",
    order: { remaining: 1 },
  });
});

test("an explicit decline hands off before expiry and only the other host can claim", async () => {
  await using offers = await openOffers();
  const { hub, scratch, feed } = offers;
  await offers.join();
  const second = openHost(scratch, hub, "second");
  await second.join({ ...request, scope: SCOPE, totalSlots: 1 });
  const other = feedOf(second, hub, scratch);
  await feed.poll(null);
  const { offerId } = await offers.dispatch(ISSUE);
  const first = await feed.poll(null);
  await other.poll(null);
  expect(await decline({ ...offers, host: second }, offerId)).toMatchObject({
    status: 403,
    payload: { code: "outside-scope" },
  });
  expect(await decline(offers, offerId, "tool-mismatch")).toMatchObject({
    status: 200,
  });
  expect(await claim(offers, first, "first-lease")).toMatchObject({
    ok: false,
  });
  await using _scheduler = schedule(offers);
  const next = await eventually("the re-offer", async () => {
    const served = await other.poll(null);
    return served.events.length ? served : undefined;
  });
  expect(
    await claim({ ...offers, host: second }, next, "second-lease"),
  ).toMatchObject({ ok: true });
  expect((await feed.poll(null)).events).toEqual([]);
});

test("late declines leave expired and claimed offers alone", async () => {
  await using offers = await openOffers();
  await offers.join();
  const first = await offers.dispatch(ISSUE);
  offers.scratch.advance(600_001);
  expect(await decline(offers, first.offerId)).toMatchObject({ status: 200 });
  const second = await offers.dispatch(ISSUE);
  expect(await decline(offers, first.offerId)).toMatchObject({ status: 200 });
  const served = await offers.feed.poll(null);
  expect(await claim(offers, served)).toMatchObject({ ok: true });
  expect(await decline(offers, second.offerId)).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("already-claimed"),
  );
});

function status(
  { hub, host, scratch }: Offers,
  hostSampleSeq: number,
  usableSlots: number,
  accountWalls: NonNullable<HostStatusRequest["payload"]["accountWalls"]> = [],
) {
  return signedBy(host.state.current(), hub.pin, scratch.clock, "/v1/status", {
    kind: "host.status",
    v: 1,
    id: `status-${hostSampleSeq}`,
    payload: {
      hostSampleSeq,
      sampledAtMs: scratch.clock.now(),
      usableSlots,
      availableSlots: usableSlots,
      activeAttempts: 0,
      degraded: accountWalls.length !== 0,
      accountWalls,
    },
  })();
}

test("account decline needs the pinned sign-in to clear, even when both hosts report room", async () => {
  await using offers = await openOffers();
  const { hub, scratch, reads, feed } = offers;
  reads.answer("JigIssue", () =>
    issueAnswer({ labels: list([{ name: "runner:codex" }]) }),
  );
  await offers.join();
  const second = openHost(scratch, hub, "second");
  await second.join({ ...request, scope: SCOPE, totalSlots: 1 });
  const other = feedOf(second, hub, scratch);
  await feed.poll(null);
  const { offerId } = await offers.dispatch(ISSUE);
  await other.poll(null);
  const wall = {
    provider: "codex",
    state: "exhausted",
    resetsAtMs: null,
  } as const;
  expect(await status(offers, 1, 1, [wall])).toMatchObject({ status: 200 });
  expect(await decline(offers, offerId, "account-wall")).toMatchObject({
    status: 200,
  });
  expect(await status(offers, 2, 1, [wall])).toMatchObject({ status: 200 });
  expect(await status({ ...offers, host: second }, 1, 1)).toMatchObject({
    status: 200,
  });
  const choose = () =>
    hostChoice(hub.hub, scratch.clock.now()).pick(
      ISSUE.repo,
      offers.host.state.current().hostId,
      WORK_ID,
    );
  expect(choose()).toMatchObject({
    host: { hostId: second.state.current().hostId },
  });
  // Clearing an unrelated wall on the refusing host also leaves the pin blocked.
  expect(await status(offers, 3, 1, [wall])).toMatchObject({ status: 200 });
  expect(choose()).toMatchObject({
    host: { hostId: second.state.current().hostId },
  });
  expect(await status(offers, 4, 1)).toMatchObject({ status: 200 });
  expect(choose()).toMatchObject({
    host: { hostId: offers.host.state.current().hostId },
  });
});

test("a decline racing a claim changes only the offer or consumes exactly one try", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  const served = await offers.feed.poll(null);
  const [declined, claimed] = await Promise.all([
    decline(offers, offerId),
    claim(offers, served),
  ]);
  expect(declined).toMatchObject({ status: 200 });
  const order = offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  expect(order?.order?.remaining).toBe(claimed.ok ? 0 : 1);
  expect(order?.lastDecline).toBe(claimed.ok ? undefined : "policy-refused");
});
