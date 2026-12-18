import { describe, expect, test } from "bun:test";
import {
  authorizedReruns,
  type ReleaseFacts,
  rerunRefusal,
  type RerunView,
} from "./release-rerun.ts";

const release = (facts: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
  task: "duty.release-tag",
  state: "ready",
  attempt: 1,
  authorized: 1,
  rerunFailedGates: 1,
  ...facts,
});

const view = (facts: Partial<RerunView> = {}): RerunView => ({
  release: release(),
  ownerGeneration: 1,
  consumed: false,
  rerunsSent: 0,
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
    expect(
      rerunRefusal(
        { attempt: 2, ownerGeneration: 1 },
        view({
          release: release({ attempt: 2, authorized: 2 }),
          rerunsSent: 1,
        }),
      ),
    ).toBe("budget-exhausted");
  });

  test("a release has one re-run whatever the repository's numeric budget", () => {
    expect(
      authorizedReruns(release({ authorized: 3, rerunFailedGates: 3 })),
    ).toBe(1);
    expect(
      rerunRefusal(
        { attempt: 2, ownerGeneration: 1 },
        view({
          release: release({ attempt: 2, authorized: 2, rerunFailedGates: 3 }),
          rerunsSent: 1,
        }),
      ),
    ).toBe("budget-exhausted");
  });

  test("a repository that disables re-runs admits none", () => {
    expect(
      rerunRefusal(
        { attempt: 1, ownerGeneration: 1 },
        view({ release: release({ rerunFailedGates: 0 }) }),
      ),
    ).toBe("budget-exhausted");
  });

  test("an unset budget keeps the one re-run, the configuration's default", () => {
    const { rerunFailedGates: _unset, ...facts } = release({ authorized: 4 });
    expect(authorizedReruns(facts)).toBe(1);
  });

  test("a release no one authorized has no re-run", () => {
    expect(authorizedReruns(release({ authorized: 0 }))).toBe(0);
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

  test("the first authorized re-run is admitted on whatever attempt the claim granted", () => {
    expect(
      rerunRefusal(
        { attempt: 2, ownerGeneration: 1 },
        view({ release: release({ attempt: 2, authorized: 1 }) }),
      ),
    ).toBe(null);
  });

  test("a request naming an attempt the hub no longer holds is refused", () => {
    expect(
      rerunRefusal(
        { attempt: 1, ownerGeneration: 1 },
        view({ release: release({ attempt: 2, authorized: 2 }) }),
      ),
    ).toBe("attempt-closed");
  });
});
