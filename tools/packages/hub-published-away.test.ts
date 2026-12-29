// Scope: an attempt whose machine left for good after its pull request opened
// and before it reported the end: what the open attempt holds back, and how
// the Hub ends it once its lease has been over for an hour.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  LAPSE_GRACE_MS,
  RESULT_AWAY_MS,
} from "../../packages/hub/src/storage/lapse.ts";
import { grantRetrySlot } from "../../packages/hub/src/storage/retry.ts";
import { launch, push, pushed } from "./hub-effects-fixture.ts";
import { FORGE, HEAD, REPO_ID } from "./hub-intake-fixture.ts";
import {
  checked,
  digest,
  ISSUE,
  pullOnHub,
  REPO,
  ROUND,
} from "./hub-rounds-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

const REPOSITORIES = [String(REPO_ID)];
const RED = checked("FAILURE");
const SLOW = 60_000;

/** The attempt on the issue opened its pull request, and says no more. */
const leftOpen = () => pullOnHub(ISSUE, true, false);
type On = Awaited<ReturnType<typeof pullOnHub>>;
type Lease = On["lease"];

/** The attempt as it is stored: this fixture's issue has no source item. */
function attemptOf({ hub }: On, workId = ISSUE) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db
    .query<
      { number: number; terminal: string | null; leaseExpiresAtMs: number },
      [string]
    >(
      `SELECT attempt_no AS number,terminal,expires_ms AS leaseExpiresAtMs
        FROM attempt WHERE work_id=? ORDER BY attempt_no DESC LIMIT 1`,
    )
    .get(workId);
}

/** What the attempt keeps from going on, asked of the Hub that runs now. */
function heldBack({ hub, scratch, enrollment }: On) {
  const store = hub.hub;
  return {
    rounds: store.roundsToOffer(FORGE, String(REPO_ID)),
    decision: store.workItem(ROUND, REPOSITORIES)?.repair?.decision,
    onHost: store
      .hostCapacityFacts(enrollment.hostId, scratch.clock.now())
      .attempts.map(({ work_id }) => work_id),
  };
}

/** Why a person's request for another try is refused. */
function retryRefusal({ hub, scratch }: On) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  db.run("PRAGMA query_only=1");
  const asked = grantRetrySlot(
    drizzle({ client: db }),
    ISSUE,
    { attempt: 1 },
    { isPerson: true, nowMs: scratch.clock.now() },
  );
  return asked && "code" in asked ? asked.code : undefined;
}

const cardsOf = ({ hub, scratch }: On, workId: string) =>
  createInboxItems({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
  })
    .items(
      {
        repositories: [REPO],
        visibleHostIds: [],
        fleetScope: "none",
      } as unknown as ViewerAccess,
      REPOSITORIES,
      scratch.clock.now(),
    )
    .items.filter((item) => item.workId === workId);

/** Let the lease of the attempt be over for this long. */
function away(on: On, ms: number, workId = ISSUE) {
  const attempt = attemptOf(on, workId);
  assert(attempt);
  on.scratch.advance(attempt.leaseExpiresAtMs + ms - on.scratch.clock.now());
}

const report = (on: On, lease: Lease) =>
  on.hub.hub.recordWorkResult({
    id: "late",
    hostId: on.enrollment.hostId,
    authorityGeneration: 1,
    nowMs: on.scratch.clock.now(),
    result: {
      workId: lease.workId,
      attempt: lease.attempt,
      leaseId: lease.leaseId,
      evidenceRevision: lease.evidenceRevision,
      idempotencyKey: "late",
      resultKind: "terminal",
      outcome: "completed",
      summary: `Opened the draft pull request ${REPO}#7`,
      completedAtMs: on.scratch.clock.now(),
    },
  } as Parameters<RecoveredHubStorage["recordWorkResult"]>[0]);

/** The pull request waits for this work's open attempt. */
const heldBy = (workId: string) => ({
  rounds: [],
  decision: { kind: "wait", reason: "working" } as const,
  onHost: [workId],
});

test(
  "it holds back the repair rounds, the host's slot and the next try for an hour, and then ends",
  async () => {
    await using on = await leftOpen();
    away(on, RESULT_AWAY_MS - 10_000);
    await on.read({}, RED);
    expect(heldBack(on)).toEqual(heldBy(ISSUE));
    expect(retryRefusal(on)).toBe("already-claimed");
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });

    await on.hub.restart();
    expect(heldBack(on)).toEqual(heldBy(ISSUE));
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });

    away(on, RESULT_AWAY_MS);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({
      value: [
        {
          workId: ISSUE,
          attempt: 1,
          hostId: on.enrollment.hostId,
          givenBack: false,
          targetsFreed: true,
        },
      ],
    });
    expect(attemptOf(on)?.terminal).toBe("published");
    expect(heldBack(on)).toMatchObject({
      rounds: [ROUND],
      decision: { kind: "round" },
      onHost: [],
    });
    // The pull request is open, so the issue itself gets no second one.
    expect(retryRefusal(on)).toBe("already-published");
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
  },
  SLOW,
);

