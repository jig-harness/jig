// Scope: the installed poller and a running Hub with real storage. A poller
// killed on either side of the Hub's answer loses nothing and repeats nothing.
import { expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import { enrollConnector, openRows } from "./hub-connector-fixture.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";

test("a poller killed before or after the Hub's answer leaves no duplicate and no gap", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const cwd = scratch.directory;
  await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/integration",
    join(cwd, "installed"),
  );
  copyFileSync(
    join(import.meta.dirname, "integration-hub-fixture.ts"),
    join(cwd, "run.ts"),
  );
  await using hub = await openHub(scratch, "hub");
  const { enrollmentFile, hostId } = await enrollConnector(scratch, hub);
  using rows = openRows(hub);
  const env = installEnv(cwd, join(cwd, "denied.log"));
  async function run(phase: string) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        "run.ts",
        phase,
        enrollmentFile,
        hostId,
      ],
      { cwd, env, timeout: 15_000, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    const { exitCode, signalCode } = child;
    return { exitCode, signalCode, stdout, stderr };
  }
  const pending = () =>
    JSON.parse(readFileSync(join(cwd, "checkpoint"), "utf8")).pending?.request
      .id;

  expectSpawnKilled(await run("before"), "before");
  expect(rows.observed()).toEqual([]);
  const saved = pending();
  expect(saved).toBeString();

  expectSpawnKilled(await run("accepted"), "accepted");
  // The Hub has the report, and the poller does not know it.
  expect(rows.observed()).toEqual([["first", 1]]);
  expect(pending()).toBe(saved);

  expectSpawnExit(await run("resume"), 0, "resume");
  expect(rows.observed()).toEqual([
    ["first", 1],
    ["second", 1],
  ]);
  const replies = readFileSync(join(cwd, "replies"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(replies).toHaveLength(3);
  expect(replies[1]).toEqual(replies[0]);
  expect(replies[0]).toMatchObject({
    replyTo: saved,
    payload: { acceptedCount: 1 },
  });
  expect(replies[2]).toMatchObject({ payload: { acceptedCount: 1 } });
}, 60_000);
