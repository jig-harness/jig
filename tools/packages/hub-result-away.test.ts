// Scope: a result that its host has not published, once that host stayed away
// for an hour after its lease: one Inbox card tells a person, for an issue, a
// repair round and a follow-up, and the Hub starts nothing in its place.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { attemptText } from "../../packages/hub/src/adapters/viewer/attempt-facts.ts";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { RESULT_AWAY_MS } from "../../packages/hub/src/storage/lapse.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { PATCH } from "./hub-effects-fixture.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, REPO, WORK_ID } from "./hub-offers-fixture.ts";
import { openPickups } from "./hub-pickups-fixture.ts";
import { merged, openTakeover, PULL_WORK } from "./hub-takeover-fixture.ts";
import {
  askChanges,
  askSnapshot,
  claimItem,
  compactHeaders,
  enrollHost,
  escalatePush,
} from "./hub-viewer-inbox-fixture.ts";
import { ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import {
  ISSUE,
  MINUTE,
  openWork,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const LEASE = "2".repeat(32);
const SEES_HOSTS = {
  ...terms,
  capabilities: ["work.read", "work.operate", "health.read", "fleet.read"],
  fleetScope: "all",
} as const;

async function snapshot(hub: TestHub, headers?: Record<string, string>) {
  const answer = await askSnapshot(hub, { views: ["work", "inbox"] }, headers);
  expect(answer.status).toBe(200);
  return answer.payload as unknown as ViewerSnapshotReply["payload"];
}

async function changes(
  hub: TestHub,
  cursor: string,
  headers?: Record<string, string>,
) {
  const answer = await askChanges(hub, { cursor }, headers);
  expect(answer.status).toBe(200);
  const batch = answer.payload as unknown as ViewerBatchReply["payload"];
  assert(batch.cursor);
  return { ...batch, cursor: batch.cursor };
}

/** An issue whose host handed in a result, and when its lease ends. */
async function heldResult(hub: TestHub, scratch: Scratch) {
  const enrolled = await enrollHost(hub, scratch);
  await hub.admin.allowViewer(SEES_HOSTS);
  const { attempt } = await claimItem(
    hub,
    scratch,
    enrolled,
    ISSUE,
    "offer-away",
    LEASE,
    // More tries are left, so nothing else names the work to the Inbox.
    2,
  );
  const propose = () =>
    enrolled.report({
      idempotencyKey: "proposal-away",
      workId: ISSUE,
      attempt,
      leaseId: LEASE,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: 1,
      completedAtMs: scratch.clock.now(),
      patchDigest: PATCH,
    });
  return {
    enrolled,
    attempt,
    propose,
    endsAtMs: scratch.clock.now() + 10 * MINUTE,
  };
}

test("a viewer gets the card once, across a restart, until a person stops the work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { enrolled, propose, endsAtMs } = await heldResult(hub, scratch);
  await propose();

  scratch.advance(endsAtMs + RESULT_AWAY_MS - 1 - scratch.clock.now());
  const before = await snapshot(hub);
  expect(before.inbox).toEqual([]);
  const compact = await snapshot(hub, compactHeaders);
  expect(compact.inbox).toEqual([]);

  // Only time passes: no decision of the Hub wakes the reader.
  scratch.advance(1);
  const added = await changes(hub, before.cursor);
  const card = {
    inboxId: `away:${ISSUE}:1`,
    workId: ISSUE,
    repoId: WIDGETS.repoId,
    category: "budget-exhausted",
    summary: expect.stringMatching(
      /^Machine away with an unpublished result: .*Fix the widget$/,
    ),
    createdAtMs: endsAtMs,
  };
  expect(added.inboxUpdates).toEqual([expect.objectContaining(card)]);
  expect(
    (await changes(hub, compact.cursor, compactHeaders)).inboxUpdates,
  ).toEqual([expect.objectContaining(card)]);
  scratch.advance(MINUTE);
  const later = await changes(hub, added.cursor);
  expect(later.inboxUpdates).toBeUndefined();
  expect(later.inboxRemovals).toBeUndefined();

  const rowOf = ({ rows }: Pick<ViewerSnapshotReply["payload"], "rows">) =>
    rows.find(({ workId }) => workId === ISSUE);
  const seen = await snapshot(hub);
  expect(rowOf(seen)).toMatchObject({ hostId: enrolled.hostId });

  await hub.admin.allowViewer({ ...terms, fleetScope: "none" });
  const unseen = await snapshot(hub);
  expect(unseen.inbox).toEqual([expect.objectContaining(card)]);
  expect(JSON.stringify(unseen)).not.toContain(enrolled.hostId);
  expect(rowOf(unseen)?.reason).toContain(
    "The lease of attempt 1 ended, and the attempt is still open.",
  );

  await hub.restart();
  await hub.admin.allowViewer(SEES_HOSTS);
  const restarted = await snapshot(hub);
  expect(restarted.inbox).toEqual([expect.objectContaining(card)]);

  const stop = await ask(
    hub,
    "feed",
    "/feed/requests/stop",
    await browser(hub),
    frame("work.stop", {
      workId: ISSUE,
      scope: "attempt",
      attempt: 1,
      idempotencyKey: "stop-away",
      reason: "The machine is gone",
    }),
  );
  expect(stop.status).toBe(200);
  expect((await changes(hub, restarted.cursor)).inboxRemovals).toEqual([
    card.inboxId,
  ]);
  expect((await snapshot(hub)).inbox).toEqual([]);
});

test("a write with an unknown outcome is asked about first, on its own card", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { enrolled, attempt, endsAtMs } = await heldResult(hub, scratch);
  await escalatePush(
    hub,
    scratch,
    enrolled,
    ISSUE,
    attempt,
    LEASE,
    "away",
    "topic-offer-away",
  );
  scratch.advance(endsAtMs + RESULT_AWAY_MS - scratch.clock.now());
  expect((await snapshot(hub)).inbox).toEqual([
    expect.objectContaining({ workId: ISSUE, category: "escalated-effect" }),
  ]);
  // A viewer who may not see the host is not told of the write.
  await hub.admin.allowViewer({ ...terms, fleetScope: "none" });
  expect((await snapshot(hub)).inbox).toEqual([
    expect.objectContaining({ inboxId: `away:${ISSUE}:1` }),
  ]);
});

