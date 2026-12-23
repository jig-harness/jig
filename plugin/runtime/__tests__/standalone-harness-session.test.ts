// The launcher's stop-signal forwarding: a signal that reaches it while the
// harness is being started is passed on to the harness rather than ending the
// launcher and leaving the harness running.
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";

const session = resolve(import.meta.dir, "..", "standalone-harness-session.ts");
const config = resolve(import.meta.dir, "..", "bunfig.toml");

test.skipIf(
  skipsOnWindows(
    "file-system",
    "the launcher requires verifiable POSIX file ownership",
  ),
)("passes a stop signal on when it arrives while the harness starts", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${config}`,
      "-e",
      `
const { mock } = await import("bun:test");
const { createHash } = await import("node:crypto");
const { EventEmitter } = await import("node:events");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const dir = mkdtempSync(join(tmpdir(), "jig-invoke-"));
try {
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const bin = join(dir, "harness");
  const bytes = "#!/bin/sh\\n";
  writeFileSync(bin, bytes, { mode: 0o700 });
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const actual = await import("node:child_process");
  const killed = [];
  let child;
  mock.module("node:child_process", () => ({
    ...actual,
    spawn() {
      child = Object.assign(new EventEmitter(), {
        kill(signal) { killed.push(signal); return true; },
      });
      process.emit("SIGTERM", "SIGTERM");
      return child;
    },
  }));
  const { invoke } = await import(${JSON.stringify(session)});
  const started = invoke(
    { path: bin, digest, manifestDigest: "manifest" },
    ["run"],
    { cwd, env: { PATH: "", JIG_HOME: join(dir, "home") } },
  );
  child.emit("exit", 9, null);
  const outcome = await started;
  console.log(JSON.stringify({ outcome, killed }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  expectSpawnExit(result, 0);
  expect(result.stderr.toString()).toBe("");
  expect(JSON.parse(result.stdout.toString())).toEqual({
    outcome: { ok: true, value: 9 },
    killed: ["SIGTERM"],
  });
});
