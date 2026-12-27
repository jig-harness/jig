// Scope: what holds a repair round back for an hour stands in the row of its
// pull request, with since when and who can end it, for each reason there is;
// and what a row says of the one more round that a person asked for. SQLite and
// PostgreSQL say the same.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import { workRows } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import { configuredReviewer } from "../../packages/hub/src/core/reviewer-health.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { UNREAD_PROVIDER_POLICY } from "../../packages/hub/src/intake/github-provider-policy.ts";
import {
  HOSTS_OUTDATED,
  NO_ALLOWED_RUNNER,
} from "../../packages/hub/src/program/host-choice.ts";
import type { HeldReason } from "../../packages/hub/src/storage/held-back.ts";
import { keepWorkProviderRefusal } from "../../packages/hub/src/storage/provider-refusal.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  BASE_1,
  checkNode,
  HEAD,
  MINUTE,
  openThread,
  REPO,
  REVIEWER_POLICY,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import {
  approvedBy,
  pull,
  pullRead,
  readCommit,
} from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

type On = Awaited<ReturnType<typeof setupPull>>;
type Read = Parameters<On["ingest"]>;
const HOUR = 60 * MINUTE;
/** The Hub reads the pull request again before the last read lapses. */
const BETWEEN = 100_000;
const CLEAN = { comparedBase: BASE_1 };
const TO_ANSWER = { ...CLEAN, threads: [openThread()] };
/** GitHub found a conflict with a base commit that is no longer the newest. */
const OLDER_CONFLICT = { mergeable: "CONFLICTING" } as const;
const UNKNOWN = { ...TO_ANSWER, mergeable: null };
const RED = { ...CLEAN, checks: [checkNode("FAILURE")] };
const head = (index: number) => `${index}`.repeat(40);
const minuteOf = (atMs: number) =>
  `${new Date(atMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const reader = (visibleHostIds: readonly string[] = []) =>
  ({
    repositories: [REPO],
    visibleHostIds,
    fleetScope: "all",
    capabilities: ["work.read"],
    grants: [{ repositories: [REPO], capabilities: ["work.read"] }],
  }) as unknown as ViewerAccess;

/** What the row of the pull request says to somebody who may see no machine. */
function reasonOf(on: On, access = reader()): string {
  const work = on.work();
  assert(work);
  const row = workRows({
    storage: on.hub(),
    repositories: [{ repositoryId: "repository", repoId: REPO }],
  }).rowOf(work, access, on.now());
  expect(row?.reason?.length ?? 0).toBeLessThanOrEqual(256);
  return row?.reason ?? "";
}

/** What the one card about the pull request says. */
function cardOf(on: On): string | undefined {
  const [card, ...others] = createInboxItems({
    storage: on.hub(),
    repositories: [{ repositoryId: "repository", repoId: REPO }],
  })
    .items(reader(), ["repository"], on.now())
    .items.filter(({ workId }) => workId === WORK);
  expect(others).toEqual([]);
  return card?.summary;
}

function evidenceOf(f: Fixture): number {
  const order = f.db
    .query<{ evidence: number }, [string]>(
      "SELECT evidence_rev AS evidence FROM work_order WHERE work_id=?",
    )
    .get(WORK);
  assert(order, "expected work order");
  return Number(order.evidence);
}

/** A machine takes the round that is due. */
async function begin(on: On) {
  expect(await on.offer()).toMatchObject(accepted);
  expect(await on.claim()).toMatchObject(accepted);
  return on.attemptCount();
}

async function finish(f: Fixture, on: On, attempt: number, found: object = {}) {
  expect(
    await on.hub().recordWorkResult({
      hostId: runner.hostId,
      authorityGeneration: 1,
      nowMs: on.now(),
      id: `end-${attempt}`,
      result: {
        idempotencyKey: `end-${attempt}`,
        workId: WORK,
        attempt,
        leaseId: `round-lease-${attempt}`,
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: evidenceOf(f),
        completedAtMs: on.now(),
        ...found,
      },
    }),
  ).toMatchObject(accepted);
}

async function giveBack(
  on: On,
  attempt: number,
  reason: "source-ineligible" | "refused-before-launch",
) {
  expect(
    await on.hub().releaseLease({
      hostId: runner.hostId,
      workId: WORK,
      attempt,
      leaseId: `round-lease-${attempt}`,
      authorityGeneration: 1,
      reason,
      nowMs: on.now(),
      id: `back-${attempt}`,
    }),
  ).toMatchObject({ ok: true });
}

/** Rounds that end without a push, each of them at the next of these heads. */
async function roundsAt(f: Fixture, on: On, heads: readonly string[]) {
  for (const at of heads) {
    on.advance(MINUTE);
    await on.ingest({ ...TO_ANSWER, head: at });
    await finish(f, on, await begin(on));
  }
  on.advance(MINUTE);
}

const control = async (on: On, action: "hold" | "stop") =>
  expect(
    await on.hub().recordWorkControl({
      requestId: `${action}-7`,
      target: WORK,
      action,
      actor: "owner",
      revision: 1,
    }),
  ).toMatchObject({ ok: true });

/** The Hub reads the pull request again and again for this long. */
async function readFor(on: On, ms: number, ...read: Read) {
  for (let left = ms; left > 0; left -= BETWEEN) {
    on.advance(Math.min(left, BETWEEN));
    await on.ingest(...read);
  }
}

const releaseAll = (f: Fixture) =>
  f.db
    .query(
      "UPDATE control_request SET disposition='superseded' WHERE action IN ('hold','stop')",
    )
    .run();

interface Case {
  /** What brings the pull request there. */
  readonly start?: (f: Fixture, on: On) => Promise<unknown>;
  /** What each read shows from then on. */
  readonly read: Read;
  /** What the row says beside the time: the reason, and who can end it how. */
  readonly says: readonly string[];
}

const baseRed = {
  baseChecks: [
    {
      kind: "CheckRun" as const,
      name: "gates",
      app: "github-actions",
      startedAtMs: 1,
      status: "failed" as const,
    },
  ],
};
const reviewing = checkNode("PENDING", "AI review", "reviewer", 13);

/** Each reason there is: one without a case here does not compile. */
const CASES: Readonly<Record<HeldReason, Case>> = {
  due: {
    read: [TO_ANSWER],
    says: ["A repair round is due", "whoever runs the machines has to free"],
  },
  "machines-outdated": {
    start: async (_, on) => on.hostLooks(false),
    read: [OLDER_CONFLICT],
    says: ["Every machine has needed an update", "whoever runs one has to"],
  },
  working: {
    start: async (_, on) => {
      await on.ingest(TO_ANSWER);
      await begin(on);
    },
    read: [TO_ANSWER],
    says: ["Another attempt has held", "a person can stop it in Work"],
  },
  unsettled: {
    start: async (f, on) => {
      await on.ingest(TO_ANSWER);
      await finish(f, on, await begin(on));
      f.db
        .query(
          `INSERT INTO effect (p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
           SELECT p,'r-1',work_id,attempt_no,'${"b".repeat(32)}','forge.write','{}','d',0,'possibly-sent','{}',1 FROM attempt WHERE work_id=?`,
        )
        .run(WORK);
      on.advance(MINUTE);
    },
    read: [TO_ANSWER],
    says: ["to learn how a write ended", "a person is asked"],
  },
  "earlier-line": {
    read: [
      { ...TO_ANSWER, labels: ["jig:drive"] },
      "dispatch:\n  labels:\n    enabled: true",
    ],
    says: ["An earlier Jig release", "whoever runs it has to end its work"],
  },
  evidence: {
    read: [{ ...TO_ANSWER, mergeable: null }],
    says: ["for full evidence from GitHub", "Jig keeps asking by itself"],
  },
  checks: {
    read: [{ ...TO_ANSWER, checks: [checkNode("PENDING")] }],
    says: ["this commit’s checks", "a person can rerun them on GitHub"],
  },
  reviewer: {
    read: [
      { ...TO_ANSWER, checks: [checkNode("SUCCESS"), reviewing] },
      REVIEWER_POLICY,
    ],
    says: ["this commit’s reviewer", "a person can ask it on GitHub"],
  },
  "reviewer-silent": {
    start: async (f, on) => {
      const readiness = await on.ingest(
        { ...CLEAN, checks: [checkNode("SUCCESS"), reviewing] },
        REVIEWER_POLICY,
      );
      // Another pull request waits for the same reviewer, which went silent.
      const other = { ...pull, target: '["pull",8]' };
      const read = pullRead({
        prNumber: 8,
        observedAtMs: on.now(),
        headSha: head(8),
        baseSha: BASE_1,
        isDraft: false,
        pullLabels: [],
        approvalEvidence: approvedBy([]),
      });
      const pullReadiness = {
        ...readiness,
        managedBase: "main",
        reviewerWitnessComplete: true,
      };
      expect(
        await on.hub().recordTrustedRead(
          readCommit(on.hub().captureSourceTarget(other), [read], {
            pullReadiness,
          }),
        ),
      ).toEqual(accepted);
      const reviewer = configuredReviewer(readiness.policy);
      const health = { ...reviewer, base: "main", silentSinceMs: on.now() };
      f.db
        .query(
          `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
           VALUES (?,'reviewer-health','managed-base',900,'managed-base',?,?)`,
        )
        .run(
          pull.partition,
          on.now(),
          JSON.stringify({ version: 1, policyObservedAtMs: 0, health }),
        );
    },
    read: [
      {
        ...TO_ANSWER,
        checks: [
          checkNode("SUCCESS"),
          checkNode("SUCCESS", "AI review", "reviewer", 13),
        ],
      },
      REVIEWER_POLICY,
    ],
    says: ["for the reviewer to report", "whoever runs it must repair it"],
  },
  "base-red": {
    read: [RED, undefined, baseRed],
    says: ["also fails on the base branch", "somebody has to repair the base"],
  },
  "unrelated-check": {
    start: async (f, on) => {
      await on.ingest(RED);
      await finish(f, on, await begin(on));
      f.db
        .query("UPDATE attempt SET proposal=? WHERE work_id=?")
        .run('{"version":1,"unrelatedChecks":["gates"]}', WORK);
      on.advance(MINUTE);
    },
    read: [RED],
    says: ["outside this change", "a person can run it again or push"],
  },
  "comparison-refused": {
    start: async (f, on) => {
      await on.ingest(TO_ANSWER);
      const attempt = await begin(on);
      await finish(f, on, attempt, { roundComparisonMoved: true });
      on.advance(MINUTE);
    },
    read: [TO_ANSWER],
    says: ["refused this head and base as moved", "for a person to push"],
  },
  "conflict-gone": {
    start: async (f, on) => {
      on.hostLooks(true);
      await on.ingest({ ...CLEAN, mergeable: "CONFLICTING" });
      await finish(f, on, await begin(on), { roundConflictGone: true });
      on.advance(MINUTE);
    },
    read: [{ ...CLEAN, mergeable: "CONFLICTING" }],
    says: ["a conflict that Jig can’t find", "for a person to push"],
  },
  "round-limit": {
    start: (f, on) => roundsAt(f, on, [2, 3, 4, 5].map(head).concat(HEAD)),
    read: [TO_ANSWER],
    says: ["used its 5 rounds", "a person has to ask for one more or push"],
  },
  "no-progress": {
    start: (f, on) => roundsAt(f, on, [HEAD, HEAD]),
    read: [TO_ANSWER],
    says: ["Two repair rounds left", "a person has to ask for one more"],
  },
  "refused-at-source": {
    start: async (_, on) => {
      for (let time = 0; time < 3; time += 1) {
        on.advance(10 * MINUTE);
        await on.ingest(TO_ANSWER);
        await giveBack(on, await begin(on), "source-ineligible");
      }
      on.advance(10 * MINUTE);
    },
    read: [TO_ANSWER],
    says: ["held or closed on GitHub", "a person has to push a commit"],
  },
  stop: {
    start: (_, on) => control(on, "stop"),
    read: [TO_ANSWER],
    says: ["A stop has held", "a person can release it in Work"],
  },
  hold: {
    start: (_, on) => control(on, "hold"),
    read: [TO_ANSWER],
    says: ["A hold has held", "a person can release it in Work"],
  },
  "hold-label": {
    read: [{ ...TO_ANSWER, labels: ["jig:hold"] }],
    says: ["A hold label has held", "a person can take it off on GitHub"],
  },
  "hold-policy": {
    start: (_, on) =>
      on.hub().recordRepoHoldLabels("repository", null, on.now()),
    read: [TO_ANSWER],
    says: ["Unreadable hold labels", "a person has to repair .config/jig.yaml"],
  },
  "other-base": {
    read: [{ ...TO_ANSWER, baseName: "release" }],
    says: ["The changed base branch has held", "a person can set the old one"],
  },
};

test.each(Object.entries(CASES))(
  "what holds a round back for an hour says so in the row: %s",
  async (reason, { start, read, says }) => {
    using f = recoveryFixture();
    using on = await setupPull(f, CLEAN);
    await start?.(f, on);
    await on.ingest(...read);
    const since = on.now();
    for (let time = 1; time < HOUR / BETWEEN; time += 1) {
      expect(on.work()?.heldBack).toBeUndefined();
      on.advance(BETWEEN);
      await on.ingest(...read);
      if (time === 18) await on.reopen();
    }
    on.advance(BETWEEN - 1);
    expect(on.work()?.heldBack).toBeUndefined();
    expect(reasonOf(on)).not.toContain(minuteOf(since));

    // The hour ends without another read, and an open page learns of it.
    const place = on.hub().feedPosition(on.now());
    expect(on.hub().dashboardDeadline(on.now())).toBeLessThanOrEqual(
      on.now() + 1,
    );
    on.advance(1);
    expect(
      on.hub().feedChanges(place, on.now(), ["repository"])?.work.has(WORK),
    ).toBe(true);
    expect(on.work()?.heldBack).toEqual({
      reason: reason as HeldReason,
      sinceMs: since,
    });
    const said = reasonOf(on);
    for (const words of [minuteOf(since), ...says])
      expect(said).toContain(words);
    expect(said).not.toContain(runner.hostId);

    // Nothing asks for a round any more, so nothing is held back.
    f.db.query("DELETE FROM control_request").run();
    f.db.query("DELETE FROM effect WHERE reservation='r-1'").run();
    await on.hub().recordRepoHoldLabels("repository", ["hold"], on.now());
    f.db
      .query("UPDATE attempt SET terminal='failed' WHERE terminal IS NULL")
      .run();
    on.advance(MINUTE);
    await on.ingest({ ...CLEAN, head: head(9) });
    expect(on.work()?.heldBack).toBeUndefined();
    expect(reasonOf(on)).not.toContain(minuteOf(since));
  },
);

test("another commit or attempt begins the hour again, and a read that lapsed does not", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, TO_ANSWER);
  const readTwice = async (at: string) => {
    await on.ingest({ ...TO_ANSWER, head: at });
    const sinceMs = on.now();
    on.advance(HOUR);
    // The newest read is an hour old by now, and says nothing any more.
    expect(on.work()?.repair?.decision).toMatchObject({ kind: "wait" });
    expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs });
    await on.ingest({ ...TO_ANSWER, head: at });
    expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs });
  };
  await readTwice(HEAD);
  await readTwice(head(2));
  await finish(f, on, await begin(on));
  on.advance(MINUTE);
  await on.ingest({ ...TO_ANSWER, head: head(2) });
  expect(on.work()?.heldBack).toBeUndefined();
});

test("a pull request that asks for no round is not held back by a hold", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  for (let minute = 0; minute <= 60; minute += 5) {
    await on.ingest(CLEAN);
    on.advance(5 * MINUTE);
  }
  // A read that lapsed cannot say whether a round would be due.
  expect(on.work()?.heldBack).toBeUndefined();
  on.advance(HOUR);
  expect(on.work()?.heldBack).toBeUndefined();
});

test("the Inbox names the update too, and a restart before a machine is back keeps the time", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  on.work();
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  const outdated = { reason: "machines-outdated", sinceMs } as const;
  await on.reopen();
  on.advance(1000);
  // No machine has asked this Hub for work yet, so none is known to be old.
  await on.ingest(OLDER_CONFLICT);
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual(outdated);
  expect(cardOf(on)).toContain("Every machine needs an update");

  // The last read lapses, and the older wait for evidence takes nothing over.
  on.advance(HOUR);
  expect(on.work()?.repair?.decision).toMatchObject({
    waitingFor: "evidence",
  });
  expect(on.work()?.heldBack).toEqual(outdated);
});

test("with no machine the row and the card of a conflict with an older base ask for one, until an old one is there for an hour", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  await readFor(on, HOUR, OLDER_CONFLICT);
  expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs });
  expect(reasonOf(on)).toContain("has to free or connect one for it");
  expect(cardOf(on)).toContain("No machine took the repair round that is due");

  on.hostLooks(false);
  await on.ingest(OLDER_CONFLICT);
  const changedMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual({
    reason: "machines-outdated",
    sinceMs: changedMs,
  });
});

test("reads that are recorded together know the machines too", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  on.readTogether();
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual({ reason: "machines-outdated", sinceMs });
});

test("an attempt that runs is the reason also where every machine is too old for the conflict", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await on.ingest(TO_ANSWER);
  await begin(on);
  on.hostLooks(false);
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual({ reason: "working", sinceMs });
});

test("an old machine is not the reason where Jig cannot read the policy", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  on.work();
  const read = [OLDER_CONFLICT, "ci: [broken"] as const;
  await on.ingest(...read);
  const sinceMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    await readFor(on, BETWEEN, ...read);
    on.work();
  }
  expect(on.work()?.heldBack).toEqual({ reason: "evidence", sinceMs });
});

test("a hold says so also where every machine is too old for the round behind it", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  await control(on, "hold");
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  await readFor(on, HOUR, OLDER_CONFLICT);
  expect(on.work()?.heldBack).toEqual({ reason: "hold", sinceMs });
});

test.each([NO_ALLOWED_RUNNER, HOSTS_OUTDATED, UNREAD_PROVIDER_POLICY])(
  "a known cause stands with the time and without another advice: %s",
  async (cause) => {
    using f = recoveryFixture();
    using on = await setupPull(f, CLEAN);
    await on.ingest(TO_ANSWER);
    const since = minuteOf(on.now());
    await keepWorkProviderRefusal(on.hub(), WORK, cause);
    expect(reasonOf(on)).toContain(cause);
    await readFor(on, HOUR, TO_ANSWER);
    await keepWorkProviderRefusal(on.hub(), WORK, cause);
    const said = reasonOf(on);
    expect(said).toContain(`${cause} Repairs have waited since ${since}.`);
    expect(said.split(cause)).toHaveLength(2);
    expect(said).not.toContain("free or connect");
  },
);

test("a reason goes on over a gap in the reads for an hour and no longer", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await on.ingest(TO_ANSWER);
  const dueMs = on.now();
  on.advance(MINUTE);
  await on.ingest(UNKNOWN);
  const unknownMs = on.now();
  await readFor(on, HOUR - MINUTE, UNKNOWN);
  expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs: dueMs });
  await readFor(on, MINUTE, UNKNOWN);
  expect(on.work()?.heldBack).toEqual({
    reason: "evidence",
    sinceMs: unknownMs,
  });
});

test("a read that lapsed does not carry a hold on that somebody released", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  await on.ingest(TO_ANSWER);
  const sinceMs = on.now();
  await readFor(on, HOUR, TO_ANSWER);
  expect(on.work()?.heldBack).toEqual({ reason: "hold", sinceMs });
  releaseAll(f);
  on.advance(HOUR);
  expect(on.work()?.repair?.decision).toMatchObject({ reason: "evidence" });
  expect(on.work()?.heldBack).toBeUndefined();
});

test("a hold is not recorded while no read says whether a round is due", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  await on.ingest(UNKNOWN);
  await readFor(on, HOUR + MINUTE, UNKNOWN);
  expect(on.work()?.heldBack).toBeUndefined();
});

test("a stop is named before a hold", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  await control(on, "stop");
  await on.ingest(TO_ANSWER);
  const sinceMs = on.now();
  await readFor(on, HOUR, TO_ANSWER);
  expect(on.work()?.heldBack).toEqual({ reason: "stop", sinceMs });
});

/** A person asks for one more round, as the button on the card does. */
async function askOneMore(on: On, key = "one") {
  const named = on.work()?.repair?.oneMoreRound;
  assert(named, "expected the offer of one more round");
  await on.hub().decideViewerWork(`ask-${key}`, (rows) => ({
    value: rows.record({
      action: "retry",
      principalId: "owner",
      principalKind: "human",
      key,
      payloadDigest: key,
      requestId: key,
      requestRevision: 1,
      workId: WORK,
      repoId: REPO,
      attempt: on.attemptCount(),
      arguments: { expectedInboxId: named },
      reason: null,
      outcome: {},
    }),
    keep: true,
  }));
  return minuteOf(on.now());
}

/** A pull request whose rounds stopped, and the request for one more. */
async function asked(f: Fixture) {
  const on = await setupPull(f, CLEAN);
  await roundsAt(f, on, [HEAD, HEAD]);
  await on.ingest(TO_ANSWER);
  on.advance(MINUTE);
  const place = on.hub().feedPosition(on.now());
  const at = await askOneMore(on);
  // Another page of another person learns of it at once.
  expect(
    on.hub().feedChanges(place, on.now(), ["repository"])?.work.has(WORK),
  ).toBe(true);
  const says = (words: string) =>
    expect(reasonOf(on)).toContain(
      `One more round, asked for at ${at}, ${words}.`,
    );
  says("waits until Jig has read the pull request from GitHub again");
  on.advance(1000);
  return { on, says };
}

test("a row says of one more round what it waits for, that it started and that it ended", async () => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await on.ingest(TO_ANSWER);
  says("waits for a machine to take it");
  await on.reopen();
  says("waits for a machine to take it");
  const attempt = await begin(on);
  says("has started");
  expect(on.hub().roundsToOffer("forge", "repository")).toEqual([]);
  await finish(f, on, attempt);
  // Also when it ended before anybody looked, and after a restart.
  await on.reopen();
  says("has started and ended");
  on.advance(MINUTE);
  await on.ingest(TO_ANSWER);
  says("has started and ended");
  expect(on.work()?.repair?.decision).toEqual({
    kind: "person",
    reason: "no-progress",
  });
  on.advance(24 * HOUR);
  expect(reasonOf(on)).not.toContain("One more round");
});

test("a round that a machine gave back before its start has not started", async () => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await on.ingest(TO_ANSWER);
  const attempt = await begin(on);
  on.advance(1000);
  await giveBack(on, attempt, "refused-before-launch");
  on.advance(MINUTE);
  await on.ingest(TO_ANSWER);
  says("waits for a machine to take it");
});

test.each<[string, string, (on: On) => Promise<unknown>]>([
  [
    "a new commit",
    "did not start, because a new commit came first",
    (on) => on.ingest({ ...TO_ANSWER, head: head(2) }),
  ],
  [
    "nothing left to repair",
    "is not needed: Jig read the pull request again and found nothing to repair",
    (on) => on.ingest(CLEAN),
  ],
  [
    "checks that run again",
    "has not started yet",
    (on) => on.ingest({ ...TO_ANSWER, checks: [checkNode("PENDING")] }),
  ],
  [
    "a hold",
    "waits until what holds the pull request is lifted",
    (on) => control(on, "hold"),
  ],
  [
    "a stop",
    "did not start, because a stop came first",
    (on) => control(on, "stop"),
  ],
])("a row says what came before one more round: %s", async (_, words, come) => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await come(on);
  says(words);
  await on.reopen();
  says(words);
});

test.each<[string, (on: On) => Promise<unknown>]>([
  [
    "three machines gave the round back before its start",
    async (on) => {
      await on.ingest(TO_ANSWER);
      for (let time = 0; time < 3; time += 1) {
        const attempt = await begin(on);
        on.advance(1000);
        await giveBack(on, attempt, "refused-before-launch");
        on.advance(MINUTE);
        await on.ingest(TO_ANSWER);
      }
    },
  ],
  [
    "another commit came, then the first one again",
    async (on) => {
      await on.ingest({ ...TO_ANSWER, head: head(2) });
      on.advance(MINUTE);
      await on.ingest(TO_ANSWER);
    },
  ],
  [
    "the pull request was closed and opened again",
    async (on) => {
      await on.ingest({ ...TO_ANSWER, state: "CLOSED" });
      on.advance(MINUTE);
      await on.ingest(TO_ANSWER);
    },
  ],
])("a request that ended without a round says so: %s", async (_, end) => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await end(on);
  says("ended without a start; a person can ask again");
  expect(on.hub().roundsToOffer("forge", "repository")).toEqual([]);
  await on.reopen();
  says("ended without a start; a person can ask again");

  // Behind a hold nobody can ask, and lifting it starts nothing either.
  await control(on, "hold");
  says("ended without a start");
  releaseAll(f);
  on.advance(MINUTE);
  await on.ingest(TO_ANSWER);
  const again = await askOneMore(on, "two");
  expect(reasonOf(on)).toContain(
    `One more round, asked for at ${again}, waits until Jig has read`,
  );
});
