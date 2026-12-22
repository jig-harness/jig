/**
 * drive-pr suite: model provenance across printed re-arm and takeover
 * commands (`rearm.ts`, `main.ts`) and declared context-window enforcement at
 * startup and on CI repair even when `--pass-model` is set (`pass-model.ts`,
 * `ci-repair-pass.ts`).
 */

import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  DORMANT_ARM,
  park,
  REVIEWER_RUN,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { FAILING_RUN } from "./drive-loop-harness.ts";
import { runDrive, runDriveIn } from "./scratch-policy.ts";

useDrivePrSuite();

const PROMPT = "/jig:drive-pr --bots-only 999";
const QUIET = { DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1" };
const CI_REPAIR_PASS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/driver/ci-repair-pass.ts",
);
const PASS_MODEL = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/pass-model.ts",
);
const ROUND_READY = {
  threads: [
    {
      id: "PRRT_window_probe",
      path: "a.ts",
      bot: true,
      comments: [{ author: "example-review[bot]", bot: true, body: "x" }],
    },
  ],
};

/** This process's environment without a provider account's launch variables. */
function subscriptionEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      key !== "JIG_PROVIDER_IDENTITY" &&
      key !== "JIG_PROVIDER_MODEL" &&
      key !== "CLAUDE_CODE_MAX_CONTEXT_TOKENS" &&
      key !== "ANTHROPIC_BASE_URL" &&
      key !== "CLAUDE_CODE_EXECPATH" &&
      key !== "CLAUDE_CODE_VERSION"
    )
      env[key] = value;
  return env;
}

/** A printed command's words, split as a shell would split `shellQuote`'s output. */
function words(command: string): string[] {
  return [...command.matchAll(/'([^']*)'|(\S+)/g)].map(
    (m) => m[1] ?? (m[2] as string),
  );
}

interface PrintedArm {
  /** The variables set before `bun`. */
  env: Record<string, string>;
  flags: string[];
  agent: string[];
}

/** Parse a printed `[NAME=value] bun <drive.ts> <pr> <flags...> -- <agent...>` line. */
function parsePrintedArm(stderr: string): PrintedArm {
  const line = /^\s+((?:[A-Z_]+=\S+ )*)(bun \S+ 999 .*-- .*)$/m.exec(stderr);
  const printed = words(line?.[2] ?? "");
  const dashes = printed.indexOf("--");
  expect(dashes).toBeGreaterThan(2);
  return {
    env: Object.fromEntries(
      [...(line?.[1] ?? "").matchAll(/([A-Z_]+)=(\S+)/g)].map((m) => [
        m[1] as string,
        m[2] as string,
      ]),
    ),
    flags: printed.slice(3, dashes),
    agent: printed.slice(dashes + 1),
  };
}

/** Park a drive on a HITL thread and return the re-arm command it prints. */
async function parkedRearm(
  pass: string[],
  flags: string[] = [],
  env: Record<string, string> = {},
): Promise<PrintedArm> {
  const { dir, stateDir } = rawFixture(
    { threads: [{ id: "PRRT_parked", path: "a.ts", bot: true }] },
    scratchClean.dir,
  );
  await park(stateDir, "PRRT_parked", "thread");
  const parked = await runDriveIn(
    dir,
    stateDir,
    ["--no-head-sync", ...flags, "--", ...pass],
    undefined,
    { env: { ...QUIET, ...env } },
  );
  expectSpawnExit({ ...parked, stdout: null }, 8);
  return parsePrintedArm(parked.stderr);
}

