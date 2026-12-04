/**
 * The process adapter's change wait port, and the host listener's timeouts
 * a held `changes` call needs: a bump wakes only the calls held on its
 * partition, a held call re-checks storage on its own, the hold ends on
 * time or when the unit stops, and the host listener's connections outlast
 * the call's 60-second deadline.
 */
import { expect, test } from "bun:test";
import { CHANGES_DEADLINE_MS } from "../../core/change-request.ts";
import type { UnitContext } from "../../core/unit.ts";
import { processChanges } from "../changes.ts";
import { idleSeconds } from "../listeners.ts";

const clock = { now: () => 1_800_000_000_000 };
const unit = (signal = new AbortController().signal): UnitContext => ({
  unit: "test:changes",
  signal,
  deadlineAt: clock.now() + 60_000,
});

test("a bump wakes the calls held on its partition and no other", async () => {
  const changes = processChanges({ clock }, 60_000);
  const woken: string[] = [];
  const held = ["repo:acme/one", "repo:acme/two"].map((partition) =>
    changes
      .wait(unit(), [partition], clock.now() + 30_000)
      .then((end) => woken.push(`${partition}:${end}`)),
  );
  changes.moved(["repo:acme/one"]);
  await held[0];
  expect(woken).toEqual(["repo:acme/one:moved"]);
  changes.moved(["repo:acme/two"]);
  await Promise.all(held);
  expect(woken).toEqual(["repo:acme/one:moved", "repo:acme/two:moved"]);
});

test("a held call re-checks on its own, ends at its hold, and ends when its unit stops", async () => {
  const changes = processChanges({ clock }, 20);
  expect(await changes.wait(unit(), ["directory"], clock.now() + 10_000)).toBe(
    "moved",
  );
  expect(await changes.wait(unit(), ["directory"], clock.now() + 10)).toBe(
    "elapsed",
  );
  expect(await changes.wait(unit(), ["directory"], clock.now())).toBe(
    "elapsed",
  );
  const stop = new AbortController();
  const stopped = processChanges({ clock }, 60_000).wait(
    unit(stop.signal),
    ["directory"],
    clock.now() + 30_000,
  );
  stop.abort();
  expect(await stopped).toBe("elapsed");
});

test("the host listener's connections outlast a held call's deadline", () => {
  expect(idleSeconds({})).toBe(10);
  expect(
    idleSeconds({ longCalls: { "/v1/changes": CHANGES_DEADLINE_MS } }) * 1000,
  ).toBeGreaterThan(CHANGES_DEADLINE_MS);
});
