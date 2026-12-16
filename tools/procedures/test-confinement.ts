/**
 * Set-up for tests that run real checks: this host's examination, done once
 * for a file, and checks written as source text. Where the host cannot
 * confine a check its tests are skipped with the reason, and
 * `JIG_REQUIRE_CONFINEMENT=1` makes that absence a failing test instead.
 */
import { expect, test } from "bun:test";
import { readdirSync, readlinkSync, realpathSync } from "node:fs";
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

/** The processes that work in `directory` or below it, where it is gone too. */
export function processesIn(directory: string): string[] {
  const within = `${realpathSync(directory)}/`;
  return readdirSync("/proc").filter((name) => {
    try {
      return readlinkSync(`/proc/${name}/cwd`).startsWith(within);
    } catch (error) {
      swallow(error, "no process, or one that has ended since");
      return false;
    }
  });
}

/** Expect that whoever had `directory` for its temporary files left none of them and no process. */
export async function expectNothingLeftIn(directory: string): Promise<void> {
  // A killed process may take a moment; a forgotten one lasts for a minute.
  const deadline = performance.now() + 10_000;
  while (processesIn(directory).length > 0 && performance.now() < deadline)
    await Bun.sleep(5);
  expect({
    processes: processesIn(directory),
    files: readdirSync(directory),
  }).toEqual({ processes: [], files: [] });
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
