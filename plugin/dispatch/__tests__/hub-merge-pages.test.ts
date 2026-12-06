/**
 * dispatch: how an enrolled tick asks the hub for its window's merges
 * (`lib/hub-forge.ts`): in pages small enough for the host to accept, from
 * the copy alone, and under the tick's own bound.
 */
import { describe, expect, it } from "bun:test";
import { currentMs } from "../../shared/time.ts";
import { MERGE_READ_TARGETS, readHubMerges } from "../lib/hub-forge.ts";
import type { HubHeld, HubTick } from "../lib/hub-tick.ts";

describe("the merges' pages", () => {
  it("name at most a fifth of a read's targets each, and carry the tick's bound", async () => {
    const now = currentMs();
    const pulls = Array.from({ length: 25 }, (_, at) => at + 1);
    const fact = (value: unknown) => ({ value, confirmedAt: now });
    const repo: HubHeld = {
      target: "repo",
      open: true,
      confirmedAt: now,
      facts: {
        recentMerges: fact(pulls),
        mergesSince: fact(0),
        recentMergeTimes: fact(
          Object.fromEntries(pulls.map((pull) => [String(pull), now])),
        ),
      },
    };
    const bound = {
      deadline: now + 1_000,
      signal: new AbortController().signal,
    };
    const asked: unknown[][] = [];
    const hub: Pick<HubTick, "read"> = {
      read: async (targets, ...rest) => {
        asked.push([targets.length, ...rest]);
        return null;
      },
    };
    await readHubMerges(
      hub,
      "example-org/example-repo",
      repo,
      { start: "2026-01-01T00:00:00Z", owed: new Map() },
      bound,
    );
    expect(MERGE_READ_TARGETS).toBe(10);
    expect(asked).toEqual(
      [10, 10, 5].map((size) => [size, 0, undefined, "merges", bound]),
    );
  });
});
