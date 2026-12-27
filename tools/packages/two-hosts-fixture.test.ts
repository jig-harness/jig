// Scope: deterministic checks for the two-hosts clock helper (`inMinutes`):
// advances when idle, pauses while the Hub holds an open effect reservation,
// and ignores expired, consumed, or non-work rows.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasOpenReservation, stepWhileIdle } from "./two-hosts-fixture.ts";

function withEffectDb(
  run: (databasePath: string, db: Database) => void | Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-two-hosts-clock-"));
  const databasePath = join(dir, "hub.sqlite");
  const db = new Database(databasePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(
    "CREATE TABLE effect (p TEXT NOT NULL, reservation TEXT NOT NULL, status TEXT NOT NULL, expires_ms INTEGER NOT NULL)",
  );
  return Promise.resolve()
    .then(() => run(databasePath, db))
    .finally(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

test("hasOpenReservation detects active work reservations while the Hub writer stays open", async () => {
  expect(
    hasOpenReservation("/nonexistent/jig-two-hosts/hub.sqlite", 1_000),
  ).toBe(false);
  await withEffectDb((databasePath, db) => {
    expect(hasOpenReservation(databasePath, 1_000)).toBe(false);

    db.query("INSERT INTO effect VALUES (?, ?, ?, ?)").run(
      "work",
      "res-1",
      "reserved",
      61_000,
    );
    expect(hasOpenReservation(databasePath, 1_000)).toBe(true);
    expect(hasOpenReservation(databasePath, 60_999)).toBe(true);
    // Expired reservation no longer blocks clock steps.
    expect(hasOpenReservation(databasePath, 61_000)).toBe(false);

    // Consumed, applied, or abandoned effects are no longer open reservations.
    for (const status of ["possibly-sent", "confirmed-applied", "abandoned"]) {
      db.query("UPDATE effect SET status = ? WHERE reservation = ?").run(
        status,
        "res-1",
      );
      expect(hasOpenReservation(databasePath, 1_000)).toBe(false);
    }

    // Non-work partitions do not block the work clock.
    db.query("INSERT INTO effect VALUES (?, ?, ?, ?)").run(
      "other",
      "res-2",
      "reserved",
      90_000,
    );
    expect(hasOpenReservation(databasePath, 1_000)).toBe(false);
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

test("stepWhileIdle pauses while a reservation is open and resumes after consume", async () => {
  await withEffectDb(async (databasePath, db) => {
    let nowMs = 1_000;
    const steps: number[] = [];
    db.query("INSERT INTO effect VALUES (?, ?, ?, ?)").run(
      "work",
      "res-open",
      "reserved",
      nowMs + 60_000,
    );
    const done = Promise.withResolvers<string>();
    const running = stepWhileIdle(done.promise, {
      isBusy: () => hasOpenReservation(databasePath, nowMs),
      advance: (ms) => {
        nowMs += ms;
        steps.push(ms);
        if (steps.length === 2) done.resolve("resumed");
      },
      stepMs: 15_000,
      waitMs: 10,
      maxWaitMs: 60_000,
    });
    // Hold the reservation open across several wait ticks (as in a slow push).
    await Bun.sleep(60);
    expect(steps).toEqual([]);
    expect(nowMs).toBe(1_000);

    // Consume the reservation: the helper now resumes advancing.
    db.query("UPDATE effect SET status = ? WHERE reservation = ?").run(
      "possibly-sent",
      "res-open",
    );
    expect(await running).toBe("resumed");
    expect(steps).toEqual([15_000, 15_000]);
    expect(nowMs).toBe(31_000);
  });
});
