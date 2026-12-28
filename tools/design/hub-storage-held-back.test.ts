// Scope: what holds a repair round back for an hour stands in the row of its
// pull request, with since when and who can end it, for each reason there is.
// SQLite and PostgreSQL say the same.
import { expect, test } from "bun:test";
import { configuredReviewer } from "../../packages/hub/src/core/reviewer-health.ts";
import type { HeldReason } from "../../packages/hub/src/storage/held-back.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  BASE_1,
  checkNode,
  HEAD,
  MINUTE,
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
import {
  type On,
  type Read,
  HOUR,
  BETWEEN,
  CLEAN,
  TO_ANSWER,
  OLDER_CONFLICT,
  RED,
  head,
  minuteOf,
  reasonOf,
  begin,
  finish,
  giveBack,
  roundsAt,
  control,
} from "./hub-storage-held-back-fixture.ts";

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
