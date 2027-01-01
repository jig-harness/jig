// Scope: what holds a repair round back for an hour stands in the row of its
// pull request, with since when and who can end it, for rounds stopped by
// refusals or limits, holds, stops and base-branch changes. Waiting reasons
// live in `hub-storage-held-back.test.ts`. SQLite and PostgreSQL say the same.
import { test } from "bun:test";
import {
  begin,
  CLEAN,
  checkHeldBackHour,
  control,
  finish,
  giveBack,
  type HeldBackCase,
  head,
  roundsAt,
  type StopHeldReason,
  TO_ANSWER,
} from "./hub-storage-held-back-fixture.ts";
import { HEAD, MINUTE } from "./hub-storage-older-base-fixture.ts";

/** Stop, limit, hold and base-change reasons; paired with
 * `hub-storage-held-back.test.ts`, any `HeldReason` without a case does not
 * compile. */
const CASES: Readonly<Record<StopHeldReason, HeldBackCase>> = {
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
  (reason, item) => checkHeldBackHour(reason as StopHeldReason, item),
);
