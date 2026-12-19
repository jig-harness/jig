import assert from "node:assert/strict";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

export function checkOutput(directory: string) {
  const run = Bun.spawnSync(
    [process.execPath, "--no-env-file", "--no-install", "main.js"],
    {
      cwd: directory,
      env: {},
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    },
  );
  expectSpawnExit(run, 0);
  assert.equal(run.stdout.toString(), '{"done":true}\n');
  const lines = run.stderr.toString().split("\n");
  assert.equal(lines.pop(), "");
  const events = lines.map((line) => JSON.parse(line));
  assert.deepEqual(events.pop(), { name: "logging-failed" });
  assert.deepEqual(events, [
    {
      name: "hub.job.failed",
      code: "deadline-passed",
      traceId: "2".repeat(32),
      spanId: "b".repeat(16),
    },
    {
      name: "hub.job.failed",
      code: "unavailable",
      traceId: "1".repeat(32),
      spanId: "a".repeat(16),
    },
  ]);

  console.log(
    "Interleaved contexts, structured stderr and stdout passed.",
  );
}
