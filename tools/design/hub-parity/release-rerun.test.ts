import { describe, expect, test } from "bun:test";
import {
  authorizedReruns,
  type ReleaseFacts,
  type RerunRequest,
  rerunKey,
  rerunRefusal,
  type RerunView,
} from "./release-rerun.ts";

const release = (facts: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
  task: "duty.release-tag",
  state: "ready",
  authorizedReruns: 1,
  ...facts,
});

const view = (facts: Partial<RerunView> = {}): RerunView => ({
  release: release(),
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

describe("counted release re-runs", () => {
  test("a failed run's first attempt is re-run under the default policy", () => {
    expect(rerunRefusal(request(), view())).toBe(null);
  });

  test("a second reservation for the same run and attempt is refused", () => {
    expect(rerunRefusal(request(), view({ held: true }))).toBe(
      "exclusivity-held",
    );
  });

  test("a run past the release policy's authorized re-runs is refused", () => {
    expect(rerunRefusal(request({ runAttempt: 2 }), view())).toBe(
      "budget-exhausted",
    );
  });

  test("a policy of more re-runs admits each attempt up to it", () => {
    const wider = view({ release: release({ authorizedReruns: 2 }) });
    expect(rerunRefusal(request({ runAttempt: 2 }), wider)).toBe(null);
    expect(rerunRefusal(request({ runAttempt: 3 }), wider)).toBe(
      "budget-exhausted",
    );
  });

  test("an unset policy is one re-run of each failed run", () => {
    const { authorizedReruns: _unset, ...facts } = release();
    expect(authorizedReruns(facts)).toBe(1);
  });

  test("a repository that disables re-runs is offered none", () => {
    expect(
      rerunRefusal(
        request(),
        view({ release: release({ authorizedReruns: 0 }) }),
      ),
    ).toBe("not-offered");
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
