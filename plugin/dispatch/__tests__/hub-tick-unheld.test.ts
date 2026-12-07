/**
 * dispatch: why the hub's answer to a host's `read` leaves a target unheld
 * (`lib/hub-tick.ts`): the copy it holds and when it was confirmed, and the
 * `cause` of the answer's `failures` entry, read tolerantly, so the tick can
 * name the reason on its receipt.
 */
import { describe, expect, it } from "bun:test";
import { isoFromMs } from "../../shared/time.ts";
import { unheldReasons } from "../lib/hub-tick.ts";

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
