import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { releaseKeysProblem } from "./check-release-keys.ts";

const key = () =>
  generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .toString("base64");
const run = (...args: string[]) =>
  Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "check-release-keys.ts"), ...args],
    { stderr: "pipe" },
  );

test("a publication fails while one of the keys is missing, and passes with both", () => {
  const folder = mkdtempSync(join(tmpdir(), "jig-release-keys-"));
  const file = join(folder, "keys.json");
  const main = key();
  const spare = key();
  const missing = "NOT-PUBLISHED-YET";
  try {
    for (const [keys, code] of [
      [{ main: missing, spare: missing }, 1],
      [{ main, spare: missing }, 1],
      [{ main: missing, spare }, 1],
      [{ main, spare: main }, 1],
      [{ main }, 1],
      [{ main, spare }, 0],
    ] as const) {
      writeFileSync(file, JSON.stringify(keys));
      expectSpawnExit(run(file), code, JSON.stringify(keys));
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  expect(releaseKeysProblem("{")).toBe("it is not JSON");
  expect(releaseKeysProblem("null")).toContain("a main and a spare key");
});

test("without a name it reads the one file that holds the keys", () => {
  const text = readFileSync(
    join(import.meta.dir, "../packages/harness/release-keys.json"),
    "utf8",
  );
  expectSpawnExit(run(), releaseKeysProblem(text) === undefined ? 0 : 1);
});
