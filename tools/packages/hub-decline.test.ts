import { unreadable } from "./hub-two-hosts-fixture.ts";
import type { IssueSource } from "../../packages/hub/src/program/issue-offers.ts";
import { placeNotes } from "../../packages/hub/src/storage/place-waits.ts";
import { databaseAt } from "../design/hub-storage-fixture.ts";
import { expect, test } from "bun:test";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { issueAnswer, list } from "./hub-read-fixture.ts";
import {
  accountWallReason,
  type HostStatusRequest,
  type WorkDeclineRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { reofferDispatches } from "../../packages/hub/src/program/dispatch.ts";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import { PASSING_DECLINE_MS } from "../../packages/hub/src/storage/offer-declines.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import {
  claim,
  feedOf,
  ISSUE,
  type Offers,
  openOffers,
  PARTITION,
  TARGET,
  refusal,
  SCOPE,
  WORK_ID,
} from "./hub-offers-fixture.ts";

type Reason = WorkDeclineRequest["payload"]["reason"];

function decline(
  { hub, host, scratch }: Offers,
  offerId: string,
  reason: Reason = "policy-refused",
  toolRetryInMs?: number,
) {
  return signedBy(
    host.state.current(),
    hub.pin,
    scratch.clock,
    "/v1/work/decline",
    {
      kind: "work.decline",
      v: 1,
      id: randomUUID(),
      payload: {
        offerId,
        workId: WORK_ID,
        reason,
        toolRetryInMs,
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
  const first = await decline(offers, offerId);
  expect(first).toMatchObject({ status: 200, kind: "work.declined" });
  scratch.advance(1);
  expect(await decline(offers, offerId)).toMatchObject({
    status: 200,
    payload: first.payload,
  });
  expect(await decline(offers, offerId, "draining")).toMatchObject({
    status: 409,
    payload: { code: "key-reused" },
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
  const reads = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
    now: scratch.clock.now,
  });
  const result = await reads["work.show"]({ workId: WORK_ID }, {
    access: { repositories: [ISSUE.repo], visibleHostIds: [] },
    signal: new AbortController().signal,
  } as unknown as ViewerReadContext);
  expect(result).toMatchObject({
    ok: true,
    value: {
      row: {
        state: "waiting",
        reason: expect.stringContaining("policy-refused"),
      },
    },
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
  const hostId = offers.host.state.current().hostId;
  expect(
    hostChoice(hub.hub, scratch.clock.now()).pick(ISSUE.repo, hostId, WORK_ID),
  ).toMatchObject({
    host: { hostId },
  });
});

test("a declined dispatch keeps how long it waited for a free place", async () => {
  await using offers = await openOffers();
  const { hub, scratch, feed } = offers;
  await offers.join();
  const second = openHost(scratch, hub, "second");
  await second.join({ ...request, scope: SCOPE, totalSlots: 1 });
  const other = feedOf(second, hub, scratch);
  await feed.poll(null);
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId, "no-capacity")).toMatchObject({
    status: 200,
  });
  using db = databaseAt(hub.config.databasePath);
  const kept = (family: string) =>
    db
      .query<{ entity: string; occurred_ms: number; body: string }, [string]>(
        "SELECT entity,occurred_ms,body FROM event_record WHERE family=?",
      )
      .all(family)
      .map(({ entity, occurred_ms, body }) => [
        entity,
        Number(occurred_ms),
        JSON.parse(body),
      ]);
  const sinceMs = scratch.clock.now();
  const reoffer = async (source: IssueSource = offers.source) => {
    const places = placeNotes();
    await reofferDispatches(
      {
        storage: hub.hub,
        clock: { wallMs: scratch.clock.now },
        random: randomBytes,
        inTurn: offers.inTurn,
      },
      source,
      new AbortController().signal,
      places,
    );
    return places;
  };
  const places = await reoffer();
  expect(places).toEqual({
    ...placeNotes(),
    waiting: [WORK_ID],
  });
  await hub.hub.keepPickups([], [], places);
  expect(kept("place-wait")).toEqual([
    [WORK_ID, sinceMs, { repositories: ["1001"], seenMs: sinceMs, version: 1 }],
  ]);
  await other.poll(null);
  // The other host has room, but the Hub can't make the offer now.
  for (const source of unreadable(offers.source)) {
    await hub.hub.keepPickups([], [], await reoffer(source));
    expect(kept("place-wait")).toHaveLength(1);
    expect(kept("ended-wait")).toEqual([]);
  }
  scratch.advance(60_000);
  // The new offer itself ends the wait.
  expect(await reoffer()).toEqual(placeNotes());
  expect(kept("place-wait")).toEqual([]);
  expect(kept("ended-wait")).toEqual([
    [WORK_ID, sinceMs + 60_000, { reason: "place", sinceMs, version: 1 }],
  ]);
  expect((await other.poll(null)).events).toHaveLength(1);
});

test("a declined dispatch without a pickup label waits in the running loop too", async () => {
  await using offers = await openOffers();
  const { hub, scratch, feed } = offers;
  await offers.join();
  const second = openHost(scratch, hub, "second");
  await second.join({ ...request, scope: SCOPE, totalSlots: 1 });
  await feed.poll(null);
  const { offerId } = await offers.dispatch(ISSUE);
  await decline(offers, offerId, "no-capacity");
  await using _scheduler = schedule(offers);
  using db = databaseAt(hub.config.databasePath);
  expect(
    await eventually(
      "the wait",
      () =>
        db
          .query("SELECT entity FROM event_record WHERE family='place-wait'")
          .get() ?? undefined,
    ),
  ).toEqual({ entity: WORK_ID });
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
  accounts?: readonly string[],
  extra: Partial<HostStatusRequest["payload"]> = {},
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
      ...(accounts
        ? {
            unplacedWork: [
              {
                workId: WORK_ID,
                reason: accountWallReason(
                  "Account wall.",
                  accountWalls,
                  accounts,
                ),
              },
            ],
          }
        : {}),
      ...extra,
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

test("a new host process with room releases an earlier capacity decline", async () => {
  await using offers = await openOffers();
  await offers.join();
  const id = offers.host.state.current().hostId;
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId, "no-capacity")).toMatchObject({
    status: 200,
  });
  expect(await status(offers, 2, 1)).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(refusal("no-capacity"));
  await offers.host.restart();
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  expect(await offers.dispatch(ISSUE)).toMatchObject({ hostId: id });
});

test("a pickup decline is not lifted by a review or follow-up ending, even once the host has total room, and is lifted when a pickup ends", async () => {
  await using offers = await openOffers();
  const { hub, host, scratch } = offers;
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  const enrollment = host.state.current();
  const nowMs = scratch.clock.now();
  const pickupWork = `issue:github.com:${REPO_ID}:13`;
  const pullWorks = [
    `pull:github.com:${REPO_ID}:41`,
    `pull:github.com:${REPO_ID}:42`,
  ];
  const pullOffers = [
    { round: { task: "review.respond" } },
    { followup: { merged: "1".repeat(40) } },
  ];
  storeWork(hub, (db) => {
    for (const [workId, item] of [
      [pickupWork, "13"],
      ...pullWorks.map((workId, index) => [workId, String(41 + index)]),
    ] as const)
      db.run(
        "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,'{}')",
        [workId, JSON.stringify([String(REPO_ID), item])],
      );
    for (const [index, workId] of [pickupWork, ...pullWorks].entries())
      db.run(
        "INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,granted_ms) VALUES ('work',?,1,?,?,1,?,?,?)",
        [
          workId,
          enrollment.hostId,
          enrollment.incarnation,
          String(index + 1).padStart(32, "a"),
          nowMs + 60_000,
          nowMs,
        ],
      );
    for (const [index, workId] of pullWorks.entries()) {
      const pullOffer = `stage-offer-${index}`;
      db.run(
        "INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload) VALUES ('work',?,?,?,?,1,1,'claimed',?,?)",
        [
          pullOffer,
          enrollment.hostId,
          enrollment.incarnation,
          workId,
          nowMs + 60_000,
          JSON.stringify(pullOffers[index]),
        ],
      );
      db.run(
        "INSERT INTO attempt_recovery(p,work_id,attempt_no,offer_id,grant_rev) VALUES ('work',?,1,?,1)",
        [workId, pullOffer],
      );
    }
  });
  // Every slot runs work, so the decline is recorded without total room. The
  // pickup stage still has room for one more, so ending a review or a
  // follow-up gives the host total room for a pickup and nothing else.
  expect(
    await status(offers, 1, 3, [], undefined, {
      stageSlots: { pickup: 2, repair: 0, followup: 1, review: 1 },
    }),
  ).toMatchObject({ status: 200 });
  expect(await decline(offers, offerId, "no-capacity")).toMatchObject({
    status: 200,
  });
  const pick = () =>
    hostChoice(hub.hub, scratch.clock.now()).pick(
      ISSUE.repo,
      undefined,
      WORK_ID,
    );
  expect(pick()).toEqual({ why: "no-capacity", lacks: "waiting" });
  for (const pullWork of pullWorks) {
    storeWork(hub, (db) =>
      db.run("UPDATE attempt SET terminal='completed' WHERE work_id=?", [
        pullWork,
      ]),
    );
    expect(pick()).toEqual({ why: "no-capacity", lacks: "waiting" });
  }
  storeWork(hub, (db) =>
    db.run("UPDATE attempt SET terminal='completed' WHERE work_id=?", [
      pickupWork,
    ]),
  );
  expect(pick()).toMatchObject({ host: { hostId: enrollment.hostId } });
});

test("a harness that missed its handshake gets the issue again from the same host process", async () => {
  await using offers = await openOffers();
  await offers.join();
  const id = offers.host.state.current().hostId;
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  const first = await offers.dispatch(ISSUE);
  expect(await decline(offers, first.offerId, "tool-mismatch")).toMatchObject({
    status: 200,
  });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("tool-mismatch"),
  );
  expect(await status(offers, 2, 1)).toMatchObject({ status: 200 });
  const second = await offers.dispatch(ISSUE);
  expect(second).toMatchObject({ hostId: id });

  // A second decline in a row waits out the bound, whatever the host reports.
  expect(await decline(offers, second.offerId, "tool-mismatch")).toMatchObject({
    status: 200,
  });
  expect(await status(offers, 3, 1)).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("tool-mismatch"),
  );
  expect(PASSING_DECLINE_MS).toBe(300_000);
  offers.scratch.advance(PASSING_DECLINE_MS - 1);
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("tool-mismatch"),
  );
  offers.scratch.advance(1);
  expect(await offers.dispatch(ISSUE)).toMatchObject({ hostId: id });
});

