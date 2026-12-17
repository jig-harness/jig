import assert from "node:assert/strict";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { otlpLogs } from "../../../plugin/hub/process/otlp.ts";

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

  // Check the released log encoder's field mapping independently of LogTape.
  const body = otlpLogs(
    events.map(({ code, traceId, spanId }) => ({
      kind: "event",
      name: "hub.job.failed",
      code,
      at: 1,
      unit: "job",
      fields: { traceId, spanId },
    })),
    "trial",
  );
  const json = JSON.stringify(body);
  assert(!json.includes("trial-only-private-value"));
  const logs = JSON.parse(json).resourceLogs[0].scopeLogs[0].logRecords;
  assert.equal(logs.length, events.length);
  for (const [index, event] of events.entries()) {
    assert.equal(logs[index].body.stringValue, event.name);
    assert.deepEqual(logs[index].attributes, [
      { key: "jig.kind", value: { stringValue: "event" } },
      { key: "jig.unit", value: { stringValue: "job" } },
      { key: "jig.code", value: { stringValue: event.code } },
      { key: "traceId", value: { stringValue: event.traceId } },
      { key: "spanId", value: { stringValue: event.spanId } },
    ]);
  }
  console.log(
    "Interleaved contexts, structured stderr, stdout and OTLP attributes passed.",
  );
}
