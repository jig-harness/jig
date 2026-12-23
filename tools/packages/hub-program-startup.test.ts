import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollmentPrograms } from "./hub-enrollment-programs.ts";
import { withProgram } from "./hub-program-install.ts";

const unexpectedReady = async () => assert.fail("Hub reported listeners");

test("a Hub that exits before opening its listeners reports its exit and stderr", async () => {
  await withProgram(async ({ serve }) => {
    await expect(serve(unexpectedReady)).rejects.toThrow(
      /Hub start before listeners: stdout closed \(exit 1\)[\s\S]*unprovisioned-database/,
    );
  });
}, 30_000);

test("a Hub still running at the listener deadline reports its state and stderr", async () => {
  await withProgram(async ({ cwd, serve }) => {
    const preload = join(cwd, "held.js");
    writeFileSync(
      preload,
      'console.error("waiting in startup"); await new Promise(() => setInterval(() => {}, 1000));',
    );
    await expect(serve(unexpectedReady, { preload })).rejects.toThrow(
      /Hub start before listeners: deadline expired \(still running\)[\s\S]*waiting in startup/,
    );
  });
}, 30_000);

test("a Hub that crashes after a partial readiness line reports its exit and stderr", async () => {
  await withProgram(async ({ cwd, serve }) => {
    const preload = join(cwd, "partial.js");
    writeFileSync(
      preload,
      'process.stdout.write(\'{"listeners"\'); console.error("crashed early"); process.exit(4);',
    );
    await expect(serve(unexpectedReady, { preload })).rejects.toThrow(
      /Hub start before listeners: stdout closed \(exit 4\)[\s\S]*crashed early/,
    );
  });
}, 30_000);

test("an enrollment subprocess that closes stdout but stays alive reports the closed stdout", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-join-closed-"));
  try {
    mkdirSync(join(cwd, "dispatcher"));
    writeFileSync(
      join(cwd, "dispatcher", "main.js"),
      'require("node:fs").closeSync(1); setInterval(() => {}, 1000);',
    );
    const programs = enrollmentPrograms(cwd, {}, [], {
      instanceId: "hub",
      hubUrl: "http://127.0.0.1:1",
      hubKeyFingerprint: "unused",
    });
    await expect(programs.join()).rejects.toThrow(
      /dispatcher join before notice: stdout closed \(still running\)/,
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}, 30_000);

test("an enrollment subprocess that exits silently reports its exit before the join notice", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-join-exit-"));
  try {
    mkdirSync(join(cwd, "dispatcher"));
    writeFileSync(join(cwd, "dispatcher", "main.js"), "process.exit(23);");
    const programs = enrollmentPrograms(cwd, {}, [], {
      instanceId: "hub",
      hubUrl: "http://127.0.0.1:1",
      hubKeyFingerprint: "unused",
    });
    await expect(programs.join()).rejects.toThrow(
      /dispatcher join before notice: stdout closed \(exit 23\)[\s\S]*stderr: \(empty\)/,
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