test("a tool decline measures the retry delay on the Hub clock", async () => {
  await using offers = await openOffers();
  await offers.join();
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  const { offerId } = await offers.dispatch(ISSUE);
  const delayMs = 12_000;
  expect(
    await decline(offers, offerId, "tool-mismatch", delayMs),
  ).toMatchObject({ status: 200 });
  expect(await status(offers, 2, 1)).toMatchObject({ status: 200 });
  offers.scratch.advance(delayMs - 1);
  expect(await decline(offers, offerId, "tool-mismatch", 1)).toMatchObject({
    status: 200,
  });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("tool-mismatch"),
  );
  offers.scratch.advance(1);
  expect(await offers.dispatch(ISSUE)).toMatchObject({
    hostId: offers.host.state.current().hostId,
  });
});

test("a timed tool decline gives way to reloaded runner settings", async () => {
  await using offers = await openOffers();
  await offers.join();
  expect(
    await status(offers, 1, 1, [], undefined, { runnerSettingsRevision: 1 }),
  ).toMatchObject({ status: 200 });
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId, "tool-mismatch", 0)).toMatchObject({
    status: 200,
  });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("tool-mismatch"),
  );
  expect(
    await status(offers, 2, 1, [], undefined, { runnerSettingsRevision: 2 }),
  ).toMatchObject({ status: 200 });
  expect(await offers.dispatch(ISSUE)).toMatchObject({
    hostId: offers.host.state.current().hostId,
  });
});