test(
  "the pull request then gets its repair round as any other",
  async () => {
    await using on = await leftOpen();
    away(on, RESULT_AWAY_MS);
    await on.hub.hub.lapseAttempts();
    await on.read({}, RED);
    expect(await on.offer()).toMatchObject({ ok: true });
    expect(await on.claim()).toMatchObject({ workId: ROUND, attempt: 1 });
  },
  SLOW,
);

test(
  "a machine that comes back later writes nothing and reopens nothing",
  async () => {
    await using on = await leftOpen();
    away(on, RESULT_AWAY_MS);
    await on.hub.hub.lapseAttempts();
    expect(await on.renew(on.lease)).toMatchObject({
      status: "attempt-closed",
    });
    let sent = 0;
    const again = await on.ledger.perform(
      on.lease,
      { ...push, target: { ...push.target, repo: REPO, branch: "again" } },
      async () => {
        sent += 1;
        return { applied: pushed };
      },
    );
    expect(again.state).not.toBe("applied");
    expect(sent).toBe(0);
    expect(await report(on, on.lease)).toMatchObject({
      ok: true,
      value: { attemptClosed: true },
    });
    expect(await on.end(on.lease)).toMatchObject({
      ok: true,
      value: { exclusivityStillHeld: false },
    });
    expect(attemptOf(on)).toMatchObject({ number: 1, terminal: "published" });
  },
  SLOW,
);

/** Another write of the attempt, beside its pull request. */
const storeEffect = (
  on: On,
  kind: string,
  status: string,
  target: object = {},
) =>
  storeWork(on.hub, (db) =>
    db.run(
      `INSERT INTO effect VALUES ('work','other',?,1,?,?,?,'digest',1,?,'{}',1)`,
      [ISSUE, "3".repeat(32), kind, JSON.stringify(target), status],
    ),
  );

test.each(["possibly-sent", "escalated"])(
  "a write that is %s keeps the attempt open until its outcome is known",
  async (status) => {
    await using on = await leftOpen();
    storeEffect(on, "tracker.write", status, { action: "comment" });
    away(on, 24 * RESULT_AWAY_MS);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
    expect(attemptOf(on)?.terminal).toBeNull();
    storeWork(on.hub, (db) =>
      db.run(
        "UPDATE effect SET status='confirmed-applied' WHERE reservation='other'",
      ),
    );
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({
      value: [{ workId: ISSUE }],
    });
  },
  SLOW,
);

test(
  "a pull request whose opening is unknown, or did not happen, does not end the attempt",
  async () => {
    await using on = await pullOnHub(ISSUE, false, false);
    away(on, 24 * RESULT_AWAY_MS);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
    storeWork(on.hub, (db) =>
      db.run(
        "UPDATE effect SET status='confirmed-absent' WHERE effect_kind='forge.write'",
      ),
    );
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
    expect(attemptOf(on)?.terminal).toBeNull();
  },
  SLOW,
);

test(
  "a launch that its host never settled holds no repair round back",
  async () => {
    await using on = await leftOpen();
    storeEffect(on, "launch", "possibly-started", launch.target);
    away(on, RESULT_AWAY_MS);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({
      value: [{ workId: ISSUE, targetsFreed: true }],
    });
    await on.read({}, RED);
    expect(heldBack(on).rounds).toEqual([ROUND]);
  },
  SLOW,
);

test(
  "a machine that renews its lease within the hour keeps the attempt",
  async () => {
    await using on = await leftOpen();
    away(on, RESULT_AWAY_MS - 1);
    expect(await on.renew(on.lease)).toMatchObject({ status: "renewed" });
    on.scratch.advance(LAPSE_GRACE_MS);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
    expect(attemptOf(on)?.terminal).toBeNull();
  },
  SLOW,
);

test(
  "a repair round that pushed holds the next one back, and a person has one card",
  async () => {
    await using on = await pullOnHub();
    await on.read({}, RED);
    expect(await on.offer()).toMatchObject({ ok: true });
    const lease = await on.claim();
    assert(typeof lease === "object", String(lease));
    storeWork(on.hub, (db) => {
      db.run(
        "UPDATE attempt SET patch_digest=?,proposal='{}' WHERE work_id=?",
        [digest, ROUND],
      );
      db.run(
        `INSERT INTO effect VALUES ('work','round-push',?,?,?,'git.push',?,'digest',1,
          'confirmed-applied',?,1)`,
        [
          ROUND,
          lease.attempt,
          "4".repeat(32),
          JSON.stringify({ repo: REPO, expectedHeadSha: HEAD }),
          JSON.stringify({ appliedProof: pushed }),
        ],
      );
    });
    away(on, RESULT_AWAY_MS, ROUND);
    for (const isRestarted of [false, true]) {
      if (isRestarted) await on.hub.restart();
      else await on.read({}, RED);
      expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
      expect(heldBack(on)).toEqual(heldBy(ROUND));
      expect(cardsOf(on, ROUND)).toEqual([
        expect.objectContaining({ inboxId: `away:${ROUND}:1` }),
      ]);
    }
  },
  SLOW,
);
