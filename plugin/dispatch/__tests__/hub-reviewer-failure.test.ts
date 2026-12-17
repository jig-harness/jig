/**
 * dispatch: an enrolled tick checks `review_object` reviewer-failure recovery
 * from the hub's copy (`hub-pull-reads.ts` `servedCheckRuns`, `servedReviews`):
 *
 * - With the hub answering, the forge is sent neither `/commits/<sha>/check-runs`
 *   nor `/pulls/7/reviews`, matching the direct tick's re-arm decision.
 * - A hub that stops answering mid-tick falls back to the forge, leaves the
 *   plan identical, and notes it on the receipt.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DriveEvent } from "../../skills/drive-pr/scripts/lib/state/events.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import {
  HEAD_SHA,
  ledgerComment,
  SLUG,
  stoppedLedger,
  TICK_STAGES,
  type World,
} from "./fixtures.ts";
import {
  fromCopy,
  heldCopy,
  publishConfig,
  signedHub,
} from "./hub-copy-fixture.ts";
import {
  closeFixture,
  enroll,
  fixture,
  forgeCalls,
  fullPr,
  making,
  outcome,
  tick,
} from "./hub-world-forge-fixture.ts";
import { account, machineFile } from "./launch-fixtures.ts";

const REVIEWER_APP = "coderabbitai";
const EXIT = DRIVE_EXIT.REVIEWER_FAILED;
const REVIEW_OBJECT_CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
review:
  reviewer_app: ${REVIEWER_APP}
  reviewer_evidence: review_object
dispatch:
  identity: factory-bot
  reviewer_failures_before_escalation: 2
`;
const RECOVERY_FORGE_CALLS = ["/check-runs?", "/pulls/7/reviews?"];

const STOPS: DriveEvent[] = [
  {
    kind: "stop",
    cause: String(EXIT),
    round: 1,
    at: "2026-10-30T21:00:00.000Z",
    reviewerHead: HEAD_SHA,
    reviewerApp: REVIEWER_APP,
  },
  {
    kind: "stop",
    cause: String(EXIT),
    round: 1,
    at: "2026-10-30T22:00:00.000Z",
    reviewerHead: HEAD_SHA,
    reviewerApp: REVIEWER_APP,
  },
];

afterEach(() => closeFixture());

function reviewerFailureWorld(): World {
  const w = fixture();
  w.setConfig(REVIEW_OBJECT_CONFIG);
  publishConfig(w, REVIEW_OBJECT_CONFIG);
  w.setPrs("open", [fullPr(7)]);
  w.setComments(7, [
    ledgerComment(
      701,
      stoppedLedger(7, EXIT, { generation: 5, events: STOPS }),
    ),
  ]);
  writeFileSync(
    join(w.dir, `ci-${HEAD_SHA}.json`),
    JSON.stringify([
      {
        id: 901,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        head_sha: HEAD_SHA,
        details_url: "https://ci.example/901",
        check_suite: { id: 1 },
        app: { slug: REVIEWER_APP },
        output: { title: "Review completed", summary: null },
        started_at: "2026-10-30T22:10:00Z",
        completed_at: "2026-10-30T22:12:00Z",
      },
    ]),
  );
  writeFileSync(
    join(w.dir, "pull-reviews-7.json"),
    JSON.stringify([
      {
        id: 801,
        state: "COMMENTED",
        user: { login: `${REVIEWER_APP}[bot]` },
        commit_id: HEAD_SHA,
        submitted_at: "2026-10-30T22:12:00Z",
        body: "Actionable comments posted: 0",
      },
    ]),
  );
  return w;
}

describe("an enrolled tick's reviewer-failure check runs and reviews", () => {
  it("reads check runs and reviews from the hub's copy with zero forge calls, matching a direct tick", async () => {
    const directWorld = reviewerFailureWorld();
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directReceipt = await tick(directWorld);
    expect(
      making(forgeCalls(directWorld), RECOVERY_FORGE_CALLS).length,
    ).toBeGreaterThanOrEqual(2);
    const directPlan = outcome(directReceipt);
    expect(directPlan.actions).toContainEqual([
      "rearm",
      "PR #7",
      expect.stringContaining(`has now reviewed ${HEAD_SHA}`),
    ]);
    closeFixture();

    const w = reviewerFailureWorld();
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), RECOVERY_FORGE_CALLS)).toEqual([]);
      expect(outcome(receipt)).toEqual(directPlan);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("falls back to the forge when the hub stops answering mid-tick, leaving the plan unchanged except the receipt's note", async () => {
    const directWorld = reviewerFailureWorld();
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directPlan = outcome(await tick(directWorld));
    closeFixture();

    const w = reviewerFailureWorld();
    const hub = signedHub(
      (
        (answer) => (targets) =>
          targets.some((t) => t.kind === "pull") ? null : answer(targets)
      )(fromCopy(heldCopy(w))),
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub?.code).toBeString();
      expect(outcome(receipt)).toEqual(directPlan);
      expect(
        making(forgeCalls(w), RECOVERY_FORGE_CALLS).length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