test("a lasting decline outlives the passing bound and later samples", async () => {
  await using offers = await openOffers();
  await offers.join();
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId, "workspace-unavailable")).toMatchObject(
    { status: 200 },
  );
  offers.scratch.advance(PASSING_DECLINE_MS);
  expect(await status(offers, 2, 1)).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("workspace-unavailable"),
  );
});

test("one eligible account can clear the wall while another remains exhausted", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  const wall = (provider: string) =>
    ({ provider, state: "exhausted", resetsAtMs: null }) as const;
  const accounts = ["codex", "claude"];
  expect(
    await status(
      offers,
      1,
      1,
      [wall("other"), ...accounts.map(wall)],
      accounts,
    ),
  ).toMatchObject({ status: 200 });
  expect(await decline(offers, offerId, "account-wall")).toMatchObject({
    status: 200,
  });
  expect(
    await status(offers, 2, 1, accounts.map(wall), accounts),
  ).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(refusal("account-wall"));
  expect(await status(offers, 3, 1, [wall("claude")], accounts)).toMatchObject({
    status: 200,
  });
  expect(await offers.dispatch(ISSUE)).toMatchObject({
    hostId: offers.host.state.current().hostId,
  });
});

test("an account decline without a reported wall leaves the offer claimable", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId, "account-wall")).toMatchObject({
    payload: { code: "stale-revision" },
  });
  const served = await offers.feed.poll(null);
  expect(await claim(offers, served)).toMatchObject({ ok: true });
});