/** A stand-in `claude` that records every pass argv and flips red CI to green. */
function redCiStub(): { bin: string; claude: string; log: string } {
  const bin = mkdtempSync(join(tmpdir(), "drive-provenance-claude-"));
  const log = join(bin, "argv.log");
  writeFakeProgram(
    join(bin, "claude"),
    [
      "#!/usr/bin/env bun",
      "import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "if (process.argv[2] === '--version') process.exit(0);",
      "appendFileSync(process.env.CLAUDE_ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');",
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

describe("model provenance across printed re-arm commands", () => {
  it("omits a synthesized default model from the printed re-arm command and preserves unpinned CI-repair routing", async () => {
    const stub = redCiStub();
    try {
      const providerEnv = {
        ...QUIET,
        JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
        JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
      };
      const printed = await parkedRearm(
        [stub.claude, "-p", PROMPT],
        ["--bots-only"],
        providerEnv,
      );
      expect(printed.agent).toEqual([stub.claude, "-p", PROMPT]);
      expect(printed.flags).not.toContain("--pass-model");

      const base = rawFixture(
        {
          threads: [
            {
              id: "PRRT_rearm_ci",
              path: "a.ts",
              bot: true,
              comments: [
                { author: "example-review[bot]", bot: true, body: "x" },
              ],
            },
          ],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      const failing = rawFixture(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
        },
        scratchClean.dir,
      );
      const clean = rawFixture(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );

      // Re-arm with the exact flags and pass command the previous drive printed.
      const rearmed = await runDriveIn(
        base.dir,
        base.stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--max-rounds",
          "3",
          ...printed.flags,
          "--",
          ...printed.agent,
        ],
        undefined,
        {
          env: {
            ...providerEnv,
            DRIVE_PR_CI_REPAIR_ROUNDS: "1",
            CLAUDE_ARGV_LOG: stub.log,
            RED_FIXTURE: failing.dir,
            CLEAN_FIXTURE: clean.dir,
            GREEN_FIXTURE: clean.dir,
          },
        },
      );
      expectSpawnExit({ ...rearmed, stdout: null }, 0);
      const ran = readFileSync(stub.log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(ran).toHaveLength(2);
      const model = (argv: string[]) => argv[argv.indexOf("--model") + 1];
      // Review pass runs the default; CI-repair pass still applies the role
      // instead of mistaking the synthesized default for an explicit pin.
      expect(model(ran[0] as string[])).toBe("sonnet");
      expect(model(ran[1] as string[])).toBe("opus");
    } finally {
      rmSync(stub.bin, { recursive: true, force: true });
    }
  });

  it("keeps an explicit pass-command model pin in the printed re-arm command", async () => {
    const printed = await parkedRearm(
      ["claude", "--model", "gateway/pinned-model", "-p", PROMPT],
      ["--bots-only"],
    );
    expect(printed.agent).toEqual([
      "claude",
      "--model",
      "gateway/pinned-model",
      "-p",
      PROMPT,
    ]);
    expect(printed.flags).not.toContain("--pass-model");
  });

  it("carries --pass-model before -- instead of baking it into the pass command", async () => {
    const printed = await parkedRearm(
      ["claude", "-p", PROMPT],
      ["--bots-only", "--pass-model", "opus"],
    );
    expect(printed.flags).toContain("--pass-model");
    expect(printed.flags[printed.flags.indexOf("--pass-model") + 1]).toBe(
      "opus",
    );
    expect(printed.agent).toEqual(["claude", "-p", PROMPT]);
    expect(printed.env).toEqual({});
  });

  it.each([
    ["an unpinned pass", [], "standard", "rearm"],
    ["a tier in --pass-model", ["--pass-model", "complex"], "complex", "rearm"],
    ["an unstaged pass", [], "standard", ""],
  ])(
    "resolves %s through the original stage's row when the printed command runs",
    async (_name, flags, tier, stage) => {
      const config = {
        JIG__routing__stages__rearm__models: JSON.stringify({
          "claude-code": { standard: "opus", complex: "opus" },
        }),
      };
      const printed = await parkedRearm(
        ["claude", "-p", PROMPT],
        ["--bots-only", ...flags],
        { ...config, DRIVE_PR_ROUTING_STAGE: stage },
      );

      const rearmed = await runDrive(
        ROUND_READY,
        [
          "--dry-run",
          "--no-head-sync",
          ...printed.flags,
          "--",
          ...printed.agent,
        ],
        undefined,
        {
          env: {
            ...QUIET,
            ...config,
            DRIVE_PR_ROUTING_STAGE: stage ? "" : "rearm",
            ...printed.env,
          },
        },
      );
      expectSpawnExit({ ...rearmed, stdout: null }, 0);
      const line = /pass model: .*/.exec(rearmed.stderr)?.[0] ?? "";
      expect(line).toContain(stage ? "opus" : "sonnet");
      if (stage)
        expect(line).toContain(
          `routing.stages.rearm.models.claude-code.${tier}`,
        );
    },
  );
});

describe("declared context-window enforcement at startup and on CI repair", () => {
  it("refuses an unpinned provider pass when a context window is declared without a matching JIG_PROVIDER_MODEL", async () => {
    const stub = redCiStub();
    try {
      const result = await runDrive(
        ROUND_READY,
        [
          "--no-head-sync",
          "--bots-only",
          "--max-rounds",
          "1",
          "--",
          stub.claude,
          "-p",
          PROMPT,
        ],
        undefined,
        {
          env: {
            ...QUIET,
            CLAUDE_ARGV_LOG: stub.log,
            JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
          },
        },
      );
      expectSpawnExit({ ...result, stdout: null }, 1);
      expect(result.stderr).toContain(
        "JIG_PROVIDER_MODEL names the same model",
      );
      expect(existsSync(stub.log)).toBe(false);
    } finally {
      rmSync(stub.bin, { recursive: true, force: true });
    }
  });

  it("admits --pass-model matching the pass command's own model while a context window is declared without a provider", async () => {
    const result = await runDrive(
      ROUND_READY,
      [
        "--dry-run",
        "--no-head-sync",
        "--bots-only",
        "--pass-model",
        "claude-opus-5-5",
        "--",
        "claude",
        "--model",
        "opus",
        "-p",
        PROMPT,
      ],
      undefined,
      {
        env: {
          ...QUIET,
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
        },
      },
    );
    expectSpawnExit({ ...result, stdout: null }, 0);
  });
  it("refuses a mismatched provider model at startup before running any review pass", async () => {
    const stub = redCiStub();
    try {
      const result = await runDrive(
        ROUND_READY,
        [
          "--no-head-sync",
          "--bots-only",
          "--max-rounds",
          "1",
          "--",
          stub.claude,
          "--model",
          "gateway/other-model",
          "-p",
          PROMPT,
        ],
        undefined,
        {
          env: {
            ...QUIET,
            CLAUDE_ARGV_LOG: stub.log,
            JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
            JIG_PROVIDER_MODEL: "gateway/declared-model",
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
          },
        },
      );
      expectSpawnExit({ ...result, stdout: null }, 1);
      expect(result.stderr).toContain(
        "JIG_PROVIDER_MODEL names the same model",
      );
      expect(existsSync(stub.log)).toBe(false);
    } finally {
      rmSync(stub.bin, { recursive: true, force: true });
    }
  });

  it("refuses a --pass-model override that disagrees with JIG_PROVIDER_MODEL before any pass runs", async () => {
    const stub = redCiStub();
    try {
      const result = await runDrive(
        ROUND_READY,
        [
          "--no-head-sync",
          "--bots-only",
          "--pass-model",
          "gateway/other-model",
          "--",
          stub.claude,
          "--model",
          "gateway/declared-model",
          "-p",
          PROMPT,
        ],
        undefined,
        {
          env: {
            ...QUIET,
            CLAUDE_ARGV_LOG: stub.log,
            JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
            JIG_PROVIDER_MODEL: "gateway/declared-model",
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
          },
        },
      );
      expectSpawnExit({ ...result, stdout: null }, 1);
      expect(result.stderr).toContain(
        "JIG_PROVIDER_MODEL names the same model",
      );
      expect(existsSync(stub.log)).toBe(false);
    } finally {
      rmSync(stub.bin, { recursive: true, force: true });
    }
  });

  it("refuses --pass-model replacing the pass model while a context window is declared without a provider", async () => {
    const stub = redCiStub();
    try {
      const result = await runDrive(
        ROUND_READY,
        [
          "--no-head-sync",
          "--bots-only",
          "--pass-model",
          "haiku",
          "--",
          stub.claude,
          "--model",
          "opus",
          "-p",
          PROMPT,
        ],
        undefined,
        {
          env: {
            ...QUIET,
            CLAUDE_ARGV_LOG: stub.log,
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
          },
        },
      );
      expectSpawnExit({ ...result, stdout: null }, 1);
      expect(result.stderr).toContain(
        "cannot replace the model of a pass with a declared context window",
      );
      expect(existsSync(stub.log)).toBe(false);
    } finally {
      rmSync(stub.bin, { recursive: true, force: true });
    }
  });

  it("ignores Claude Code's context window for a Codex pass that inherits it", () => {
    const argv = ["codex", "exec", PROMPT];
    const role = {
      routing: { subagents: { ci_repair: { codex: "gpt-6.1-sol" } } },
    };
    const script = `
      import { ciRepairPassModel, effectivePassAt } from ${JSON.stringify(PASS_MODEL)};
      const overlay = () => (${JSON.stringify(role)});
      const argv = ${JSON.stringify(argv)};
      const started = effectivePassAt(argv, "gpt-6.1-terra", "rearm", undefined, overlay);
      const repair = ciRepairPassModel(started.argv, overlay, "rearm");
      process.stdout.write(JSON.stringify({ started: started.argv, repair }));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...subscriptionEnv(), CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0);
    expect(JSON.parse(String(result.stdout))).toEqual({
      started: ["codex", "exec", "-m", "gpt-6.1-terra", PROMPT],
      repair: ["codex", "exec", "-m", "gpt-6.1-sol", PROMPT],
    });
  });

  it("does not bypass the declared context-window check in repairCommand when passModelOverride is set", () => {
    const script = `
      import { repairCommand } from ${JSON.stringify(CI_REPAIR_PASS)};
      const ctx = {
        pr: "999",
        agent: ["claude", "--model", "gateway/other-model", "-p", ${JSON.stringify(PROMPT)}],
        routingStage: "rearm",
        passModelOverride: true,
        passCommandNamesModel: true,
      };
      const out = repairCommand(ctx);
      process.stdout.write(JSON.stringify({ out }));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      env: {
        ...subscriptionEnv(),
        JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
        JIG_PROVIDER_MODEL: "gateway/declared-model",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0);
    const parsed = JSON.parse(String(result.stdout)) as { out: unknown };
    expect(parsed.out).toBe(1);
    expect(String(result.stderr)).toContain(
      "JIG_PROVIDER_MODEL names the same model",
    );
  });

  it("keeps the --pass-model override on CI repair when it matches the declared context-window model", () => {
    const agent = ["claude", "--model", "gateway/declared-model", "-p", PROMPT];
    const script = `
      import { repairCommand } from ${JSON.stringify(CI_REPAIR_PASS)};
      const ctx = {
        pr: "999",
        agent: ${JSON.stringify(agent)},
        routingStage: "rearm",
        passModelOverride: true,
        passCommandNamesModel: false,
      };
      const out = repairCommand(ctx);
      process.stdout.write(JSON.stringify({ out }));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      env: {
        ...subscriptionEnv(),
        JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
        JIG_PROVIDER_MODEL: "gateway/declared-model",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
        JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0);
    const parsed = JSON.parse(String(result.stdout)) as { out: unknown };
    expect(parsed.out).toEqual(agent);
  });
});
