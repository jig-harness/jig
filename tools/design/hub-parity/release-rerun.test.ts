import { describe, expect, test } from "bun:test";
import {
  pinnedReruns,
  type ReleaseFacts,
  type RerunRequest,
  rerunKey,
  rerunRefusal,
  type RerunView,
} from "./release-rerun.ts";

const release = (facts: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
  task: "duty.release-tag",
  state: "ready",
  ...facts,
});

const view = (facts: Partial<RerunView> = {}): RerunView => ({
  release: release(),
  authorizedReruns: 1,
  currentAttempt: 1,
  ownerGeneration: 1,
  held: false,
  blocked: [],
  ...facts,
});

const request = (facts: Partial<RerunRequest> = {}): RerunRequest => ({
  runId: 101,
  runAttempt: 1,
  ownerGeneration: 1,
  ...facts,
});

/** The view of a run whose authorization was counted at `observed`. */
const pinnedAt = (observed: number, facts: Partial<RerunView> = {}) =>
  view({
    authorizedReruns: pinnedReruns(observed),
    currentAttempt: observed,
    ...facts,
  });

describe("counted release re-runs", () => {
  test("an authorization pins the run's authorized re-runs to its observed attempt", () => {
    for (const observed of [1, 2, 3, 7])
      expect(pinnedReruns(observed)).toBe(observed);
  });

  test("each authorization admits exactly one more re-run, whatever attempts the run used", () => {
    // 1: a failed run's first attempt; 2: a cancelled check after its retry;
    // 3: a failed check after the workflow's two automatic retries.
    for (const observed of [1, 2, 3]) {
      expect(
        rerunRefusal(request({ runAttempt: observed }), pinnedAt(observed)),
      ).toBe(null);
      expect(
        rerunRefusal(request({ runAttempt: observed + 1 }), pinnedAt(observed)),
      ).toBe("budget-exhausted");
    }
  });

  test("a second authorization on the same run admits one more re-run", () => {
    expect(rerunRefusal(request({ runAttempt: 2 }), pinnedAt(1))).toBe(
      "budget-exhausted",
    );
    expect(rerunRefusal(request({ runAttempt: 2 }), pinnedAt(2))).toBe(null);
    expect(rerunRefusal(request({ runAttempt: 3 }), pinnedAt(2))).toBe(
      "budget-exhausted",
    );
  });

  test("a pin sends no re-run of an attempt the run has moved past", () => {
    for (const stale of [1, 2])
      expect(rerunRefusal(request({ runAttempt: stale }), pinnedAt(3))).toBe(
        "stale-attempt",
      );
    expect(
      rerunRefusal(request({ runAttempt: 2 }), pinnedAt(3), {
        ignoreSourceRecheck: true,
      }),
    ).toBe(null);
  });

  test("a run with no counted authorization is not re-run", () => {
    expect(rerunRefusal(request(), view({ authorizedReruns: undefined }))).toBe(
      "not-authorized",
    );
  });

  test("a second reservation for the same run and attempt is refused", () => {
    expect(rerunRefusal(request(), view({ held: true }))).toBe(
      "exclusivity-held",
    );
  });

  test("a re-run from a stale owner generation is refused before its budget", () => {
    expect(
      rerunRefusal(
        request({ runAttempt: 2, ownerGeneration: 1 }),
        view({ ownerGeneration: 2 }),
      ),
    ).toBe("stale-generation");
  });

  test("a run past its budget is refused for the budget, held or not", () => {
    expect(rerunRefusal(request({ runAttempt: 2 }), view({ held: true }))).toBe(
      "budget-exhausted",
    );
  });

  test("no re-run is admitted for a release the hub has not offered or cannot admit", () => {
    expect(rerunRefusal(request(), view({ release: undefined }))).toBe(
      "not-offered",
    );
    expect(
      rerunRefusal(request(), view({ release: release({ state: "done" }) })),
    ).toBe("not-offered");
    expect(
      rerunRefusal(request(), view({ release: release({ task: "pickup" }) })),
    ).toBe("not-offered");
    expect(rerunRefusal(request(), view({ blocked: ["hub-down"] }))).toBe(
      "not-admitted",
    );
  });

  test("each failed run has its own key", () => {
    expect(rerunKey("sandbox/app#release-3", 101, 1)).not.toBe(
      rerunKey("sandbox/app#release-3", 102, 1),
    );
  });
});
