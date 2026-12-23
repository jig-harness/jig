/**
 * The grace a claim gives a same-time attempt listed before its own marker
 * (`claim-token.ts`) runs from when its marker's post answered, so a marker
 * the tracker created late never spends it before the other attempt claims.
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
