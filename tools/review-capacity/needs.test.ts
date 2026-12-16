/**
 * Needs as waits: an open row and its close row make one wait; a close row
 * alone still gives the open time; an open row alone is a wait still open;
 * a quick reopening joins the wait it reopens; operations causes are kept
 * apart; and a need first seen by the tick that ended a silence may have
 * begun anywhere in it.
 */
import { describe, expect, it } from "bun:test";
import { boundNeedStarts, needEpisodes, OPERATIONS_CAUSES } from "./needs.ts";
import { HOUR, MINUTE, need, rowsOf, T0 } from "./test-rows.ts";

const REOPEN = 30 * MINUTE;

describe("needEpisodes", () => {
  it("pairs open and close rows, and keeps who settled it", () => {
    const [wait] = needEpisodes(
      rowsOf(need("PR #7", "parked", T0, T0 + 2 * HOUR, { by: "facts" })),
      REOPEN,
    );
    expect(wait).toMatchObject({
      source: "need",
      target: "PR #7",
      cause: "parked",
      family: "review",
      openMs: T0,
      closeMs: T0 + 2 * HOUR,
      closedBy: "facts",
      earliestOpenMs: T0,
    });
  });

  it("takes the open time from a close row whose open row lies before the rows", () => {
    const [wait] = needEpisodes(
      rowsOf(
        need("#4", "pickup-question", T0, T0 + 3 * HOUR, { openRow: false }),
      ),
      REOPEN,
    );
    expect(wait?.openMs).toBe(T0);
    expect(wait?.cause).toBe("pickup-question");
  });

  it("keeps a need with no close row open", () => {
    const [wait] = needEpisodes(
      rowsOf(need("#4", "epic-plan", T0, null)),
      REOPEN,
    );
    expect(wait?.closeMs).toBeNull();
    expect(wait?.closedBy).toBeNull();
  });

  it("joins a reopening within the reopen window into one wait, and not a later one", () => {
    const rows = rowsOf(
      need("PR #7", "stalled", T0, T0 + HOUR),
      need("PR #7", "stalled", T0 + HOUR + 20 * MINUTE, T0 + 2 * HOUR),
      need("PR #7", "stalled", T0 + 4 * HOUR, T0 + 5 * HOUR),
    );
    const waits = needEpisodes(rows, REOPEN);
    expect(waits.map((w) => [w.openMs, w.closeMs, w.reopens])).toEqual([
      [T0, T0 + 2 * HOUR, 1],
      [T0 + 4 * HOUR, T0 + 5 * HOUR, 0],
    ]);
    expect(needEpisodes(rows, 0)).toHaveLength(3);
  });

  it("keeps operations causes apart from review", () => {
    const waits = needEpisodes(
      rowsOf(
        need("the host", "low-quota", T0, null),
        need("#2", "needs-person", T0, null),
      ),
      REOPEN,
    );
    expect(waits.map((w) => [w.cause, w.family])).toEqual([
      ["needs-person", "review"],
      ["low-quota", "operations"],
    ]);
    expect(OPERATIONS_CAUSES).toContain("red-base");
  });

  it("reads a close row with no settler as unrecorded", () => {
    const rows = rowsOf(
      need("#2", "parked", T0, T0 + HOUR, {
        by: "the line no longer holds it",
      }),
    );
    expect(needEpisodes(rows, REOPEN)[0]?.closedBy).toBe("unrecorded");
  });
});

describe("boundNeedStarts", () => {
  const observed = [
    { fromMs: T0, toMs: T0 + 5 * HOUR },
    { fromMs: T0 + 8 * HOUR, toMs: T0 + 12 * HOUR },
  ];
  const at = (openMs: number) =>
    boundNeedStarts(
      needEpisodes(rowsOf(need("#1", "parked", openMs, null)), REOPEN),
      observed,
    )[0]?.earliestOpenMs;

  it("leaves a need seen mid-stretch exact", () =>
    expect(at(T0 + 2 * HOUR)).toBe(T0 + 2 * HOUR));
  it("lets a need seen by the tick ending a silence begin anywhere in it", () =>
    expect(at(T0 + 8 * HOUR)).toBe(T0 + 5 * HOUR));
  it("leaves a need seen by the first tick unbounded", () =>
    expect(at(T0)).toBeNull());
  it("bounds a need seen outside every stretch by the last one before it", () =>
    expect(at(T0 + 6 * HOUR)).toBe(T0 + 5 * HOUR));
});
