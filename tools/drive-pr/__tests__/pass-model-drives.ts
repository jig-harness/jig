/**
 * Drives of a red-CI fixture for the drive-pr suites of a pass's model: a
 * stand-in `claude` records what each pass runs with while the driver takes
 * the fixture through a review pass and a CI-repair pass.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  scratchClean,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { FAILING_RUN } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

export const ROUND_READY = {
  threads: [
    {
      id: "PRRT_model_probe",
      path: "a.ts",
      bot: true,
      comments: [{ author: "example-review[bot]", bot: true, body: "x" }],
    },
  ],
};
export const CLAUDE_PASS = ["claude", "-p", "/jig:drive-pr --bots-only 999"];

/** The version the fake Claude CLI reports for a compatible client. */
export const COMPATIBLE_CLAUDE = {
  CLAUDE_STUB_VERSION: "2.1.354",
};

/** A consumer whose rearm stage runs the standard tier on Opus. */
export const OPUS_REARM = {
  DRIVE_PR_ROUTING_STAGE: "rearm",
  JIG__ROUTING__STAGES:
    '{"rearm":{"models":{"claude-code":{"standard":"opus"}}}}',
};

/** The command the dry run says it would run. */
export function wouldRun(stderr: string): string {
  return /\(dry-run\) would run: (.*)/.exec(stderr)?.[1] ?? "";
}

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

/** A fixture whose CI is green, optionally carrying one bot thread. */
const green = (threaded: boolean) => ({
  threads: threaded
    ? [
        {
          id: "PRRT_model_pass",
          path: "a.ts",
          bot: true,
          comments: [{ author: "example-review[bot]", bot: true, body: "x" }],
        },
      ]
    : [],
  head: scratchClean.head,
  reviewedSha: scratchClean.head,
  checkRuns: [REVIEWER_RUN, DORMANT_ARM],
});

/** A fixture whose CI is red and whose threads are resolved. */
const red = () => ({
  threads: [],
  head: scratchClean.head,
  reviewedSha: scratchClean.head,
  checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
});

/**
 * A stand-in `claude` that records the argv each pass runs with and walks a
 * red-CI round: the first pass (a review round) makes CI fail and clears the
 * thread; the second (the CI-repair pass) makes it green again. The log and
 * program share one temporary directory the caller removes.
 */
export function claudeStub(): { bin: string; claude: string; log: string } {
  const bin = mkdtempSync(join(tmpdir(), "drive-pass-model-claude-"));
  const log = join(bin, "argv.log");
  writeFakeProgram(
    join(bin, "claude"),
    [
      "#!/usr/bin/env bun",
      "import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "if (process.argv[2] === '--version') {",
      "  if (process.env.CLAUDE_STUB_VERSION) console.log(process.env.CLAUDE_STUB_VERSION + ' (Claude Code)');",
      "  process.exit(0);",
      "}",
      "appendFileSync(process.env.CLAUDE_ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');",
      "const model = process.argv.find((arg) => arg.startsWith('--model='))?.slice(8) ?? process.argv[process.argv.indexOf('--model') + 1];",
      "const expected = process.env.EXPECTED_CLAUDE_MODELS?.split(',');",
      "if (expected && !expected.includes(model)) {",
      "  console.error('unsupported model: ' + model);",
      "  process.exit(2);",
      "}",
      "if (process.env.EXPECTED_CONTEXT_WINDOW && process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS !== process.env.EXPECTED_CONTEXT_WINDOW) {",
      "  console.error('context window changed before launch');",
      "  process.exit(3);",
      "}",
      "if (process.env.CLAUDE_SETTINGS_MARKER && !model.startsWith('claude-')) {",
      "  const settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));",
      "  const chosen = settings.env['ANTHROPIC_DEFAULT_' + model.toUpperCase() + '_MODEL'];",
      "  if (chosen !== process.env.CLAUDE_SETTINGS_MARKER) process.exit(3);",
      "}",
      "const state = process.env.DRIVE_PR_STATE_DIR;",
      "const calls = join(state, '.calls');",
      "const n = (existsSync(calls) ? Number(readFileSync(calls, 'utf8')) : 0) + 1;",
      "writeFileSync(calls, String(n));",
      "const fixtures = process.env.DRIVE_PR_FIXTURES;",
      "const copy = (from, name) => copyFileSync(join(from, name), join(fixtures, name));",
      "if (n === 1) {",
      "  copy(process.env.RED_FIXTURE, 'check-runs.json');",
      "  copy(process.env.CLEAN_FIXTURE, 'threads.json');",
      "} else {",
      "  copy(process.env.GREEN_FIXTURE, 'check-runs.json');",
      "}",
    ].join("\n"),
  );
  return { bin, claude: join(bin, "claude"), log };
}

/** The argv each pass of the drive above ran with. */
function ranArgv(log: string): string[][] {
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
}

/** The models a drive's log names for its review passes. A CI-repair pass has
 * a line of its own, which says so. */
export function loggedReviewModels(log: string): string[] {
  const lines = log.matchAll(/(?<!CI repair )pass model: (\S+) \(/g);
  return Array.from(lines, ([, model]) => String(model));
}

/** Run a red-CI fixture through its review and repair passes. */
export async function runRedCiDrive(
  pass: string[],
  env: Record<string, string> = {},
  settings?: Record<string, string> | string,
): Promise<{ argv: string[][]; log: string }> {
  const stub = claudeStub();
  const base = writeFixture(green(true));
  const failing = writeFixture(red());
  const clean = writeFixture(green(false));
  try {
    if (settings !== undefined)
      writeFileSync(
        join(stub.bin, "settings.json"),
        typeof settings === "string"
          ? settings
          : JSON.stringify({ env: settings }),
      );
    const result = await runDriveIn(
      base.dir,
      base.stateDir,
      [
        "--keep-draft",
        "--no-head-sync",
        "--bots-only",
        "--max-rounds",
        "3",
        "--",
        stub.claude,
        ...pass,
        "-p",
        "/jig:drive-pr --bots-only 999",
      ],
      undefined,
      {
        env: {
          DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
          DRIVE_PR_CI_REPAIR_ROUNDS: "1",
          JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
          CLAUDE_ARGV_LOG: stub.log,
          CLAUDE_CONFIG_DIR: stub.bin,
          RED_FIXTURE: failing.dir,
          CLEAN_FIXTURE: clean.dir,
          GREEN_FIXTURE: clean.dir,
          JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
          ...COMPATIBLE_CLAUDE,
          ...env,
        },
      },
    );
    expectSpawnExit({ ...result, stdout: null }, 0, "red-CI drive");
    const log = /driver log → (\S+)/.exec(result.stderr)?.[1] ?? "";
    return { argv: ranArgv(stub.log), log: readFileSync(log, "utf8") };
  } finally {
    rmSync(stub.bin, { recursive: true, force: true });
  }
}

/** Each pass should hand the same model token to the launcher. */
export function launchedModels(argv: string[][]): Array<string | undefined> {
  return argv.map((pass) => {
    const option = pass.indexOf("--model");
    return option === -1 ? undefined : pass[option + 1];
  });
}
