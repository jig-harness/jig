/**
 * dispatch: an enrolled tick's merges from the hub's copy when the hub held
 * one merge's read at its fixed limits (`pullReadIncomplete`, a fact or page
 * cap). The hub keeps such a pull request's header, so a merge whose
 * header that held read confirmed is still served from the copy beside the
 * others, its comments alone listed on the forge; the repository's merges
 * are not listed on the forge for it. A held merge whose header an earlier
 * read left behind is not served, and the merges go to the forge. Each tick
 * runs in a child with its own home (fixtures.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import type { Copy } from "./hub-copy-fixture.ts";
import { fromCopy } from "./hub-copy-fixture.ts";
import {
  closeFixture,
  directOutcome,
  FORGE_PART,
  hubTick,
  making,
  outcome,
  pullOf,
} from "./hub-world-forge-fixture.ts";

afterEach(closeFixture);

/** Hold PR `pull`'s last read at the hub's fact cap, written with the rest of its copy. */
function capped(copy: Copy, pull: number): void {
  const target = pullOf(copy, pull);
  target.facts[PULL_READ_INCOMPLETE] = {
    value: "the hub's pull request read exceeded its fact cap",
    confirmedAt: target.confirmedAt,
    copiedAt: target.confirmedAt,
  };
}

describe("an enrolled tick's merges when the hub held one merge's read at its limits", () => {
  it("serves the merges from the copy, the held one included, and lists only that one's comments on the forge", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      capped(copy, 5);
      return fromCopy(copy);
    });
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toEqual([]);
    expect(
      (receipt.repos[0]?.hubNotServed ?? []).filter(
        (one) => one.part === "merges",
      ),
    ).toEqual([]);
    // The held merge's comments may be an earlier read's: listed on the forge.
    const comments = making(calls, ["DispatchComments", "/comments"]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("pullRequest(number: 5)");
    expect(comments[0]).not.toContain("pullRequest(number: 6)");
    expect(making(calls, FORGE_PART)).toEqual([]);
  }, 120_000);

  it("lists the merges on the forge when the held merge's header was confirmed by an earlier read than the hold's", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      capped(copy, 5);
      const target = pullOf(copy, 5);
      const title = target.facts.title as { confirmedAt: number | null };
      title.confirmedAt = (target.confirmedAt ?? 0) - 60_000;
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(receipt.repos[0]?.hubNotServed).toContainEqual({
      part: "merges",
      code: "not-held",
      reason: expect.stringContaining(
        "the copy of PR #5 is incomplete (the hub's pull request read exceeded its fact cap)",
      ),
    });
    expect(making(calls, FORGE_PART)).toEqual([]);
  }, 120_000);
});
