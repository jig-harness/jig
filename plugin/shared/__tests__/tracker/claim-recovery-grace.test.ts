/**
 * The grace a claim gives a same-time attempt listed before its own marker
 * (`claim-token.ts`) runs from when its marker's post answered, so a marker
 * the tracker created late never spends it before the other attempt claims,
 * and the attempt listed first keeps reading until the later-listed one's
 * outcome record lands, however late its writes answer.
 */
import { expect, it } from "bun:test";
import type { Clock } from "../../clock.ts";
import { isoFromMs } from "../../time.ts";
import type { ClaimResult } from "../../../../packages/harness/src/shared/pickup/claim.ts";
import {
  claimMarkerBody,
  claimOutcomeBody,
  readClaimMarker,
} from "../../../../packages/harness/src/shared/pickup/claim-marker.ts";
import {
  CLAIM_LAPSE_MS,
  claimWithMarker,
  RECOVERY_DEADLINE_MS,
} from "../../../../packages/harness/src/shared/pickup/claim-token.ts";
import type { CommentFact } from "../../tracker/port.ts";

const FACTS = { session: "s", branch: "b", claimant: "factory" };

it("keeps the whole grace for a same-time attempt listed first when its own marker was created late", async () => {
  // The tracker creates this claim's marker half a recovery deadline after
  // the post was sent. The earlier-listed attempt has yet to make its claim;
  // it finds the item started, refuses and records `released`.
  let now = 1_800_000_000_000;
  const sameAt = isoFromMs(now + RECOVERY_DEADLINE_MS / 2);
  const comment = (id: string, body: string): CommentFact => ({
    id,
    body,
    createdAt: sameAt,
    trusted: true,
  });
  const posted: CommentFact[] = [];
  const rival = comment(
    "x",
    claimMarkerBody({ attempt: "other", ...FACTS, at: sameAt }),
  );
  const released = comment(
    "x-outcome",
    claimOutcomeBody({ attempt: "other", outcome: "released", at: sameAt }),
  );
  const clock: Clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  let reads = 0;
  const out = await claimWithMarker(
    {
      postComment: async (_key, body) => {
        if (readClaimMarker(body) !== null) now += RECOVERY_DEADLINE_MS / 2;
        posted.push(comment(`c${posted.length}`, body));
      },
      issueComments: async () => {
        reads++;
        const [own, ...rest] = posted as [CommentFact, ...CommentFact[]];
        const before = reads === 1 ? [] : [rival];
        const after = reads <= 3 ? [] : [released];
        return { uuid: "u", comments: [...before, own, ...after, ...rest] };
      },
      deleteComment: () => Promise.resolve(),
    },
    "#5",
    FACTS,
    (): Promise<ClaimResult> =>
      Promise.resolve({
        outcome: "claimed",
        issue: "#5",
        claimant: { id: "u", name: "factory" },
        state: "In Progress",
      }),
    clock,
  );
  expect(out).toMatchObject({ outcome: "claimed", recovery: "reclaimed" });
});

