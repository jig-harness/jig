import { SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { HubStorageError } from "../../storage/connection.ts";
import { diagnostic, Refusal } from "../failure.ts";
import { createStartupLog } from "../startup-log.ts";

const startup = createStartupLog({
  clock: { monotonicMs: () => 0 },
  log: () => undefined,
  sinceMs: 0,
});

async function printed(
  step: "startup.verify" | "startup.recovery",
  error: unknown,
) {
  try {
    await startup.step(step, () => {
      throw error;
    });
  } catch (refusal) {
    return diagnostic(refusal);
  }
  return undefined;
}

function sqliteError(code: string) {
  return Object.assign(Object.create(SQLiteError.prototype), {
    message: "secret-table at /secret/path",
    code,
  });
}

test("a start that cannot read its storage names the step and the problem only", async () => {
  const busy = new HubStorageError("storage-error", "secret-table", {
    cause: sqliteError("SQLITE_BUSY_RECOVERY"),
  });
  expect(
    await printed("startup.verify", new Refusal("storage-unavailable", busy)),
  ).toBe(
    "storage-unavailable: startup.verify failed with SQLITE_BUSY_RECOVERY. Another program kept the database locked. End it, then start the Hub again",
  );
  for (const [cause, problem] of [
    [sqliteError("SQLITE_CANTOPEN"), "SQLITE_CANTOPEN"],
    [Object.assign(new Error("/secret/path"), { code: "EACCES" }), "EACCES"],
    [
      new HubStorageError("invalid-database", "secret-table"),
      "invalid-database",
    ],
    [{ ok: false, code: "recovery-paused" }, "recovery-paused"],
    [
      Object.assign(new Error("x"), { code: "/secret/path" }),
      "an unknown problem",
    ],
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