test("an explicit dispatch is offered again when its issue changes", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  offers.reads.answer("JigIssue", () =>
    issueAnswer({ labels: list([{ name: "runner:codex" }]) }),
  );
  await offers.reads.refresher.refresh({
    partition: PARTITION,
    target: TARGET,
  });
  await using _scheduler = schedule(offers);
  const next = await eventually(
    "a re-offer for the changed issue",
    async () => {
      const served = await offers.feed.poll(null);
      return served.events.length ? served : undefined;
    },
  );
  expect(next.events[0]?.payload).toMatchObject({
    workId: WORK_ID,
    offerId: expect.not.stringMatching(offerId),
  });
});

const LABEL = "ready";

/** The issue is read closed, then read open again. */
async function closeAndReopen(
  { reads }: Offers,
  reopened: Record<string, unknown> = {},
  closed: Record<string, unknown> = {
    stateReason: "COMPLETED",
    closedAt: "2026-12-16T11:00:00Z",
  },
) {
  reads.answer("JigIssue", () =>
    issueAnswer({
      state: "CLOSED",
      updatedAt: "2026-12-16T11:00:00Z",
      ...closed,
    }),
  );
  await reads.refresher.refresh({ partition: PARTITION, target: TARGET });
  reads.answer("JigIssue", () =>
    issueAnswer({ updatedAt: "2026-12-16T12:00:00Z", ...reopened }),
  );
  await reads.refresher.refresh({ partition: PARTITION, target: TARGET });
}

test("a dispatch whose issue was closed is not offered again after a reopen", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  await closeAndReopen(offers);
  await offers.host.restart();
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  expect((await offers.feed.poll(null)).events).toEqual([]);
  await reofferDispatches(
    {
      storage: offers.hub.hub,
      inTurn: offers.inTurn,
      random: randomBytes,
      clock: { wallMs: offers.scratch.clock.now },
    },
    offers.source,
    new AbortController().signal,
  );
  expect((await offers.feed.poll(null)).events).toEqual([]);
});

test("a read that states the issue closed only by its state ends the dispatch", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  await closeAndReopen(offers, {}, { stateReason: null, closedAt: null });
  expect(offers.hub.hub.declinedDispatches()).toEqual([]);
});

test("a dispatch whose issue closes after it was listed is not renewed", async () => {
  await using offers = await openOffers();
  const { hub, scratch } = offers;
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  await offers.host.restart();
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  const [waiting] = hub.hub.declinedDispatches();
  const { host } = hostChoice(hub.hub, scratch.clock.now()).pick(
    ISSUE.repo,
    undefined,
    WORK_ID,
  );
  if (!waiting || !host) throw new Error("No waiting dispatch to offer");
  await closeAndReopen(offers);
  // Stale evidence would rebuild the offer from the reopened issue.
  expect(
    await hub.hub.reofferDispatch({
      ...host,
      previous: waiting.offer,
      offerId: randomBytes(16).toString("hex"),
      lifetimeMs: 60_000,
    }),
  ).toMatchObject({ ok: false, code: "work-unavailable" });
});