interface Lease {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly evidenceRevision: number;
}

async function issueLine() {
  const on = await openPickups();
  await on.change(12);
  const offered = async () => {
    await on.change(12);
    await on.evaluate();
    return on.feed.poll(null);
  };
  return {
    ...on,
    workId: WORK_ID,
    async next(): Promise<Lease | undefined> {
      const served = await offered();
      const event = served.events.find(({ kind }) => kind === "work.offered");
      if (event?.kind !== "work.offered") return undefined;
      const claimed = await claim(on, { ...served, events: [event] }, LEASE);
      assert(claimed.ok, JSON.stringify(claimed));
      return {
        workId: WORK_ID,
        attempt: claimed.value.attempt,
        leaseId: LEASE,
        evidenceRevision: event.payload.evidenceRevision,
      };
    },
  };
}

async function pullLine(kind: "offerRound" | "offerFollowup") {
  const on = await openTakeover();
  await on.takeOver();
  const isRound = kind === "offerRound";
  const shown = isRound ? { check: "FAILURE" as const } : { more: merged };
  await on.read(shown);
  return {
    ...on,
    workId: PULL_WORK,
    async next(): Promise<Lease | undefined> {
      if (isRound) await on.read(shown);
      if (!(isRound ? on.rounds() : on.followups()).length) return undefined;
      expect(await on.offer(kind)).toMatchObject({ ok: true });
      const lease = await on.claim();
      assert(typeof lease === "object", String(lease));
      return lease;
    },
  };
}

type Result = Parameters<RecoveredHubStorage["recordWorkResult"]>[0];
type Line = Awaited<ReturnType<typeof issueLine | typeof pullLine>>;

/** What a person sees of this work who may see these of its hosts, or none. */
const cardsOf = (
  { hub, scratch, workId }: Line,
  visibleHostIds: readonly string[] = [],
) =>
  createInboxItems({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
  })
    .items(
      {
        repositories: [REPO],
        visibleHostIds,
        fleetScope: visibleHostIds.length ? "all" : "none",
      } as unknown as ViewerAccess,
      [String(REPO_ID)],
      scratch.clock.now(),
    )
    .items.filter((item) => item.workId === workId);