it("keeps reading until a same-time attempt whose marker post answered late yields", async () => {
  // Both markers are created together. This attempt's listing misses its own
  // marker after the write until 66 seconds, so it waits on the later-listed
  // attempt instead of reclaiming. That attempt's marker post answers one
  // tracker write deadline (30 seconds) late, so its yield lands at 75
  // seconds. The wait must last until then, or both stand down and the
  // started item has no worker.
  let now = 1_800_000_000_000;
  const started = now;
  const sameAt = isoFromMs(now);
  const answerMs = 30_000;
  const yieldedAt = answerMs + RECOVERY_DEADLINE_MS / 2;
  const ownBackAt = 66_000;
  const comment = (id: string, body: string): CommentFact => ({
    id,
    body,
    createdAt: sameAt,
    trusted: true,
  });
  const posted: CommentFact[] = [];
  const rival = comment(
    "x",
    claimMarkerBody({ attempt: "other", ...FACTS, at: sameAt }),
  );
  const yielded = comment(
    "x-outcome",
    claimOutcomeBody({ attempt: "other", outcome: "unresolved", at: sameAt }),
  );
  const clock: Clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  let reads = 0;
  const out = await claimWithMarker(
    {
      postComment: async (_key, body) => {
        posted.push(comment(`c${posted.length}`, body));
      },
      issueComments: async () => {
        reads++;
        // The read before the write lists its own marker alone.
        if (reads === 1) return { uuid: "u", comments: [...posted] };
        const elapsed = now - started;
        // The read after the write, and for a while, misses its own marker.
        const listed = elapsed >= ownBackAt ? [...posted, rival] : [rival];
        return {
          uuid: "u",
          comments: elapsed >= yieldedAt ? [...listed, yielded] : listed,
        };
      },
      deleteComment: () => Promise.resolve(),
    },
    "#5",
    FACTS,
    (): Promise<ClaimResult> =>
      Promise.resolve({
        outcome: "claimed",
        issue: "#5",
        claimant: { id: "u", name: "factory" },
        state: "In Progress",
      }),
    clock,
  );
  expect(out).toMatchObject({ outcome: "claimed", recovery: "reclaimed" });
});

/**
 * This attempt's listing misses its own marker after the write until 66
 * seconds, so it waits on the same-time attempt listed after it. That
 * attempt's record lands `recordedAt` after both markers were created, or
 * never when it is `null`.
 */
async function waitOnLaterListed(recordedAt: number | null) {
  let now = 1_800_000_000_000;
  const started = now;
  const sameAt = isoFromMs(now);
  const ownBackAt = 66_000;
  const comment = (id: string, body: string): CommentFact => ({
    id,
    body,
    createdAt: sameAt,
    trusted: true,
  });
  const posted: CommentFact[] = [];
  const rival = comment(
    "x",
    claimMarkerBody({ attempt: "other", ...FACTS, at: sameAt }),
  );
  const yielded = comment(
    "x-outcome",
    claimOutcomeBody({ attempt: "other", outcome: "unresolved", at: sameAt }),
  );
  const clock: Clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  let reads = 0;
  const out = await claimWithMarker(
    {
      postComment: async (_key, body) => {
        posted.push(comment(`c${posted.length}`, body));
      },
      issueComments: async () => {
        reads++;
        if (reads === 1) return { uuid: "u", comments: [...posted] };
        const elapsed = now - started;
        const listed = elapsed >= ownBackAt ? [...posted, rival] : [rival];
        const landed = recordedAt !== null && elapsed >= recordedAt;
        return { uuid: "u", comments: landed ? [...listed, yielded] : listed };
      },
      deleteComment: () => Promise.resolve(),
    },
    "#5",
    FACTS,
    (): Promise<ClaimResult> =>
      Promise.resolve({
        outcome: "claimed",
        issue: "#5",
        claimant: { id: "u", name: "factory" },
        state: "In Progress",
      }),
    clock,
  );
  return { out, elapsed: now - started };
}

it("keeps reading past the recovery deadline until a later-listed attempt's delayed outcome record lands", async () => {
  // That attempt's marker post answers 30 seconds late, it yields half a
  // recovery deadline later, and its `unresolved` record then takes 20
  // seconds: it lands at 95 seconds, past the 90-second deadline.
  const { out, elapsed } = await waitOnLaterListed(
    30_000 + RECOVERY_DEADLINE_MS / 2 + 20_000,
  );
  expect(elapsed).toBeGreaterThan(RECOVERY_DEADLINE_MS);
  expect(out).toMatchObject({ outcome: "claimed", recovery: "reclaimed" });
});

it("stands down unresolved once a later-listed attempt that never records has lapsed", async () => {
  const { out, elapsed } = await waitOnLaterListed(null);
  expect(elapsed).toBeGreaterThanOrEqual(CLAIM_LAPSE_MS);
  expect(elapsed).toBeLessThan(CLAIM_LAPSE_MS + 10_000);
  expect(out).toMatchObject({ outcome: "stood_down", recovery: "unresolved" });
});
