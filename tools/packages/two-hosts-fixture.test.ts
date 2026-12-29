// Scope: deterministic checks for the two-hosts clock helper (`inMinutes`):
// advances when idle, pauses through a live publication, and ignores expired
// reservations and writes that the test knows are waiting to be reconciled.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasEffectInFlight,
  hasHarnessProbe,
  stepWhileIdle,
} from "./two-hosts-clock.ts";

function withEffectDb(
  run: (databasePath: string, db: Database) => void | Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-two-hosts-clock-"));
  const databasePath = join(dir, "hub.sqlite");
  const db = new Database(databasePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(
    "CREATE TABLE effect (p TEXT NOT NULL, reservation TEXT NOT NULL, status TEXT NOT NULL, expires_ms INTEGER NOT NULL, work_id TEXT NOT NULL DEFAULT 'issue')",
  );
  return Promise.resolve()
    .then(() => run(databasePath, db))
    .finally(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

test("the clock guard tracks live writes beside the Hub writer", async () => {
  expect(
    hasEffectInFlight("/nonexistent/jig-two-hosts/hub.sqlite", 1_000),
  ).toBe(false);
  await withEffectDb((databasePath, db) => {
    const insert = db.query(
      "INSERT INTO effect(p,reservation,status,expires_ms) VALUES (?, ?, ?, ?)",
    );
    const setStatus = db.query(
      "UPDATE effect SET status = ? WHERE reservation = ?",
    );
    expect(hasEffectInFlight(databasePath, 1_000)).toBe(false);

    insert.run("work", "res-1", "reserved", 61_000);
    expect(hasEffectInFlight(databasePath, 1_000)).toBe(true);
    expect(hasEffectInFlight(databasePath, 60_999)).toBe(true);
    // Expired reservation no longer blocks clock steps.
    expect(hasEffectInFlight(databasePath, 61_000)).toBe(false);

    setStatus.run("possibly-sent", "res-1");
    expect(hasEffectInFlight(databasePath, 61_000)).toBe(true);
    const reconciling = new Set(["res-1"]);
    expect(hasEffectInFlight(databasePath, 61_000, reconciling)).toBe(false);
    insert.run("work", "another", "reserved", 90_000);
    expect(hasEffectInFlight(databasePath, 61_000, reconciling)).toBe(true);
    setStatus.run("possibly-sent", "another");
    expect(hasEffectInFlight(databasePath, 61_000, reconciling)).toBe(true);
    db.query("DELETE FROM effect WHERE reservation = 'another'").run();

    for (const status of ["confirmed-applied", "abandoned"]) {
      setStatus.run(status, "res-1");
      expect(hasEffectInFlight(databasePath, 1_000)).toBe(false);
    }

    // Non-work partitions do not block the work clock.
    insert.run("other", "res-2", "reserved", 90_000);
    expect(hasEffectInFlight(databasePath, 1_000)).toBe(false);
  });
});

test("stepWhileIdle advances the clock up to maxWaitMs when idle", async () => {
  const steps: number[] = [];
  let nowMs = 1_000;
  const done = Promise.withResolvers<string>();
  const running = stepWhileIdle(done.promise, {
    isBusy: () => false,
    advance: (ms) => {
      nowMs += ms;
      steps.push(ms);
      if (steps.length === 4) done.resolve("ok");
    },
    stepMs: 15_000,
    waitMs: 5,
    maxWaitMs: 60_000,
  });
  expect(await running).toBe("ok");
  expect(steps).toEqual([15_000, 15_000, 15_000, 15_000]);
  expect(nowMs).toBe(61_000);
});

test("stepWhileIdle pauses through consumption and resumes after the write is settled", async () => {
  await withEffectDb(async (databasePath, db) => {
    let nowMs = 1_000;
    const steps: number[] = [];
    db.query(
      "INSERT INTO effect(p,reservation,status,expires_ms) VALUES (?, ?, ?, ?)",
    ).run("work", "res-open", "reserved", nowMs + 60_000);
    const done = Promise.withResolvers<string>();
    let polls = 0;
    let sampled = Promise.withResolvers<void>();
    const running = stepWhileIdle(done.promise, {
      isBusy: () => {
        const busy = hasEffectInFlight(databasePath, nowMs);
        if (!busy || ++polls === 6) sampled.resolve();
        return busy;
      },
      advance: (ms) => {
        nowMs += ms;
        steps.push(ms);
        if (steps.length === 2) done.resolve("resumed");
      },
      stepMs: 15_000,
      waitMs: 10,
      maxWaitMs: 60_000,
    });
    await sampled.promise;
    expect(steps).toEqual([]);
    expect(nowMs).toBe(1_000);

    polls = 0;
    sampled = Promise.withResolvers<void>();
    db.query("UPDATE effect SET status = ? WHERE reservation = ?").run(
      "possibly-sent",
      "res-open",
    );
    await sampled.promise;
    expect(steps).toEqual([]);

    db.query("UPDATE effect SET status = ? WHERE reservation = ?").run(
      "confirmed-applied",
      "res-open",
    );
    expect(await running).toBe("resumed");
    expect(steps).toEqual([15_000, 15_000]);
    expect(nowMs).toBe(31_000);
  });
});

test("stepWhileIdle default step stays below the handshake and Hub read deadlines", async () => {
  const steps: number[] = [];
  const done = Promise.withResolvers<string>();
  const running = stepWhileIdle(done.promise, {
    isBusy: () => false,
    advance: (ms) => {
      steps.push(ms);
      if (steps.length === 2) done.resolve("ok");
    },
    waitMs: 5,
    maxWaitMs: 60_000,
  });
  expect(await running).toBe("ok");
  expect(steps).toHaveLength(2);
  for (const step of steps) {
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThan(5_000);
  }
});

test("stepWhileIdle pauses while a pre-claim harness probe is running", async () => {
  expect(hasHarnessProbe("/nonexistent/jig-two-hosts-probe")).toBe(false);
  const scratch = mkdtempSync(join(tmpdir(), "jig-two-hosts-scratch-"));
  try {
    expect(hasHarnessProbe(scratch)).toBe(false);
    const unrelated = mkdtempSync(join(scratch, "other-"));
    expect(hasHarnessProbe(scratch)).toBe(false);
    rmSync(unrelated, { recursive: true, force: true });

    const probe = mkdtempSync(join(scratch, "jig-probe-"));
    expect(hasHarnessProbe(scratch)).toBe(true);
    const steps: number[] = [];
    const done = Promise.withResolvers<string>();
    let polls = 0;
    const sampled = Promise.withResolvers<void>();
    const running = stepWhileIdle(done.promise, {
      isBusy: () => {
        const busy = hasHarnessProbe(scratch);
        if (busy && ++polls === 5) sampled.resolve();
        return busy;
      },
      advance: (ms) => {
        steps.push(ms);
        if (steps.length === 2) done.resolve("resumed");
      },
      waitMs: 5,
      maxWaitMs: 60_000,
    });
    await sampled.promise;
    expect(steps).toEqual([]);

    rmSync(probe, { recursive: true, force: true });
    expect(hasHarnessProbe(scratch)).toBe(false);
    expect(await running).toBe("resumed");
    expect(steps).toHaveLength(2);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.each([
  {
    label: "default budget and step",
    expectedBudget: 240_000,
    expectedFinalStep: 2_000,
  },
  {
    label: "non-multiple step and budget",
    stepMs: 4_000,
    maxWaitMs: 10_000,
    expectedBudget: 10_000,
    expectedFinalStep: 2_000,
  },
  {
    label: "step larger than budget",
    stepMs: 5_000,
    maxWaitMs: 3_000,
    expectedBudget: 3_000,
    expectedFinalStep: 3_000,
  },
] as readonly {
  readonly label: string;
  readonly stepMs?: number;
  readonly maxWaitMs?: number;
  readonly expectedBudget: number;
  readonly expectedFinalStep: number;
}[])(
  "stepWhileIdle clamps the final step to the remaining budget ($label)",
  async ({ stepMs, maxWaitMs, expectedBudget, expectedFinalStep }) => {
    const steps: number[] = [];
    let total = 0;
    const done = Promise.withResolvers<string>();
    const reached = Promise.withResolvers<void>();
    const running = stepWhileIdle(done.promise, {
      isBusy: () => false,
      advance: (ms) => {
        steps.push(ms);
        total += ms;
        if (total >= expectedBudget) reached.resolve();
      },
      waitMs: 0,
      ...(stepMs === undefined ? {} : { stepMs }),
      ...(maxWaitMs === undefined ? {} : { maxWaitMs }),
    });
    await reached.promise;
    await Bun.sleep(20);
    done.resolve("stopped");
    expect(await running).toBe("stopped");
    expect(steps.reduce((sum, step) => sum + step, 0)).toBe(expectedBudget);
    expect(steps.at(-1)).toBe(expectedFinalStep);
  },
);
