import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import {
  cleanupTempDirs,
  createFixture,
  runJig,
  writeBrief,
} from "./run-fixtures.ts";

afterEach(() => {
  cleanupTempDirs();
});

function promptOfRun(args: string[]) {
  const fx = createFixture();
  const b = writeBrief(fx.dir, "deadline.md", "Find where a is defined.");
  const beforeMs = currentMs();
  const res = runJig(fx, ["worker", "run", ...args, "--brief", b]);
  const afterMs = currentMs();
  expectSpawnExit(res, 0, `worker run ${args.join(" ")}`);
  const files = readdirSync(fx.logDir).filter((f) => f.endsWith(".stdin"));
  expect(files).toHaveLength(1);
  return {
    beforeMs,
    afterMs,
    prompt: readFileSync(join(fx.logDir, files[0] ?? ""), "utf8"),
  };
}

function expectsDeadline(
  run: ReturnType<typeof promptOfRun>,
  words: string,
  seconds: number,
) {
  const last = run.prompt.trimEnd().split("\n").at(-1) ?? "";
  expect(last).toStartWith(
    `This worker runs under a deadline of ${words} (${seconds} seconds), until `,
  );
  expect(last).toContain(
    "The deadline is a backstop against a stuck worker, not a budget to pace the work against:",
  );
  const end = /until (\S+) \(UTC\)/.exec(last)?.[1] ?? "";
  expect(parseMs(end)).toBeGreaterThanOrEqual(run.beforeMs + seconds * 1000);
  expect(parseMs(end)).toBeLessThanOrEqual(run.afterMs + seconds * 1000);
  const briefAt = run.prompt.indexOf("Find where a is defined.");
  const briefEnd = run.prompt.indexOf("--- END OF BRIEF ---");
  expect(briefAt).toBeGreaterThan(run.prompt.indexOf("--- BRIEF ---"));
  expect(briefEnd).toBeGreaterThan(briefAt);
  expect(run.prompt.indexOf("runs under a deadline")).toBeGreaterThan(briefEnd);
  expect(run.prompt).not.toContain("deadline of 30 seconds");
}

test("worker prompts state explicit and role timeouts after the brief", () => {
  expectsDeadline(
    promptOfRun(["--role", "scout", "--timeout", "4m"]),
    "4 minutes",
    240,
  );
  expectsDeadline(
    promptOfRun(["--role", "timed_scout", "--mode", "ro"]),
    "1 minute 30 seconds",
    90,
  );
});
