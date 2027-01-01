// Scope: what holds a repair round back for an hour stands in the row of its
// pull request, with since when and who can end it, for waits on machines, Hub
// work, GitHub reads, reviewers and checks. Stopped rounds, holds and base
// changes live in `hub-storage-held-back-stops.test.ts`. SQLite and PostgreSQL
// say the same.
import { expect, test } from "bun:test";
import { configuredReviewer } from "../../packages/hub/src/core/reviewer-health.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  begin,
  CLEAN,
  checkHeldBackHour,
  finish,
  type HeldBackCase,
  head,
  OLDER_CONFLICT,
  RED,
  TO_ANSWER,
  type WaitHeldReason,
} from "./hub-storage-held-back-fixture.ts";
import {
  BASE_1,
  checkNode,
  MINUTE,
  REVIEWER_POLICY,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import {
  approvedBy,
  pull,
  pullRead,
  readCommit,
} from "./hub-storage-read-fixture.ts";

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

/** Waiting reasons; paired with `hub-storage-held-back-stops.test.ts`, any
 * `HeldReason` without a case does not compile. */
const CASES: Readonly<Record<WaitHeldReason, HeldBackCase>> = {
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
};

test.each(Object.entries(CASES))(
  "what holds a round back for an hour says so in the row: %s",
  (reason, item) => checkHeldBackHour(reason as WaitHeldReason, item),
);