test("a declined dispatch whose issue stays open is offered again", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  // It goes on by itself, so Work does not ask a person to start it.
  const reads = createRecoveredWorkProjection({
    storage: offers.hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
    now: offers.scratch.clock.now,
  });
  expect(
    await reads["work.show"]({ workId: WORK_ID }, {
      access: { repositories: [ISSUE.repo], visibleHostIds: [] },
      signal: new AbortController().signal,
    } as unknown as ViewerReadContext),
  ).toMatchObject({
    ok: true,
    value: {
      row: { reason: expect.not.stringContaining("Choose Dispatch") },
    },
  });
  // The first offer was stored while its key named the source instance.
  using db = databaseAt(offers.hub.config.databasePath);
  const keys = () =>
    db
      .query(
        `SELECT json_extract(t.value,'$.id') FROM offer, json_each(offer.payload,'$.targets') AS t
          WHERE json_extract(t.value,'$.kind')='tracker-assignment' ORDER BY offer.evaluation`,
      )
      .values()
      .flat();
  const named = JSON.stringify([FORGE, ...JSON.parse(TARGET)]);
  db.run("UPDATE offer SET payload=replace(payload,?,?)", [
    JSON.stringify(TARGET),
    JSON.stringify(named),
  ]);
  expect(keys()).toEqual([named]);
  await offers.host.restart();
  expect(await status(offers, 1, 1)).toMatchObject({ status: 200 });
  await reofferDispatches(
    {
      storage: offers.hub.hub,
      inTurn: offers.inTurn,
      random: randomBytes,
      clock: { wallMs: offers.scratch.clock.now },
    },
    offers.source,
    new AbortController().signal,
  );
  const next = await eventually(
    "a re-offer for the open issue",
    async () => (await offers.feed.poll(null)).events[0],
  );
  expect(next.payload).toMatchObject({
    workId: WORK_ID,
    offerId: expect.not.stringMatching(offerId),
  });
  expect(keys()).toEqual([named, TARGET]);
});

test("a pickup label offers an issue again after it was closed and reopened", async () => {
  await using offers = await openOffers();
  await offers.join();
  const { offerId } = await offers.dispatch(ISSUE);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  await closeAndReopen(offers, { labels: list([{ name: LABEL }]) });
  const pickups = createPickups({
    storage: offers.hub.hub,
    clock: {
      wallMs: offers.scratch.clock.now,
      async sleep() {
        await Bun.sleep(10);
        return "elapsed";
      },
    },
    random: randomBytes,
    source: offers.source,
    label: LABEL,
    inTurn: offers.inTurn,
  });
  await pickups.evaluate(new AbortController().signal);
  const next = await eventually(
    "a pickup offer for the reopened issue",
    async () => (await offers.feed.poll(null)).events[0],
  );
  expect(next.payload).toMatchObject({ workId: WORK_ID });
});

test("a dispatcher speaking to a Hub without the route can leave work to expire", async () => {
  await using offers = await openOffers({ withoutDeclines: true });
  await offers.join();
  const { offerId, workId } = await offers.dispatch(ISSUE);
  const host = hostHub(offers.host.state, offers.scratch.clock);
  expect(
    await host.decline(
      { offerId, workId },
      "policy-refused",
      new AbortController().signal,
    ),
  ).toBe(false);
  expect((await offers.feed.poll(null)).events).toHaveLength(1);
  offers.scratch.advance(600_001);
  expect((await offers.feed.poll(null)).events).toEqual([]);
});

test("an older dispatcher can let a replacement expire while the explicit dispatch stays due", async () => {
  await using offers = await openOffers();
  const { hub, host, feed, scratch } = offers;
  await offers.join();
  const second = openHost(scratch, hub, "old-second");
  await second.join({ ...request, scope: SCOPE, totalSlots: 1 });
  const other = feedOf(second, hub, scratch);
  await feed.poll(null);
  const { offerId } = await offers.dispatch(ISSUE);
  await other.poll(null);
  expect(await decline(offers, offerId)).toMatchObject({ status: 200 });
  await using _scheduler = schedule(offers);
  await eventually(
    "the first replacement",
    async () => (await other.poll(null)).events[0],
  );
  await host.restart();
  await feed.poll(null);
  scratch.advance(60_001);
  const next = await eventually(
    "the offer after replacement expiry",
    async () => (await feed.poll(null)).events[0],
    2_000,
  );
  expect(next.payload).toMatchObject({
    workId: WORK_ID,
    evaluationGeneration: 3,
  });
});