/** Claim the work, and hand in its result. */
async function heldBy(on: Line) {
  const { hub, scratch } = on;
  const lease = await on.next();
  const [host] = hub.hub.enrollments();
  assert(lease && host);
  expect(
    await hub.hub.recordWorkResult({
      id: "proposed",
      hostId: host.hostId,
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      verifiedHosts: [host.hostId],
      result: {
        ...lease,
        idempotencyKey: "proposed",
        resultKind: "proposal",
        outcome: "proposed",
        completedAtMs: scratch.clock.now(),
      },
    } as unknown as Result),
  ).toMatchObject({ ok: true });
  return { host, lease };
}

const attemptOf = ({ hub, workId }: Line) =>
  hub.hub.workItem(workId, [String(REPO_ID)])?.attempt;

/** Let the host stay away until the card comes, and return it. */
function stayAway(on: Line) {
  const now = attemptOf(on);
  assert(now);
  on.scratch.advance(
    now.leaseExpiresAtMs + RESULT_AWAY_MS - 1 - on.scratch.clock.now(),
  );
  expect(cardsOf(on)).toEqual([]);
  on.scratch.advance(1);
  const [card, ...more] = cardsOf(on);
  expect(more).toEqual([]);
  assert(card);
  expect(card.inboxId).toBe(`away:${on.workId}:1`);
  return card;
}

const LINES: Readonly<Record<string, () => Promise<Line>>> = {
  pickup: issueLine,
  "repair round": () => pullLine("offerRound"),
  "follow-up": () => pullLine("offerFollowup"),
};

test.each(Object.entries(LINES))(
  "%s: an unpublished result reaches a person while its host is away",
  async (_, open) => {
    await using on = await open();
    const { hub, scratch, workId } = on;
    const { host, lease } = await heldBy(on);
    const first = stayAway(on);

    // However long it stays away, nothing starts in its place.
    scratch.advance(24 * 60 * MINUTE);
    expect(await hub.hub.lapseAttempts()).toMatchObject({ value: [] });
    expect(await on.next()).toBeUndefined();
    expect(cardsOf(on)).toEqual([first]);

    const renewed = await hub.hub.renewLeases({
      hostId: host.hostId,
      boot: host.boot,
      grantRevision: host.grantRevision,
      authorityGeneration: 1,
      leases: [lease],
      nowMs: scratch.clock.now(),
    });
    expect(renewed).toMatchObject({ ok: true, value: [{ status: "renewed" }] });
    expect(cardsOf(on)).toEqual([]);

    // A second absence is a new occurrence of the same card.
    expect(stayAway(on).occurrenceId).not.toBe(first.occurrenceId);

    expect(
      await hub.hub.recordWorkControl({
        requestId: "stop-away",
        revision: 1,
        target: workId,
        action: "stop",
        actor: "operator",
      }),
    ).toMatchObject({ ok: true });
    expect(cardsOf(on)).toEqual([]);
    await hub.hub.lapseAttempts();
    expect(attemptOf(on)).toMatchObject({ terminal: "released:stopped" });
    expect(await on.next()).toBeUndefined();
  },
  60_000,
);

test("the card leaves when the host publishes the result", async () => {
  await using on = await pullLine("offerRound");
  const { lease } = await heldBy(on);
  const card = stayAway(on);
  expect(await on.complete(lease)).toMatchObject({ ok: true });
  expect(cardsOf(on).map(({ inboxId }) => inboxId)).not.toContain(card.inboxId);
});

test("the card leaves when the pull request is closed at its source", async () => {
  await using on = await pullLine("offerRound");
  await heldBy(on);
  stayAway(on);
  await on.read({ more: { state: "CLOSED" } });
  expect(attemptOf(on)?.terminal).toBeNull();
  expect(cardsOf(on)).toEqual([]);
});

