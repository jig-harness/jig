// What a release is never made from, as its maker is told on the command line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runProgram } from "./suite.ts";

let scratch: string;
let key: string;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "jig-release-"));
  key = join(scratch, "key.pem");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(key, privateKey.export({ format: "pem", type: "pkcs8" }));
  mkdirSync(join(scratch, "plugin", "runtime", "__tests__"), {
    recursive: true,
  });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test.each([
  ["a sequence below 1", ["--sequence", "0"], "a whole number from 1"],
  ["a sequence that is none", [], "a whole number from 1"],
  [
    "a plugin's source tree",
    ["--sequence", "1"],
    "pass the plugin/ folder that bun tools/packages/release/plugin.ts",
  ],
  [
    "a tool that Jig does not know",
    ["--sequence", "1", "--tool", "claude-code=<plugin>"],
    "is none of claude-code",
  ],
])("%s makes no release", async (_name, args, reason) => {
  const ran = await runProgram(
    process.execPath,
    [
      "--no-env-file",
      join(import.meta.dir, "release.ts"),
      ...["--key", key, "--out", join(scratch, "out")],
      ...["--plugin", join(scratch, "plugin")],
      ...args.map((arg) => arg.replace("<plugin>", join(scratch, "plugin"))),
    ],
    { cwd: scratch, env: { PATH: process.env.PATH ?? "", HOME: scratch } },
  );
  expectSpawnExit(ran, 2, reason);
  expect(ran.stderr).toContain(reason);
});

test("a folder that holds anything is refused, and what it holds stays", async () => {
  const out = join(scratch, "used");
  const kept = join(out, "dist", "kept.txt");
  mkdirSync(join(out, "dist"), { recursive: true });
  writeFileSync(kept, "a person's file\n");
  const ran = await runProgram(
    process.execPath,
    [
      "--no-env-file",
      join(import.meta.dir, "release.ts"),
      ...["--key", key, "--out", out, "--sequence", "1"],
      ...["--plugin", join(scratch, "plugin")],
    ],
    { cwd: scratch, env: { PATH: process.env.PATH ?? "", HOME: scratch } },
  );
  expectSpawnExit(ran, 2, "a used output folder");
  expect(ran.stderr).toContain("is not empty");
  expect(existsSync(kept)).toBe(true);
});
