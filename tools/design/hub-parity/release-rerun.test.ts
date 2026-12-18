import { describe, expect, test } from "bun:test";
import {
  authorizedReruns,
  pastCount,
  type ReleaseFacts,
  rerunRefusal,
  type RerunView,
} from "./release-rerun.ts";

const release = (facts: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
  task: "duty.release-tag",
  state: "ready",
  attempt: 1,
  authorized: 1,
  rerunBudget: 1,
  ...facts,
});

const view = (facts: Partial<RerunView> = {}): RerunView => ({
  release: release(),
  ownerGeneration: 1,
  consumed: false,
  blocked: [],
  ...facts,
});

describe("counted release re-runs", () => {
  test("the owner host's first re-run under an authorization is admitted", () => {
    expect(rerunRefusal({ attempt: 1, ownerGeneration: 1 }, view())).toBe(null);
  });

  test("a repeat under the same authorization is refused", () => {
    expect(
      rerunRefusal(
        { attempt: 1, ownerGeneration: 1 },
        view({ consumed: true }),
      ),
    ).toBe("already-consumed");
  });

  test("a re-run past the authorized count is refused", () => {
    expect(rerunRefusal({ attempt: 2, ownerGeneration: 1 }, view())).toBe(
      "past-count",
    );
  });

  test("the repository's budget caps the counted authorizations", () => {
    expect(authorizedReruns(release({ authorized: 3, rerunBudget: 2 }))).toBe(
      2,
    );
    expect(authorizedReruns(release({ authorized: 1, rerunBudget: 2 }))).toBe(
      1,
    );
    expect(
      rerunRefusal(
        { attempt: 1, ownerGeneration: 1 },
        view({ release: release({ rerunBudget: 0 }) }),
      ),
    ).toBe("past-count");
  });

  test("an unset budget allows one re-run, the configuration's default", () => {
    const { rerunBudget: _unset, ...facts } = release({ authorized: 4 });
    expect(authorizedReruns(facts)).toBe(1);
  });

  test("a re-run from a stale owner generation is refused before its count", () => {
    expect(
      rerunRefusal(
        { attempt: 2, ownerGeneration: 1 },
        view({ ownerGeneration: 2 }),
      ),
    ).toBe("stale-generation");
  });

  test("no re-run is admitted for a release the hub has not offered or cannot admit", () => {
    const request = { attempt: 1, ownerGeneration: 1 };
    expect(rerunRefusal(request, view({ release: undefined }))).toBe(
      "not-offered",
    );
    expect(
      rerunRefusal(request, view({ release: release({ state: "done" }) })),
    ).toBe("not-offered");
    expect(
      rerunRefusal(request, view({ release: release({ task: "pickup" }) })),
    ).toBe("not-offered");
    expect(rerunRefusal(request, view({ blocked: ["hub-down"] }))).toBe(
      "not-admitted",
    );
  });

  test("a duty attempt past the authorized count is not offered", () => {
    expect(pastCount(release({ attempt: 2 }), {})).toBe(true);
    expect(pastCount(release({ attempt: 1 }), {})).toBe(false);
    expect(pastCount(release({ attempt: 2, task: "pickup" }), {})).toBe(false);
    expect(pastCount(release({ attempt: 2 }), { ignoreRerunCount: true })).toBe(
      false,
    );
  });
});
