/**
 * drive-pr suite: the model `drive.ts` runs each pass on — `sonnet` with no
 * setting, `drive.pass_model` or `--pass-model` (a routing tier resolved
 * through the tier-to-model table) when set — named in the driver log and
 * carried by the command a dry run says it would run. On a harness that
 * cannot name a model on a provider, a provider account's pinned `--model`
 * outranks a consumer's `routing.subagents.ci_repair` alias, with or without
 * a declared context window.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  ciRepairPassModel,
  effectivePassAt,
} from "../../../packages/harness/src/skills/drive-pr/lib/pass-model.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { FAILING_RUN } from "./drive-loop-harness.ts";
import { runDrive, runDriveIn } from "./scratch-policy.ts";

useDrivePrSuite(); // Measured: slowest case ~5 s idle; a starved shared runner passes 30 s; 120 s end-to-end budget.
setDefaultTimeout(120_000);
const ROUND_READY = {
  threads: [
    {
      id: "PRRT_model_probe",
      path: "a.ts",
      bot: true,
      comments: [{ author: "example-review[bot]", bot: true, body: "x" }],
    },
  ],
};
const CLAUDE_PASS = ["claude", "-p", "/jig:drive-pr --bots-only 999"];

/** The CI-repair role a consumer sets for Claude Code, against a pinned model. */
const ROLE = {
  routing: { subagents: { ci_repair: { "claude-code": "standard" } } },
};

/** The pass-model module a probe child imports by absolute path, so it runs the reviewed tree's code. */
const PASS_MODEL = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/pass-model.ts",
);

/** The version the fake Claude CLI reports for a compatible client. */
const COMPATIBLE_CLAUDE = {
  CLAUDE_STUB_VERSION: "2.1.354",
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

/**
 * The JSON a child probe prints. The child holds `env` on top of a
 * subscription account's environment: this suite runs inside a drive pass as
 * often as not, and a provider account exports its identity (and declared
 * context window) into everything beneath it, so a probe redirects those
 * variables in a child it spawns, never in this process (M14 rule 9).
 */
function probeChild(
  env: Record<string, string>,
  body: string,
): Record<string, unknown> {
  const script = `import { ciRepairPassModel } from ${JSON.stringify(PASS_MODEL)};\n${body}`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...subscriptionEnv(), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0, "pass-model probe");
  return JSON.parse(String(result.stdout)) as Record<string, unknown>;
}

