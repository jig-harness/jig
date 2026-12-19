/**
 * Set-up for tests that run real checks: this host's examination, done once
 * for a file, and checks written as source text. Where the host cannot
 * confine a check its tests are skipped with the reason, and
 * `JIG_REQUIRE_CONFINEMENT=1` makes that absence a failing test instead.
 */
import { expect, test } from "bun:test";
import { readdirSync, readlinkSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import { Defect, type Outcome } from "../../plugin/shared/outcome.ts";
import { sha256 } from "./canonical.ts";
import type {
  CheckLaunch,
  CheckOutput,
  CheckRunner,
  RunnerCode,
  StagedFile,
} from "./contract.ts";
import { type Examination, examineHost } from "./examination.ts";
import { scopedStagePrefix } from "./staging.ts";

/** How long one test with real launches may take on a busy machine. */
export const TIMEOUT = 120_000;

export function staged(path: string, content: string | Uint8Array): StagedFile {
  const bytes = Buffer.from(content);
  return { path, bytes, sha256: sha256(bytes) };
}

/** A check whose program is `source`, with whatever of its launch differs. */
export const checkOf = (
  source: string,
  rest: Partial<CheckLaunch> = {},
): CheckLaunch => ({
  program: [staged("check.ts", source)],
  inputs: [],
  request: "",
  timeoutMs: 60_000,
  ...rest,
});

/** The output of a run that must have succeeded. */
export function outputOf(run: Outcome<CheckOutput, RunnerCode>): CheckOutput {
  if (!run.ok) throw new Defect(`${run.failure.code}: ${run.failure.reason}`);
  return run.value;
}

/** A random scope for a test's own stages, so a concurrent suite's are not taken for its own. */
export function newStageScope(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 16);
}

/** Remove every staging directory of `scope`, for a child that ended before it could remove its own. */
export function removeStageScope(scope: string): void {
  const prefix = scopedStagePrefix(scope);
  for (const name of readdirSync(dirname(prefix)))
    if (name.startsWith(basename(prefix)))
      rmSync(join(dirname(prefix), name), { recursive: true, force: true });
}

/** The processes that work in a staging directory, where it is gone too. */
export function stagedProcesses(prefix = scopedStagePrefix()): string[] {
  return readdirSync("/proc").filter((name) => {
    try {
      return readlinkSync(`/proc/${name}/cwd`).startsWith(prefix);
    } catch (error) {
      swallow(error, "no process, or one that has ended since");
      return false;
    }
  });
}

/** Every staging directory of `prefix` on this machine, and every process that works in one. */
function traces(prefix = scopedStagePrefix()): string[] {
  const directories = readdirSync(dirname(prefix))
    .filter((name) => name.startsWith(basename(prefix)))
    .map((name) => join(dirname(prefix), name));
  return [...directories, ...stagedProcesses(prefix)];
}

/**
 * Starts watching for what checks leave under `scope`'s staging prefix (or
 * this process's staging prefix when none is given); the function it gives
 * expects that nothing made since then stays. A forgotten directory stays
 * and a forgotten process lasts for a minute.
 */
export function watchTraces(scope?: string): () => Promise<void> {
  const prefix = scopedStagePrefix(scope);
  const before = new Set(traces(prefix));
  return async () => {
    const made = traces(prefix).filter((trace) => !before.has(trace));
    const left = () => {
      const now = new Set(traces(prefix));
      return made.filter((trace) => now.has(trace));
    };
    const deadline = performance.now() + 30_000;
    while (left().length > 0 && performance.now() < deadline)
      await Bun.sleep(5);
    expect(left()).toEqual([]);
  };
}

export async function confinementSuite(name: string): Promise<{
  /** `test` where the host confines a check, and skipped elsewhere. */
  confinedTest: typeof test;
  /** The host's runner, inside a test that only runs when there is one. */
  runner: () => CheckRunner;
  examination: Examination;
}> {
  const examination = await examineHost();
  const { runner } = examination;
  if (!runner.ok && process.env.JIG_REQUIRE_CONFINEMENT === "1")
    test("this host confines a check, where that is required", () => {
      expect({ confinement: runner.failure.reason }).toEqual({
        confinement: "verified",
      });
    });
  else if (!runner.ok)
    console.warn(
      `${name}: skipped (${runner.failure.reason}). Set JIG_REQUIRE_CONFINEMENT=1 to make this an error.`,
    );
  return {
    confinedTest: runner.ok ? test : (test.skip as typeof test),
    runner: () => {
      if (!runner.ok) throw new Defect("this host confines no check");
      return runner.value;
    },
    examination,
  };
}
