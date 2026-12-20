// The loop that keeps measurements while the Hub runs: nobody has to ask for
// the totals of a finished day, and nobody has to clean up after it.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  createScriptedClock,
  type ScriptedClock,
} from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import {
  startMeasurementUpkeep,
  type UpkeepDefect,
} from "../../packages/hub/src/program/measurement-upkeep.ts";
import {
  ALPHA,
  DAY,
  lineOf,
  NOON,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const PASS = 600_000;

/** Let the loop finish its pass, which ends in a wait for the next one. */
async function rested(clock: ScriptedClock) {
  const deadline = performance.now() + 10_000;
  while (clock.pendingSleeps() === 0) {
    if (performance.now() > deadline) assert.fail("the pass did not end");
    await Bun.sleep(1);
  }
}

/** Let time pass, and then one more pass that sees all of it. */
async function later(clock: ScriptedClock, ms: number) {
  for (const step of [ms, PASS]) {
    await clock.advance(step);
    await rested(clock);
  }
}

const held = (f: Fixture) => ({
  evidence: f.db
    .query("SELECT count(*) AS n FROM observation WHERE p='work'")
    .get(),
  totals: f.db
    .query(
      "SELECT count(*) AS n FROM period_summary WHERE measure='input-tokens'",
    )
    .get(),
});

async function runningHub(f: Fixture) {
  const clock = createScriptedClock({ wallMs: NOON });
  const m = await startedHub(f, {
    get ms() {
      return clock.wallMs();
    },
  });
  await m.report(ALPHA, { usage: usageOf(lineOf()) });
  const faults: UpkeepDefect[] = [];
  const start = async () => {
    const upkeep = startMeasurementUpkeep({
      clock,
      storage: m.hub,
      onDefect: (fault) => faults.push(fault),
    });
    await rested(clock);
    return upkeep;
  };
  return { m, clock, start, faults };
}

test("a running Hub stores finished days and lets old evidence go until it stops", async () => {
  using f = recoveryFixture();
  const { m, clock, start, faults } = await runningHub(f);
  using _hub = m.hub;
  const first = await start();
  await later(clock, 0);
  expect(held(f)).toEqual({ evidence: { n: 1 }, totals: { n: 0 } });
  await later(clock, DAY);
  expect(held(f)).toEqual({ evidence: { n: 1 }, totals: { n: 1 } });
  await first[Symbol.asyncDispose]();
  expect(clock.pendingSleeps()).toBe(0);
  await clock.advance(28 * DAY);
  expect(held(f).evidence).toEqual({ n: 1 });
  await using _second = await start();
  await later(clock, 0);
  expect(held(f).evidence).toEqual({ n: 0 });
  expect(faults).toEqual([]);
});

test("a clock that jumped ends no evidence, and a closed store is reported", async () => {
  using f = recoveryFixture();
  const { m, clock, start, faults } = await runningHub(f);
  using hub = m.hub;
  // The clock is wrong at the start and set right soon after, and then jumps.
  clock.stepWall(100 * DAY);
  await using _upkeep = await start();
  for (const days of [-100, 100]) {
    clock.stepWall(days * DAY);
    await clock.advance(PASS);
    await rested(clock);
    expect(held(f)).toEqual({ evidence: { n: 1 }, totals: { n: 0 } });
  }
  // One skipped pass is nothing to report, and the second in a row is.
  expect(faults).toEqual([{ cause: "time-untrusted" }]);
  await clock.advance(PASS);
  await rested(clock);
  expect(faults).toHaveLength(1);
  clock.stepWall(DAY);
  await clock.advance(PASS);
  await rested(clock);
  expect(faults).toHaveLength(1);
  await hub.stop();
  await clock.advance(PASS);
  await rested(clock);
  expect(faults).toHaveLength(2);
});

test("a step that fails is reported with its partition", async () => {
  const clock = createScriptedClock({ wallMs: NOON });
  const faults: UpkeepDefect[] = [];
  await using _upkeep = startMeasurementUpkeep({
    clock,
    storage: {
      measuredPartitions: () => ["repo:one", "work"],
      maintainMeasurements: (partition) =>
        partition === "work"
          ? Promise.resolve({ ok: false, code: "recovery-paused" })
          : Promise.reject(new TypeError("broken")),
    },
    onDefect: (fault) => faults.push(fault),
  });
  await rested(clock);
  await later(clock, 0);
  expect(faults.slice(0, 2)).toEqual([
    { partition: "repo:one", cause: expect.any(String) },
    { partition: "work", cause: "recovery-paused" },
  ]);
});

test("upkeep continues through a full scan batch that wrote nothing", async () => {
  const clock = createScriptedClock({ wallMs: NOON });
  let steps = 0;
  await using _upkeep = startMeasurementUpkeep({
    clock,
    storage: {
      measuredPartitions: () => ["work"],
      async maintainMeasurements() {
        steps += 1;
        return steps === 1
          ? { ok: true, changed: false, more: true }
          : { ok: true, changed: false };
      },
    },
    onDefect: (fault) => assert.fail(fault.cause),
  });
  await rested(clock);
  await clock.advance(PASS);
  await rested(clock);
  expect(steps).toBe(2);
});
