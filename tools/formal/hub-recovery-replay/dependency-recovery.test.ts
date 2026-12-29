// Scope: the model of dependency recovery against the real hold store: every
// transition of the model, an old success after a restart, a restore, a
// replaced and an expired permit, and the proof that the replay notices each
// broken guard.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { recoveryFixture } from "../../design/hub-storage-recovery-fixture.ts";
import { loadIndex } from "../hub-models/index-file.ts";
import { sha256 } from "../hub-models/catalog-ops.ts";
import {
  type Action,
  coveringTraces,
  openTraceStore,
  prepareReplayTemplate,
  replay,
  type ReplayTemplate,
  SEEDED_FAULTS,
  withBrokenGuard,
} from "./dependency-recovery.ts";
import * as production from "./hold-driver.ts";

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

let template: ReplayTemplate | undefined;

beforeAll(() => {
  template = prepareReplayTemplate();
});

afterAll(() => {
  template?.[Symbol.dispose]();
});

test("prepareReplayTemplate skips the file template on PostgreSQL and falls back when absent", () => {
  expect(prepareReplayTemplate(true)).toBeUndefined();
  const missingTemplate: ReplayTemplate = {
    dir: join(root, "nonexistent-template-dir"),
    hubPath: join(root, "nonexistent-template-dir", "hub.sqlite"),
    partitions: [],
    [Symbol.dispose]() {
      // No directory is created for the missing-template probe.
    },
  };
  let fallbackUsed = false;
  using store = openTraceStore(
    missingTemplate,
    false,
    (scratchRoot) => {
      fallbackUsed = true;
      return recoveryFixture(scratchRoot);
    },
    true,
  );
  expect(fallbackUsed).toBe(true);
  expect(store.backup).toBeUndefined();
});

test("a failed backup removes its fallback fixture folder", () => {
  let createdDir = "";
  expect(() => {
    openTraceStore(undefined, true, (scratchRoot) => {
      const f = recoveryFixture(scratchRoot);
      createdDir = f.dir;
      return {
        ...f,
        db: {
          query() {
            return {
              run() {
                throw new Error("simulated backup failure");
              },
            };
          },
        } as unknown as typeof f.db,
        [Symbol.dispose]: () => f[Symbol.dispose](),
      };
    });
  }).toThrow("simulated backup failure");
  expect(createdDir).not.toBe("");
  expect(existsSync(createdDir)).toBe(false);
});

test("restart mode creates no backup database while restore mode prepares one", async () => {
  const trace: readonly Action[] = ["placeHold", "restart"];
  const sawBackup: boolean[] = [];
  const spyDriver: Pick<typeof production, "startOwner"> = {
    startOwner(fixture, clock, options) {
      sawBackup.push(
        existsSync(join(dirname(fixture.config.databasePath), "backup.sqlite")),
      );
      return production.startOwner(fixture, clock, options);
    },
  };
  expect(
    await replay(trace, "restart", spyDriver, { template }),
  ).toBeUndefined();
  expect(sawBackup).toEqual([false, false]);
  sawBackup.length = 0;
  expect(await replay(trace, "restart", spyDriver)).toBeUndefined();
  expect(sawBackup).toEqual([false, false]);
  sawBackup.length = 0;
  expect(
    await replay(trace, "restore", spyDriver, { template }),
  ).toBeUndefined();
  expect(sawBackup).toEqual([true, true]);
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
      expect({
        trace,
        differs: await replay(trace, restart, undefined, { template }),
      }).toEqual({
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
    expect(
      await replay(trace, restart, undefined, { template }),
    ).toBeUndefined();
    const differs = await withBrokenGuard(root, replacements, (driver) =>
      replay(trace, restart, driver, { template }),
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
      (driver) => replay(fault.trace, fault.restart, driver, { template }),
    );
    expect(differs).toBeUndefined();
  }
}, 60_000);