test("the Hub itself ends an attempt whose pull request is open, so it has no card", async () => {
  await using on = await issueLine();
  await heldBy(on);
  stayAway(on);
  storeWork(on.hub, (db) =>
    db.run(
      `INSERT INTO effect VALUES ('work','opened',?,1,?,'forge.write',?,'digest',1,
        'confirmed-applied',?,1)`,
      [
        on.workId,
        "3".repeat(32),
        JSON.stringify({ action: "pr-open", repo: REPO }),
        JSON.stringify({ appliedProof: { forgeRecordId: "7" } }),
      ],
    ),
  );
  expect(attemptOf(on)?.publication?.state).toBe("opened");
  expect(cardsOf(on)).toEqual([]);
  // Its row does not say that the result is missing either.
  const work = on.hub.hub.workItem(on.workId, [String(REPO_ID)]);
  assert(work);
  const said = (hostVisible: boolean) =>
    attemptText(work, on.scratch.clock.now(), hostVisible).join(" ");
  expect(said(true)).toMatch(
    /^The lease of attempt 1 ended at .* after it opened pull request #7\./,
  );
  expect(said(false)).toStartWith(
    "The lease of attempt 1 ended, and the attempt is still open.",
  );

  expect(await on.hub.hub.lapseAttempts()).toMatchObject({
    value: [{ workId: on.workId, givenBack: false, targetsFreed: true }],
  });
  const ended = on.hub.hub.workItem(on.workId, [String(REPO_ID)]);
  assert(ended);
  expect(ended.attempt?.terminal).toBe("published");
  expect(attemptText(ended, on.scratch.clock.now(), true).join(" ")).toContain(
    "Attempt 1 opened draft pull request #7.",
  );
  expect(attemptText(ended, on.scratch.clock.now(), false).join(" ")).toBe(
    "Attempt 1 ended.",
  );
  expect(await on.next()).toBeUndefined();
});

test("a write of unknown outcome beside an open pull request reaches a person who may see its machine", async () => {
  await using on = await issueLine();
  const { host } = await heldBy(on);
  storeWork(on.hub, (db) => {
    const store = (id: string, action: string, status: string, proof: object) =>
      db.run(
        `INSERT INTO effect VALUES ('work',?,?,1,?,'forge.write',?,'digest',1,?,?,1)`,
        [
          id,
          on.workId,
          id.padEnd(32, "0"),
          JSON.stringify({ action, repo: REPO }),
          status,
          JSON.stringify(proof),
        ],
      );
    const applied = { appliedProof: { forgeRecordId: "7" } };
    store("a1", "pr-open", "confirmed-applied", applied);
    store("a2", "comment", "possibly-sent", {});
  });
  const now = attemptOf(on);
  assert(now);
  const seen = () => cardsOf(on, [host.hostId]);
  on.scratch.advance(
    now.leaseExpiresAtMs + RESULT_AWAY_MS - 1 - on.scratch.clock.now(),
  );
  expect(seen()).toEqual([]);
  on.scratch.advance(1);
  const [card, ...more] = seen();
  expect(more).toEqual([]);
  assert(card);
  expect(card.summary).toStartWith(
    "Machine away with a write of unknown outcome: ",
  );
  expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
  expect(seen()).toEqual([card]);
  // One who may not see the machine is not told of its write.
  expect(cardsOf(on)).toEqual([]);
  // Closing the issue settles neither the write nor the attempt.
  await on.change(12, { state: "CLOSED" });
  expect(on.hub.hub.workItem(on.workId, [String(REPO_ID)])?.item.state).toBe(
    "closed",
  );
  expect(seen().map(({ inboxId }) => inboxId)).toEqual([card.inboxId]);

  // Its host never returns, so the owner revokes it and decides the write.
  expect(
    await on.hub.hub.revokeHost({ hostId: host.hostId }, "decommission"),
  ).toMatchObject({ ok: true });
  expect(on.hub.hub.escalatedEffects()).toEqual(["a2"]);
  storeWork(on.hub, (db) =>
    db.run(
      "UPDATE effect SET status='operator-resolved' WHERE reservation='a2'",
    ),
  );
  expect(await on.hub.hub.lapseAttempts()).toMatchObject({
    value: [{ workId: on.workId }],
  });
  expect(attemptOf(on)?.terminal).toBe("published");
  expect(seen().map(({ inboxId }) => inboxId)).not.toContain(card.inboxId);
});

test("an attempt without a result has no card, however late the Hub ends it", async () => {
  await using on = await pullLine("offerRound");
  assert(await on.next());
  const running = attemptOf(on);
  assert(running);
  on.scratch.advance(
    running.leaseExpiresAtMs + RESULT_AWAY_MS - on.scratch.clock.now(),
  );
  expect(attemptOf(on)?.terminal).toBeNull();
  expect(cardsOf(on)).toEqual([]);
});
