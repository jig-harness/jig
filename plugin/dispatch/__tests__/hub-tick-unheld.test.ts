/**
 * dispatch: why the hub's answer to a host's `read` leaves a target unheld
 * (`lib/hub-tick.ts`): the copy it holds and when it was confirmed, and the
 * `cause` of the answer's `failures` entry, read tolerantly, so the tick can
 * name the reason on its receipt.
 */
import { describe, expect, it } from "bun:test";
import { isoFromMs } from "../../shared/time.ts";
import { unheldBook, unheldReasons } from "../lib/hub-tick.ts";

const REPOSITORY = "example-org/example-repo";
const at = 1_800_000_000_000;
const pull = (number: number) => ({
  kind: "pull" as const,
  repository: REPOSITORY,
  pull: number,
});
const copy = (target: string, confirmedAt: number) => ({
  target,
  open: true,
  confirmedAt,
  facts: {},
});

describe("the reasons a hub read leaves a target unheld", () => {
  it("names a stale copy's confirmation time and the cause the hub gives for each failure", () => {
    const reasons = unheldReasons(
      {
        targets: [
          copy("pull:1", at - 1),
          copy("pull:2", at - 1),
          copy("pull:3", at - 1),
          null,
          copy("pull:5", at),
        ],
        failures: [
          { index: 0, code: "unreachable", cause: "refresh-late" },
          { index: 1, code: "rate-limited", cause: "read-through-budget" },
          { index: 2, code: "unreachable", cause: "refresh-in-flight" },
        ],
      },
      [1, 2, 3, 4, 5].map(pull),
      at,
    );
    const stale = `its copy was confirmed at ${isoFromMs(at - 1)}, outside the bound`;
    expect(Object.fromEntries(reasons)).toEqual({
      "pull:1": `${stale}; its refresh did not finish inside the call, so the hub reads it in the background`,
      "pull:2": `${stale}; the hub's read-through allowance for the minute is spent, so it reads it in the background`,
      "pull:3": `${stale}; another read of it is in flight`,
      "pull:4": "the hub holds no copy of it",
    });
  });

  it("names a background read the hub could not schedule, and keeps the promise where the mark held", () => {
    const reasons = unheldReasons(
      {
        targets: [
          copy("pull:1", at - 1),
          copy("pull:2", at - 1),
          copy("pull:3", at - 1),
          copy("pull:4", at - 1),
        ],
        failures: [
          {
            index: 0,
            code: "unreachable",
            cause: "refresh-late",
            marked: false,
          },
          {
            index: 1,
            code: "rate-limited",
            cause: "read-through-budget",
            marked: false,
          },
          { index: 2, code: "unreachable", cause: "refresh-late" },
          {
            index: 3,
            code: "unreachable",
            cause: "refresh-late",
            marked: "no",
          },
        ],
      },
      [1, 2, 3, 4].map(pull),
      at,
    );
    const stale = `its copy was confirmed at ${isoFromMs(at - 1)}, outside the bound`;
    const scheduled = `${stale}; its refresh did not finish inside the call, so the hub reads it in the background`;
    expect(Object.fromEntries(reasons)).toEqual({
      "pull:1": `${stale}; its refresh did not finish inside the call, and the hub could not schedule a background read of it`,
      "pull:2": `${stale}; the hub's read-through allowance for the minute is spent, and the hub could not schedule a background read of it`,
      "pull:3": scheduled,
      "pull:4": scheduled,
    });
  });

  it("ignores malformed failure entries and names a failure without a cause by its code", () => {
    const reasons = unheldReasons(
      {
        targets: [null, null],
        failures: [
          "late",
          { index: 7, code: "unreachable", cause: "refresh-late" },
          { index: 0, code: 3, cause: "refresh-late" },
          { index: 1, code: "server-fault" },
        ],
      },
      [1, 2].map(pull),
      at,
    );
    expect(Object.fromEntries(reasons)).toEqual({
      "pull:1": "the hub holds no copy of it",
      "pull:2":
        "the hub holds no copy of it; its refresh failed (server-fault)",
    });
  });
});

describe("the reasons kept for a tick's concurrent reads", () => {
  const stale = `its copy was confirmed at ${isoFromMs(at - 1)}, outside the bound`;
  const late = `${stale}; its refresh did not finish inside the call, so the hub reads it in the background`;
  const lateAnswer = {
    targets: [copy("pull:5", at - 1)],
    failures: [{ index: 0, code: "unreachable", cause: "refresh-late" }],
  };
  const freshAnswer = { targets: [copy("pull:5", at)] };

  /** An open-pull read and a merges read of PR #5 in flight together, finishing in `order`, each remembered as it answers. */
  async function concurrently(
    order: readonly ("open" | "merges")[],
    answers: { open: unknown; merges: unknown },
  ) {
    const book = unheldBook();
    const gates = {
      open: Promise.withResolvers<void>(),
      merges: Promise.withResolvers<void>(),
    };
    const reads = (["open", "merges"] as const).map(async (part) => {
      await gates[part].promise;
      book.remember(
        REPOSITORY,
        [pull(5)],
        answers[part],
        at,
        part === "merges" ? "merges" : undefined,
      );
    });
    for (const part of order) {
      gates[part].resolve();
      await Promise.resolve();
    }
    await Promise.all(reads);
    return {
      open: book.get(REPOSITORY, "pull:5"),
      merges: book.get(REPOSITORY, "pull:5", "merges"),
    };
  }

  for (const order of [
    ["open", "merges"],
    ["merges", "open"],
  ] as const)
    it(`keeps each part's reasons its own when the ${order[0]} read finishes first`, async () => {
      expect(
        await concurrently(order, { open: lateAnswer, merges: freshAnswer }),
      ).toEqual({ open: late, merges: undefined });
      expect(
        await concurrently(order, { open: freshAnswer, merges: lateAnswer }),
      ).toEqual({ open: undefined, merges: late });
    });

  it("keeps a failed merges read's reason out of the open pull requests' reasons", () => {
    const book = unheldBook();
    book.remember(REPOSITORY, [pull(5)], lateAnswer, at, undefined);
    book.failed(REPOSITORY, [pull(5)], "the hub timed out", "merges");
    expect(book.get(REPOSITORY, "pull:5")).toBe(late);
    expect(book.get(REPOSITORY, "pull:5", "merges")).toBe("the hub timed out");
  });
});
