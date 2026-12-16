/**
 * dispatch: an enrolled tick reads a parked drive's review threads from the
 * hub's copy (`hub-park-threads.ts` `servedParkThreads`):
 *
 * - With the hub answering, the forge is sent neither the pull request's
 *   review-comment listing (`/pulls/7/comments`) nor any GraphQL thread query
 *   (`on PullRequestReviewThread`), matching the direct tick's plan for both
 *   waiting and answered parks (including a reviewer bot root comment with
 *   `NONE` association).
 * - A park thread holding a non-bot comment whose author association in the
 *   hub's copy is untrusted (`CONTRIBUTOR` / `NONE`) is read on the forge.
 * - A hub that stops answering mid-tick sends the thread read to the forge,
 *   leaves the plan identical, and notes it on the receipt.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimBody } from "../../shared/records/forge-claims.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { hostLabel } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import type { ParkedItem } from "../../skills/drive-pr/scripts/lib/state/schema.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { REARM_REQUEST } from "../lib/rearm-binding.ts";
import {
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

const THREAD = "PRRT_park1";
const PARK: ParkedItem = {
  key: THREAD,
  kind: "thread",
  reason: "Which retry budget should the client keep?",
  round: 2,
  at: "2026-10-30T21:00:00.000Z",
};
const PARK_FORGE_CALLS = ["pulls/7/comments", "on PullRequestReviewThread"];

afterEach(() => closeFixture());

const reviewComment = (
  id: number,
  login: string,
  association: string,
  body: string,
  at: string,
  inReplyToId?: number,
) => ({
  id,
  thread: THREAD,
  user: { login },
  author_association: association,
  created_at: at,
  updated_at: at,
  html_url: `https://github.com/${SLUG}/pull/7#discussion_r${id}`,
  body,
  ...(inReplyToId === undefined ? {} : { in_reply_to_id: inReplyToId }),
});

const BOT_ROOT = reviewComment(
  101,
  "reviewer[bot]",
  "NONE",
  "Which retry budget should the client keep?",
  "2026-10-30T20:59:00Z",
);

const MEMBER_ANSWER = reviewComment(
  102,
  "drive-bot",
  "MEMBER",
  "Keep three retries.",
  "2026-10-30T22:00:00Z",
  101,
);

const UNTRUSTED_REPLY = reviewComment(
  102,
  "private-member",
  "CONTRIBUTOR",
  "Keep three retries.",
  "2026-10-30T22:00:00Z",
  101,
);

function parkedWorld(reviewComments: unknown[]): World {
  const w = fixture();
  w.setPrs("open", [fullPr(7)]);
  w.setComments(7, [
    ledgerComment(
      701,
      stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, { parked: [PARK] }),
    ),
  ]);
  writeFileSync(
    join(w.dir, "review-comments-7.json"),
    JSON.stringify(reviewComments),
  );
  return w;
}

describe("an enrolled tick's park thread reads", () => {
  it("reads parked threads from the hub's copy with zero forge thread or review-comment calls, matching a direct tick", async () => {
    const directWorld = parkedWorld([BOT_ROOT, MEMBER_ANSWER]);
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directReceipt = await tick(directWorld);
    expect(
      making(forgeCalls(directWorld), PARK_FORGE_CALLS).length,
    ).toBeGreaterThan(0);
    const directPlan = outcome(directReceipt);
    expect(directPlan.actions).toContainEqual([
      "rearm",
      "PR #7",
      expect.stringContaining("every parked item answered"),
    ]);
    closeFixture();

    const w = parkedWorld([BOT_ROOT, MEMBER_ANSWER]);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), PARK_FORGE_CALLS)).toEqual([]);
      expect(outcome(receipt)).toEqual(directPlan);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("reads a waiting park thread with a bot root comment from the hub's copy with zero forge calls", async () => {
    const w = parkedWorld([BOT_ROOT]);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), PARK_FORGE_CALLS)).toEqual([]);
      expect(outcome(receipt).actions).toContainEqual([
        "notify",
        "PR #7",
        expect.stringContaining(`waiting on thread ${THREAD}`),
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("falls back to the forge when a copied reply has an unassociated parent", async () => {
    const orphan = reviewComment(
      104,
      "drive-bot",
      "MEMBER",
      "Keep three retries.",
      "2026-10-30T22:00:00Z",
      103,
    );
    const w = parkedWorld([BOT_ROOT, MEMBER_ANSWER, orphan]);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      await tick(w);
      expect(making(forgeCalls(w), PARK_FORGE_CALLS).length).toBeGreaterThan(0);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("reads a park thread on the forge when the hub's copy holds an untrusted-association comment", async () => {
    const w = parkedWorld([BOT_ROOT, UNTRUSTED_REPLY]);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(
        making(forgeCalls(w), ["on PullRequestReviewThread"]).length,
      ).toBeGreaterThan(0);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("falls back to the forge when the hub stops answering mid-tick, leaving the plan unchanged except the receipt's note", async () => {
    const directWorld = parkedWorld([BOT_ROOT, MEMBER_ANSWER]);
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directPlan = outcome(await tick(directWorld));
    closeFixture();

    const w = parkedWorld([BOT_ROOT, MEMBER_ANSWER]);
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
      expect(making(forgeCalls(w), PARK_FORGE_CALLS).length).toBeGreaterThan(0);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("still reads a parked thread live on the forge on an explicit jig:rearm request", async () => {
    const labelsConfig = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
  labels:
    enabled: true
`;
    const w = parkedWorld([BOT_ROOT]);
    w.setConfig(labelsConfig);
    publishConfig(w, labelsConfig);
    w.setPrs("open", [fullPr(7, { labels: [{ name: "jig:rearm" }] })]);
    const ledger = stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, {
      parked: [PARK],
      lastCountedHead: "b".repeat(40),
    });
    ledger.driver.clone = `clone-a@${hostLabel()}`;
    w.setComments(7, [
      ledgerComment(701, ledger),
      {
        id: 702,
        user: { login: "drive-bot" },
        author_association: "MEMBER",
        created_at: "2026-10-30T23:00:00Z",
        updated_at: "2026-10-30T23:00:00Z",
        html_url: `https://github.com/${SLUG}/pull/7#issuecomment-702`,
        body: claimBody(REARM_REQUEST, {
          key: "rearm",
          generation: ledger.generation,
          writer: localWriter("forge", "drive-bot"),
          at: "2026-10-30T23:00:00Z",
          payload: { label: "jig:rearm", stopComment: 701 },
          text: "Requested a re-arm.",
        }),
      },
    ]);
    writeFileSync(join(w.dir, "resolved-threads"), `${THREAD}\n`);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(
        making(forgeCalls(w), ["on PullRequestReviewThread"]).length,
      ).toBeGreaterThan(0);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("ignores a post-park app-bot reply in a hub-served thread when a repository writer has answered", async () => {
    const botReply = reviewComment(
      103,
      "coderabbitai[bot]",
      "NONE",
      "Follow-up note from the reviewer bot.",
      "2026-10-30T22:15:00Z",
      101,
    );
    const w = parkedWorld([BOT_ROOT, botReply, MEMBER_ANSWER]);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), PARK_FORGE_CALLS)).toEqual([]);
      const actions = outcome(receipt).actions;
      expect(actions).toContainEqual([
        "rearm",
        "PR #7",
        expect.stringContaining("every parked item answered"),
      ]);
      expect(outcome(receipt).unplaced).toEqual([]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("verifies a non-self MEMBER candidate author's repository write permission under the host credential", async () => {
    const readOnlyAnswer = reviewComment(
      102,
      "read-only-member",
      "MEMBER",
      "Keep three retries.",
      "2026-10-30T22:00:00Z",
      101,
    );
    const w = parkedWorld([BOT_ROOT, readOnlyAnswer]);
    const permPath = `repos/${SLUG}/collaborators/read-only-member/permission`;
    writeFileSync(
      join(w.dir, `permission-${encodeURIComponent(permPath)}.json`),
      JSON.stringify({ permission: "read" }),
    );
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), PARK_FORGE_CALLS)).toEqual([]);
      expect(
        making(forgeCalls(w), ["collaborators/read-only-member/permission"])
          .length,
      ).toBeGreaterThan(0);
      expect(outcome(receipt).actions.filter((a) => a[0] === "rearm")).toEqual(
        [],
      );
      expect(outcome(receipt).actions).toContainEqual([
        "notify",
        "PR #7",
        expect.stringContaining(`waiting on thread ${THREAD}`),
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
