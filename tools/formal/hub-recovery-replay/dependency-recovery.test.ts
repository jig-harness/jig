// Scope: the model of dependency recovery against the real hold store: every
// transition of the model, an old success after a restart, a restore, a
// replaced and an expired permit, and the proof that the replay notices each
// broken guard.
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { loadIndex } from "../hub-models/index-file.ts";
import { sha256 } from "../hub-models/catalog-ops.ts";
import {
  coveringTraces,
  replay,
  SEEDED_FAULTS,
  withBrokenGuard,
} from "./dependency-recovery.ts";

const root = resolve(import.meta.dir, "../../..");
/** The model whose rules the adapter writes out. A changed model needs a look
 * at them. */
const MODEL_SHA256 =
  "fa478df460a50292b24580fc0d380160d968d265184756de142e6e0f31604e92";

function rule() {
  const { index, problems } = loadIndex(root);
  const found = index?.rules.find(({ id }) => id === "dependency-recovery");
  if (!found) throw new TypeError(problems.join("\n"));
  return found;
}

test("the adapter follows the indexed model and seeds each of its faults", async () => {
  const { model, faults } = rule();
  expect(sha256(await Bun.file(join(root, model.path)).text())).toBe(
    MODEL_SHA256,
  );
  expect(new Set(SEEDED_FAULTS.map(({ id }) => id))).toEqual(
    new Set(faults.map(({ id }) => id)),
  );
});

describe.each(["restart", "restore"] as const)("with a %s", (restart) => {
  test("every transition of the model leaves the store in the model's state", async () => {
    const traces = coveringTraces();
    const actions = traces.flat().map((action) => JSON.stringify(action));
    // Every action of the model is taken, and each permit closes the hold once.
    for (const action of [
      "placeHold",
      "grantLease",
      "expireLease",
      "restart",
      "probeSucceeds",
      { deliver: 1 },
      { deliver: 2 },
      { deliver: 3 },
    ])
      expect(actions).toContain(JSON.stringify(action));
    for (const trace of traces)
      expect({ trace, differs: await replay(trace, restart) }).toEqual({
        trace,
        differs: undefined,
      });
  }, 60_000);
});

test.each(
  SEEDED_FAULTS.map((fault) => [fault.id, fault.restart, fault] as const),
)(
  "the replay notices %s after a %s when its guard is broken",
  async (_, restart, { trace, delivered, replacements }) => {
    expect(await replay(trace, restart)).toBeUndefined();
    const differs = await withBrokenGuard(root, replacements, (driver) =>
      replay(trace, restart, driver),
    );
    // The success that the model refuses closed the hold after the last action.
    expect(differs).toMatchObject({
      at: trace.length - 1,
      delivered,
      expected: { held: true },
      stored: { held: false },
    });
  },
  30_000,
);

test("each guard against an old success after a restore holds alone", async () => {
  const fault = SEEDED_FAULTS.find(({ restart }) => restart === "restore");
  if (!fault) throw new TypeError("no fault is seeded for a restore");
  expect(fault.replacements).toHaveLength(3);
  // With one guard left, whichever it is, the old success still does nothing.
  for (const kept of fault.replacements) {
    const differs = await withBrokenGuard(
      root,
      fault.replacements.filter((replacement) => replacement !== kept),
      (driver) => replay(fault.trace, fault.restart, driver),
    );
    expect(differs).toBeUndefined();
  }
}, 60_000);