test("a runner settings revision change lifts route-dependent declines without changing boot or aggregate counts", async () => {
  await using offers = await openOffers();
  const { hub, host, scratch } = offers;
  await offers.join();
  const hostId = host.state.current().hostId;
  const sendSample = (
    seq: number,
    stageSlots: {
      pickup: number;
      repair: number;
      followup: number;
      review: number;
    },
    extra: Record<string, unknown> = {},
  ) =>
    signedBy(host.state.current(), hub.pin, scratch.clock, "/v1/status", {
      kind: "host.status",
      v: 1,
      id: `settings-${seq}`,
      payload: {
        hostSampleSeq: seq,
        sampledAtMs: scratch.clock.now(),
        usableSlots: 2,
        availableSlots: 2,
        activeAttempts: 0,
        degraded: false,
        stageSlots,
        accountWalls: [],
        ...extra,
      },
    })();

  // 1. no-capacity with unchanged aggregate pickup room (stageSlots.pickup stays 2).
  const initialSlots = { pickup: 2, repair: 0, followup: 0, review: 0 };
  expect(await sendSample(1, initialSlots)).toMatchObject({ status: 200 });
  const cap = await offers.dispatch(ISSUE);
  expect(await decline(offers, cap.offerId, "no-capacity")).toMatchObject({
    status: 200,
  });
  // Without a settings revision change, the same aggregate room stays declined.
  expect(await sendSample(2, initialSlots)).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(refusal("no-capacity"));
  // Changing runnerSettingsRevision lifts the route-dependent no-capacity decline.
  expect(
    await sendSample(3, initialSlots, { runnerSettingsRevision: 1 }),
  ).toMatchObject({ status: 200 });
  const redispatchedCap = await offers.dispatch(ISSUE);
  expect(redispatchedCap).toMatchObject({ hostId });

  // 2. policy-refused stays declined on the same revision, lifts on the next.
  expect(
    await decline(offers, redispatchedCap.offerId, "policy-refused"),
  ).toMatchObject({ status: 200 });
  expect(
    await sendSample(4, initialSlots, { runnerSettingsRevision: 1 }),
  ).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(
    refusal("policy-refused"),
  );
  expect(
    await sendSample(5, initialSlots, { runnerSettingsRevision: 2 }),
  ).toMatchObject({ status: 200 });
  const redispatchedPolicy = await offers.dispatch(ISSUE);
  expect(redispatchedPolicy).toMatchObject({ hostId });

  // 3. account-wall stays declined on the same revision even if wall remains,
  //    and lifts once runnerSettingsRevision advances.
  const wall = [
    {
      provider: "claude",
      state: "exhausted",
      resetsAtMs: scratch.clock.now() + 60_000,
    },
  ] as const;
  const unplacedWork = [
    {
      workId: WORK_ID,
      reason: accountWallReason("Account unavailable", [...wall], ["claude"]),
    },
  ];
  expect(
    await sendSample(6, initialSlots, {
      runnerSettingsRevision: 2,
      accountWalls: wall,
      unplacedWork,
    }),
  ).toMatchObject({ status: 200 });
  expect(
    await decline(offers, redispatchedPolicy.offerId, "account-wall"),
  ).toMatchObject({ status: 200 });
  expect(
    await sendSample(7, initialSlots, {
      runnerSettingsRevision: 2,
      accountWalls: wall,
      unplacedWork,
    }),
  ).toMatchObject({ status: 200 });
  await expect(offers.dispatch(ISSUE)).rejects.toEqual(refusal("account-wall"));
  expect(
    await sendSample(8, initialSlots, {
      runnerSettingsRevision: 3,
      accountWalls: wall,
      unplacedWork,
    }),
  ).toMatchObject({ status: 200 });
  expect(await offers.dispatch(ISSUE)).toMatchObject({ hostId });
});
