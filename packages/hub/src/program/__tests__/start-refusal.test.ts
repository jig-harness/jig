import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contention, HubStorageError } from "../../storage/connection.ts";
import { atStep, diagnostic, Refusal } from "../failure.ts";
import { createStartupLog, type StartupStep } from "../startup-log.ts";

const startup = createStartupLog({
  clock: { monotonicMs: () => 0 },
  log: () => undefined,
  sinceMs: 0,
  refused: atStep,
});

async function printed(step: StartupStep, error: unknown) {
  try {
    await startup.step(step, () => {
      throw error;
    });
  } catch (refusal) {
    return diagnostic(refusal);
  }
  return undefined;
}

/** An error whose message must never be printed. */
const coded = (code: string) =>
  Object.assign(new Error("secret-table at /secret/path"), { code });

/** What a decision answers when another connection holds SQLite's lock. */
function lockedDecision() {
  const folder = mkdtempSync(join(tmpdir(), "hub-start-refusal-"));
  try {
    const path = join(folder, "store.sqlite");
    using holder = new Database(path);
    holder.run("BEGIN EXCLUSIVE");
    using db = new Database(path);
    try {
      db.run("BEGIN IMMEDIATE");
    } catch (error) {
      return contention(error);
    }
    throw new Error("the lock did not hold");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("a start that cannot read its storage names the step and the problem only", async () => {
  const busy = new HubStorageError("storage-error", "secret-table", {
    cause: coded("SQLITE_BUSY_RECOVERY"),
  });
  expect(
    await printed("startup.verify", new Refusal("storage-unavailable", busy)),
  ).toBe(
    "storage-unavailable: startup.verify failed with SQLITE_BUSY_RECOVERY. Another program kept the database locked. End it, then start the Hub again",
  );
  // A decision that met the same lock, on SQLite and on PostgreSQL.
  for (const [cause, code] of [
    [lockedDecision(), "SQLITE_BUSY"],
    [{ ok: false, code: "busy" }, "busy"],
  ] as const)
    expect(
      await printed(
        "startup.sources",
        new Refusal("storage-unavailable", cause),
      ),
    ).toBe(
      `storage-unavailable: startup.sources failed with ${code}. Another program kept the database locked. End it, then start the Hub again`,
    );
  for (const [cause, problem] of [
    [coded("SQLITE_CANTOPEN"), "SQLITE_CANTOPEN"],
    [coded("EACCES"), "EACCES"],
    [
      new HubStorageError("invalid-database", "secret-table"),
      "invalid-database",
    ],
    [{ ok: false, code: "recovery-paused" }, "recovery-paused"],
    [coded("/secret/path"), "an unknown problem"],
    [new Error("/secret/path"), "an unknown problem"],
    [undefined, "an unknown problem"],
  ] as const)
    expect(
      await printed(
        "startup.recovery",
        new Refusal("storage-unavailable", cause),
      ),
    ).toBe(`storage-unavailable: startup.recovery failed with ${problem}`);
});

test("a start keeps every other refusal as it is", async () => {
  for (const error of [
    new Refusal("unprovisioned-database"),
    Refusal.restore(),
    new Refusal("storage-unavailable", undefined, "already told"),
    new Error("/secret/path"),
  ])
    expect(await printed("startup.verify", error)).toBe(diagnostic(error));
});