describe("the CI repair pass model", () => {
  it("uses the role's tier on the drive stage and keeps other command arguments", () => {
    const argv = ["claude", "--model", "opus", ...CLAUDE_PASS.slice(1)];
    const overlay = {
      routing: {
        subagents: { ci_repair: { "claude-code": "standard" } },
        stages: { rearm: { models: { "claude-code": { standard: "opus" } } } },
      },
    };
    const out = probeChild(
      {},
      `
        const argv = ${JSON.stringify(argv)};
        const overlay = () => (${JSON.stringify(overlay)});
        process.stdout.write(JSON.stringify({
          noRole: ciRepairPassModel(argv, () => ({}), "rearm"),
          pickup: ciRepairPassModel(argv, overlay, "pickup"),
          rearm: ciRepairPassModel(argv, overlay, "rearm"),
        }));
      `,
    );
    expect(out).toEqual({
      noRole: argv,
      pickup: [
        "claude",
        "--model",
        "claude-sonnet-5-5",
        ...CLAUDE_PASS.slice(1),
      ],
      rearm: ["claude", "--model", "claude-opus-5-5", ...CLAUDE_PASS.slice(1)],
    });
  });

  it("refuses a role on another provider than the admitted account", () => {
    const overlay = () => ({
      routing: {
        subagents: { ci_repair: { opencode: "sample/model" } },
      },
    });
    expect(() =>
      ciRepairPassModel(
        ["opencode", "run", "prompt"],
        overlay,
        "rearm",
        "other",
      ),
    ).toThrow("must name a model on provider other");
  });

  it("does not replace a pass model while its context window is declared", () => {
    const argv = [
      "claude",
      "--model",
      "gateway/model",
      ...CLAUDE_PASS.slice(1),
    ];
    const out = probeChild(
      { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" },
      `
        const argv = ${JSON.stringify(argv)};
        const overlay = () => (${JSON.stringify(ROLE)});
        let message = null;
        try {
          ciRepairPassModel(argv, overlay, "rearm");
        } catch (error) {
          message = String(error instanceof Error ? error.message : error);
        }
        process.stdout.write(JSON.stringify({ message }));
      `,
    );
    expect(String(out.message)).toBe(
      "routing.models.claude-code.standard cannot replace the model of a pass with a declared context window",
    );
  });

  it("keeps a provider account's pinned model instead of the role's alias", () => {
    // A dispatched drive on an Anthropic-compatible provider account: the
    // launch exports the account's identity and the declared context window
    // into the pass's environment, and the dispatcher pinned the account's
    // model into the pass command. A consumer's subscription `ci_repair`
    // alias must not replace it, with or without that window, and the pass
    // must not be refused for having one.
    const pinned = [
      "claude",
      "--model",
      "deepseek/deepseek-v4.1-flash",
      ...CLAUDE_PASS.slice(1),
    ];
    const out = probeChild(
      {
        JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
        JIG_PROVIDER_MODEL: "deepseek/deepseek-v4.1-flash",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      },
      `
        const argv = ${JSON.stringify(pinned)};
        const overlay = () => (${JSON.stringify(ROLE)});
        const declared = ciRepairPassModel(argv, overlay, "rearm");
        delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
        const plain = ciRepairPassModel(argv, overlay, "rearm");
        process.stdout.write(JSON.stringify({ declared, plain }));
      `,
    );
    expect(out).toEqual({ declared: pinned, plain: pinned });
  });

  it.each([
    ["gateway/other-model", "gateway/declared-model"],
    ["claude-opus-5-5", "opus"],
  ])(
    "refuses %s when a provider declares %s with its context window",
    (model, declared) => {
      const argv = ["claude", "--model", model, ...CLAUDE_PASS.slice(1)];
      const out = probeChild(
        {
          JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
          JIG_PROVIDER_MODEL: declared,
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
        },
        `
        const argv = ${JSON.stringify(argv)};
        const overlay = () => (${JSON.stringify(ROLE)});
        let message = null;
        try {
          ciRepairPassModel(argv, overlay, "rearm");
        } catch (error) {
          message = String(error instanceof Error ? error.message : error);
        }
        process.stdout.write(JSON.stringify({ message }));
      `,
      );
      expect(String(out.message)).toContain(
        "JIG_PROVIDER_MODEL names the same model",
      );
    },
  );

  it("keeps an alias with the same catalog model and context window as the repair role", () => {
    const argv = ["claude", "--model=opus[1m]", ...CLAUDE_PASS.slice(1)];
    const model = "claude-opus-5-5[1m]";
    const overlay = {
      routing: {
        model_tiers: {
          "claude-code": {
            [model]: { tier: "strategic", reason: "Extended context" },
          },
        },
        subagents: { ci_repair: { "claude-code": model } },
      },
    };
    const out = probeChild(
      { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" },
      `
        const argv = ${JSON.stringify(argv)};
        const overlay = () => (${JSON.stringify(overlay)});
        process.stdout.write(JSON.stringify({ decided: ciRepairPassModel(argv, overlay, "rearm") }));
      `,
    );
    expect(out.decided).toEqual(argv);
  });

  it("keeps the model the dispatcher pins across the review and CI-repair passes", () => {
    // `driveCommand()` builds the pass command for a provider account: the
    // dispatcher's `withHarnessModel` pins `record.provider.model`, without
    // passing `--pass-model`, so the driver's `passModelOverride` is false.
    const provider = "example";
    const dispatched = [
      "claude",
      "--model",
      "gateway/pinned-model",
      ...CLAUDE_PASS.slice(1),
    ];
    const overlay = () => ROLE;
    expect(
      effectivePassAt(dispatched, undefined, "rearm", provider, overlay),
    ).toMatchObject({
      argv: dispatched,
      model: "gateway/pinned-model",
    });
    expect(ciRepairPassModel(dispatched, overlay, "rearm", provider)).toEqual(
      dispatched,
    );
  });

  it("applies the role when the pass command named no model", () => {
    // A provider account that pins no model: the dispatcher leaves the
    // command unpinned, and the driver's `effectivePassAt` adds its own
    // default. That default is not the account's pin, so the role applies.
    const overlay = () => ({
      routing: {
        stages: {
          rearm: { models: { "claude-code": { standard: "sonnet" } } },
        },
        subagents: { ci_repair: { "claude-code": "opus" } },
      },
    });
    const decided = effectivePassAt(
      ["claude", ...CLAUDE_PASS.slice(1)],
      undefined,
      "rearm",
      "example",
      overlay,
    );
    expect(decided.argv).toEqual([
      "claude",
      "--model",
      "sonnet",
      ...CLAUDE_PASS.slice(1),
    ]);
    expect(
      ciRepairPassModel(decided.argv, overlay, "rearm", "example", false),
    ).toEqual(["claude", "--model", "opus", ...CLAUDE_PASS.slice(1)]);
  });

  it("does not treat a model option that names no model as a pin", () => {
    const argv = ["claude", "--model", "", ...CLAUDE_PASS.slice(1)];
    const overlay = () => ({
      routing: { subagents: { ci_repair: { "claude-code": "opus" } } },
    });
    expect(ciRepairPassModel(argv, overlay, "rearm", "example")).toEqual([
      "claude",
      "--model",
      "opus",
      ...CLAUDE_PASS.slice(1),
    ]);
  });

  it("refuses a malformed ci_repair routing entry while keeping a pin", () => {
    const argv = [
      "claude",
      "--model",
      "gateway/pinned-model",
      ...CLAUDE_PASS.slice(1),
    ];
    const overlay = () => ({
      routing: { subagents: { ci_repair: { "claude-code": true } } },
    });
    expect(() => ciRepairPassModel(argv, overlay, "rearm", "example")).toThrow(
      /routing\.subagents\.ci_repair/,
    );
  });

  it("keeps a provider account's pinned model on a Codex pass too", () => {
    const pinned = [
      "codex",
      "exec",
      "-m",
      "gateway/pinned-model",
      "/jig:drive-pr --bots-only 999",
    ];
    const overlay = () => ({
      routing: { subagents: { ci_repair: { codex: "standard" } } },
    });
    expect(ciRepairPassModel(pinned, overlay, "rearm", "example")).toEqual(
      pinned,
    );
  });
});

async function dryRun(flags: string[], env: Record<string, string> = {}) {
  return runDrive(
    ROUND_READY,
    [
      "--dry-run",
      "--no-head-sync",
      "--bots-only",
      ...flags,
      "--",
      ...CLAUDE_PASS,
    ],
    undefined,
    {
      env: {
        DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
        ...COMPATIBLE_CLAUDE,
        ...env,
      },
    },
  );
}

/** The command the dry run says it would run. */
function wouldRun(stderr: string): string {
  return /\(dry-run\) would run: (.*)/.exec(stderr)?.[1] ?? "";
}

describe("the pass model", () => {
  it("uses the Sonnet model id with no setting on a compatible client, added after claude and named in the driver log", async () => {
    const r = await dryRun([]);
    expect(wouldRun(r.stderr)).toBe(
      "claude --model claude-sonnet-5-5 -p /jig:drive-pr --bots-only 999",
    );
    expect(r.stderr).toContain(
      "pass model: claude-sonnet-5-5 (the default; drive.pass_model is not set)",
    );
    const log = /driver log → (\S+)/.exec(r.stderr)?.[1] ?? "";
    expect(readFileSync(log, "utf8")).toContain(
      "pass model: claude-sonnet-5-5",
    );
  });

  it("keeps the Sonnet alias on an alias-only launcher", async () => {
    const r = await dryRun([], { CLAUDE_STUB_VERSION: "" });
    expect(wouldRun(r.stderr)).toBe(
      "claude --model sonnet -p /jig:drive-pr --bots-only 999",
    );
    expect(r.stderr).toContain(
      "pass model: sonnet (the default; drive.pass_model is not set)",
    );
  });

  it("is drive.pass_model when set, a tier resolved through routing.models", async () => {
    const r = await dryRun([], { JIG__DRIVE__PASS_MODEL: "strategic" });
    expect(wouldRun(r.stderr)).toStartWith("claude --model claude-opus-5-5 -p");
    expect(r.stderr).toContain(
      "pass model: claude-opus-5-5 (drive.pass_model: the complex tier (strategic), the default for claude-code (opus))",
    );
  });

  it("is --pass-model for one run, over the pass command's own --model", async () => {
    const r = await runDrive(
      ROUND_READY,
      [
        "--dry-run",
        "--no-head-sync",
        "--pass-model",
        "haiku",
        "--",
        "claude",
        "--model",
        "opus",
        "-p",
        "/jig:drive-pr 999",
      ],
      undefined,
      {
        env: {
          DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
          ...COMPATIBLE_CLAUDE,
        },
      },
    );
    expect(wouldRun(r.stderr)).toBe(
      "claude --model claude-haiku-5-5 -p /jig:drive-pr 999",
    );
    expect(r.stderr).toContain(
      "pass model: claude-haiku-5-5 (--pass-model: the model haiku names, replacing the pass command's --model opus)",
    );
  });

  it("names where the model of an arm command came from: the setting, or the forwarded --pass-model", async () => {
    const armed = (flags: string[], model: string, env = {}) =>
      runDrive(
        ROUND_READY,
        [
          "--dry-run",
          "--no-head-sync",
          ...flags,
          "--",
          "claude",
          "--model",
          model,
          "-p",
          "/jig:drive-pr 999",
        ],
        undefined,
        {
          env: {
            DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
            ...COMPATIBLE_CLAUDE,
            ...env,
          },
        },
      );
    const setting = await armed([], "opus", {
      JIG__DRIVE__PASS_MODEL: "strategic",
    });
    expect(setting.stderr).toContain(
      "pass model: claude-opus-5-5 (drive.pass_model: the complex tier (strategic), the default for claude-code (opus), as the pass command's --model)",
    );
    expect(wouldRun(setting.stderr)).toContain(
      "claude --model claude-opus-5-5 -p /jig:drive-pr 999",
    );
    const flag = await armed(["--pass-model", "complex"], "opus");
    expect(wouldRun(flag.stderr)).toBe(
      "claude --model claude-opus-5-5 -p /jig:drive-pr 999",
    );
    expect(flag.stderr).toContain(
      "pass model: claude-opus-5-5 (--pass-model: the complex tier, the default for claude-code (opus))",
    );
  });

  it("runs a pinned --pass-model over a pass command carrying the family alias", async () => {
    const r = await runDrive(
      ROUND_READY,
      [
        "--dry-run",
        "--no-head-sync",
        "--pass-model",
        "claude-opus-5-6",
        "--",
        "claude",
        "--model",
        "opus",
        "-p",
        "/jig:drive-pr 999",
      ],
      undefined,
      {
        env: {
          DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
          ...COMPATIBLE_CLAUDE,
        },
      },
    );
    expect(wouldRun(r.stderr)).toBe(
      "claude --model claude-opus-5-6 -p /jig:drive-pr 999",
    );
    expect(r.stderr).toContain(
      "pass model: claude-opus-5-6 (--pass-model, replacing the pass command's --model opus)",
    );
  });

  it("treats an alias and the catalog id of the same model as an equivalent --pass-model selection", async () => {
    const r = await runDrive(
      ROUND_READY,
      [
        "--dry-run",
        "--no-head-sync",
        "--pass-model",
        "claude-opus-5-5",
        "--",
        "claude",
        "--model",
        "opus",
        "-p",
        "/jig:drive-pr 999",
      ],
      undefined,
      {
        env: {
          DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
          ...COMPATIBLE_CLAUDE,
        },
      },
    );
    expect(wouldRun(r.stderr)).toBe(
      "claude --model claude-opus-5-5 -p /jig:drive-pr 999",
    );
    expect(r.stderr).toContain("pass model: claude-opus-5-5 (--pass-model)");
    expect(r.stderr).not.toContain("replacing the pass command's --model opus");
  });

  it("refuses --pass-model for a pass command that chooses its own model", async () => {
    const r = await runDrive({ threads: [] }, [
      "--pass-model",
      "sonnet",
      "--",
      "sh",
      "-c",
      ": pass for 999",
    ]);
    expectSpawnExit({ ...r, stdout: null }, 2, "drive.ts --pass-model");
    expect(r.stderr).toContain("--pass-model applies to a Claude Code pass");
  });

  it("refuses a drive.pass_model that is not one word", async () => {
    const r = await dryRun([], { JIG__DRIVE__PASS_MODEL: "two words" });
    expectSpawnExit({ ...r, stdout: null }, 1, "drive.ts drive.pass_model");
    expect(r.stderr).toContain("drive.pass_model");
  });
});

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
function claudeStub(): { bin: string; claude: string; log: string } {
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

/** Run a red-CI fixture through its review and repair passes. */
async function runRedCiDrive(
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

describe("the CI-repair model the driver dispatches, from a red-CI fixture", () => {
  it("keeps the dispatcher's pin on the review and CI-repair passes", async () => {
    const { argv: ran } = await runRedCiDrive(
      ["--model", "deepseek/deepseek-v4.1-flash"],
      {
        JIG_PROVIDER_MODEL: "deepseek/deepseek-v4.1-flash",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      },
    );
    expect(ran).toHaveLength(2);
    for (const argv of ran) {
      expect(argv).toContain("--model");
      expect(argv[argv.indexOf("--model") + 1]).toBe(
        "deepseek/deepseek-v4.1-flash",
      );
    }
  });

  it("applies the role to a provider account that pins no model", async () => {
    const { argv: ran } = await runRedCiDrive([]);
    expect(ran).toHaveLength(2);
    const model = (argv: string[]) => argv[argv.indexOf("--model") + 1];
    // The review pass runs the driver's own default; the CI-repair pass
    // applies the role, because the command named no model to keep.
    expect(model(ran[0] as string[])).toBe("sonnet");
    expect(model(ran[1] as string[])).toBe("opus");
  });
});

/** Each pass should hand the same model token to the launcher. */
function launchedModels(argv: string[][]): Array<string | undefined> {
  return argv.map((pass) => pass[pass.indexOf("--model") + 1]);
}

describe("Claude model choices at launch", () => {
  const rearm = {
    DRIVE_PR_ROUTING_STAGE: "rearm",
    JIG__ROUTING__STAGES:
      '{"rearm":{"models":{"claude-code":{"standard":"opus"}}}}',
  };

  it("keeps a profiled Opus alias and its context window on both passes", async () => {
    const { argv, log } = await runRedCiDrive(["--model", "opus"], {
      ...rearm,
      JIG_PROVIDER_MODEL: "opus",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      EXPECTED_CONTEXT_WINDOW: "200000",
    });
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(log).toContain("pass model: opus (");
    expect(log).toContain("CI repair pass model: opus (");
  });

  it.each(["opus", "claude-opus-5-5"])(
    "keeps the command's alias on a gateway when the rearm cell says %s",
    async (standard) => {
      const { argv, log } = await runRedCiDrive(["--model", "opus"], {
        DRIVE_PR_ROUTING_STAGE: "rearm",
        JIG_PROVIDER_IDENTITY: "",
        ANTHROPIC_BASE_URL: "https://gateway.example.test",
        JIG__ROUTING__STAGES: JSON.stringify({
          rearm: { models: { "claude-code": { standard } } },
        }),
        JIG__routing__subagents__ci_repair: '{"claude-code":"sonnet"}',
      });
      expect(launchedModels(argv)).toEqual(["opus", "opus"]);
      expect(log).toContain("pass model: opus (");
    },
  );

  it.each(["opus", "sonnet"])(
    "runs the catalog id %s on a compatible subscription client",
    async (alias) => {
      const model = `claude-${alias}-5-5`;
      const { argv, log } = await runRedCiDrive([], {
        JIG_PROVIDER_IDENTITY: "",
        ...(alias === "opus" ? rearm : {}),
        EXPECTED_CLAUDE_MODELS: model,
        JIG__routing__subagents__ci_repair: JSON.stringify({
          "claude-code": alias,
        }),
      });
      expect(launchedModels(argv)).toEqual([model, model]);
      expect(log).toContain(`pass model: ${model} (`);
    },
  );

  it.each(["opus", "sonnet"])(
    "runs the family alias %s on an alias-only launcher",
    async (model) => {
      const { argv, log } = await runRedCiDrive([], {
        JIG_PROVIDER_IDENTITY: "",
        CLAUDE_STUB_VERSION: "",
        CLAUDE_CODE_EXECPATH: "/opt/claude/versions/2.1.354",
        ...(model === "opus" ? rearm : {}),
        EXPECTED_CLAUDE_MODELS: model,
        JIG__routing__subagents__ci_repair: JSON.stringify({
          "claude-code": model,
        }),
      });
      expect(launchedModels(argv)).toEqual([model, model]);
      expect(log).toContain(`pass model: ${model} (`);
    },
  );

  it("keeps the alias the account's settings map, without naming the mapped model", async () => {
    const marker = "settings-model-marker";
    const { argv, log } = await runRedCiDrive(
      ["--model", "opus"],
      {
        ...rearm,
        JIG_PROVIDER_IDENTITY: "",
        CLAUDE_SETTINGS_MARKER: marker,
      },
      { ANTHROPIC_DEFAULT_OPUS_MODEL: marker },
    );
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(JSON.stringify(argv)).not.toContain(marker);
    expect(log).toContain("pass model: opus (");
    expect(log).not.toContain(marker);
  });

  it("keeps the alias a model override in the environment maps, without naming it", async () => {
    const marker = "environment-model-marker";
    const { argv, log } = await runRedCiDrive(["--model", "opus"], {
      ...rearm,
      JIG_PROVIDER_IDENTITY: "",
      ANTHROPIC_DEFAULT_OPUS_MODEL: marker,
    });
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(JSON.stringify(argv)).not.toContain(marker);
    expect(log).not.toContain(marker);
  });

  it("asks an unversioned claude for its version and gives a supported one the catalog id", async () => {
    const { argv, log } = await runRedCiDrive([], {
      ...rearm,
      JIG_PROVIDER_IDENTITY: "",
      CLAUDE_CODE_EXECPATH: "",
      CLAUDE_STUB_VERSION: "2.1.354",
      EXPECTED_CLAUDE_MODELS: "claude-opus-5-5",
      JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
    });
    expect(launchedModels(argv)).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-5",
    ]);
    expect(log).toContain("pass model: claude-opus-5-5 (");
  });

  it("keeps the alias on an unversioned claude that reports an older release", async () => {
    const { argv } = await runRedCiDrive([], {
      ...rearm,
      JIG_PROVIDER_IDENTITY: "",
      CLAUDE_CODE_EXECPATH: "",
      CLAUDE_STUB_VERSION: "2.1.200",
      EXPECTED_CLAUDE_MODELS: "opus",
      JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
    });
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
  });

  it("keeps the command's pin through CI repair when the account's settings select a gateway", async () => {
    const { argv, log } = await runRedCiDrive(
      ["--model", "opus"],
      {
        ...rearm,
        JIG_PROVIDER_IDENTITY: "",
        JIG__routing__subagents__ci_repair: '{"claude-code":"sonnet"}',
      },
      { ANTHROPIC_BASE_URL: "https://gateway.example.test" },
    );
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(log).toContain(
      "CI repair pass model: opus (the pass command's own model",
    );
  });

  it("keeps the command's pin through CI repair when the account settings cannot be read", async () => {
    const { argv } = await runRedCiDrive(
      ["--model", "opus"],
      {
        ...rearm,
        JIG_PROVIDER_IDENTITY: "",
        JIG__routing__subagents__ci_repair: '{"claude-code":"sonnet"}',
      },
      "{ invalid json",
    );
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
  });

  it("keeps the family alias on both passes when --settings selects a gateway", async () => {
    const dir = mkdtempSync(join(tmpdir(), "drive-pass-settings-gw-"));
    const gateway = join(dir, "gateway.json");
    writeFileSync(
      gateway,
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://gw.example.test" },
      }),
    );
    try {
      const defaults = await runRedCiDrive(["--settings", gateway], {
        JIG_PROVIDER_IDENTITY: "",
        JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
      });
      expect(launchedModels(defaults.argv)).toEqual(["sonnet", "opus"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the command's pin through CI repair when --settings selects a gateway", async () => {
    const dir = mkdtempSync(join(tmpdir(), "drive-pass-settings-pin-"));
    const gateway = join(dir, "gateway.json");
    writeFileSync(
      gateway,
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://gw.example.test" },
      }),
    );
    try {
      const pinned = await runRedCiDrive(
        ["--model", "opus", "--settings", gateway],
        {
          ...rearm,
          JIG_PROVIDER_IDENTITY: "",
          JIG__routing__subagents__ci_repair: '{"claude-code":"sonnet"}',
        },
      );
      expect(launchedModels(pinned.argv)).toEqual(["opus", "opus"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the family alias when --pass-args passes a --settings gateway", async () => {
    const dir = mkdtempSync(join(tmpdir(), "drive-pass-args-settings-"));
    const gateway = join(dir, "gateway.json");
    writeFileSync(
      gateway,
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://gw.example.test" },
      }),
    );
    try {
      const fromPassArgs = await runDrive(
        ROUND_READY,
        [
          "--dry-run",
          "--no-head-sync",
          "--bots-only",
          "--pass-args",
          `--settings ${gateway}`,
          "--",
          ...CLAUDE_PASS,
        ],
        undefined,
        {
          env: {
            DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
            ...COMPATIBLE_CLAUDE,
          },
        },
      );
      expect(wouldRun(fromPassArgs.stderr)).toContain(
        `claude --model sonnet --settings ${gateway} -p`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("launches a caller's dated snapshot as written", async () => {
    const snapshot = "claude-opus-5-5-20260101";
    const { argv, log } = await runRedCiDrive([`--model=${snapshot}`], {
      ...rearm,
      JIG_PROVIDER_MODEL: snapshot,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      EXPECTED_CLAUDE_MODELS: snapshot,
    });
    expect(argv).toHaveLength(2);
    for (const pass of argv) expect(pass).toContain(`--model=${snapshot}`);
    expect(log).toContain(`pass model: ${snapshot} (`);
  });
});
