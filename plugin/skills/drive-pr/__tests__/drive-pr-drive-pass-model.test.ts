/**
 * drive-pr suite: the model `drive.ts` runs each pass on — `sonnet` with no
 * setting, `drive.pass_model` or `--pass-model` (a routing tier resolved
 * through the tier-to-model table) when set — named in the driver log and
 * carried by the command a dry run says it would run. On a harness that
 * cannot name a model on a provider, a provider account's pinned `--model`
 * outranks a consumer's `routing.subagents.ci_repair` alias, with or without
 * a declared context window.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  ciRepairPassModel,
  effectivePassAt,
} from "../scripts/lib/pass-model.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { runDrive } from "./drive-loop-harness.ts";

useDrivePrSuite();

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
  "..",
  "scripts",
  "lib",
  "pass-model.ts",
);

/** This process's environment without a provider account's launch variables. */
function subscriptionEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      key !== "JIG_PROVIDER_IDENTITY" &&
      key !== "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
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
  expectSpawnExit(result, 0);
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
      pickup: ["claude", "--model", "sonnet", ...CLAUDE_PASS.slice(1)],
      rearm: argv,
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
    expect(String(out.message)).toContain(
      "cannot replace the model of a pass with a declared context window",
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
    { env: { DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1", ...env } },
  );
}

/** The command the dry run says it would run. */
function wouldRun(stderr: string): string {
  return /\(dry-run\) would run: (.*)/.exec(stderr)?.[1] ?? "";
}

describe("the pass model", () => {
  it("is sonnet with no setting, added after claude and named in the driver log", async () => {
    const r = await dryRun([]);
    expect(wouldRun(r.stderr)).toBe(
      "claude --model sonnet -p /jig:drive-pr --bots-only 999",
    );
    expect(r.stderr).toContain(
      "pass model: sonnet (the default; drive.pass_model is not set)",
    );
    const log = /driver log → (\S+)/.exec(r.stderr)?.[1] ?? "";
    expect(readFileSync(log, "utf8")).toContain("pass model: sonnet");
  });

  it("is drive.pass_model when set, a tier resolved through routing.models", async () => {
    const r = await dryRun([], { JIG__DRIVE__PASS_MODEL: "strategic" });
    expect(wouldRun(r.stderr)).toStartWith("claude --model opus -p");
    expect(r.stderr).toContain(
      "pass model: opus (drive.pass_model: the complex tier (strategic), routing.models.claude-code.complex)",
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
      { env: { DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1" } },
    );
    expect(wouldRun(r.stderr)).toBe(
      "claude --model haiku -p /jig:drive-pr 999",
    );
    expect(r.stderr).toContain(
      "pass model: haiku (--pass-model, replacing the pass command's --model opus)",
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
        { env: { DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1", ...env } },
      );
    const setting = await armed([], "opus", {
      JIG__DRIVE__PASS_MODEL: "strategic",
    });
    expect(setting.stderr).toContain(
      "pass model: opus (drive.pass_model: the complex tier (strategic), routing.models.claude-code.complex, as the pass command's --model)",
    );
    const flag = await armed(["--pass-model", "complex"], "opus");
    expect(wouldRun(flag.stderr)).toBe(
      "claude --model opus -p /jig:drive-pr 999",
    );
    expect(flag.stderr).toContain(
      "pass model: opus (--pass-model: the complex tier, routing.models.claude-code.complex)",
    );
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
    expectSpawnExit({ ...r, stdout: null }, 2);
    expect(r.stderr).toContain("--pass-model applies to a Claude Code pass");
  });

  it("refuses a drive.pass_model that is not one word", async () => {
    const r = await dryRun([], { JIG__DRIVE__PASS_MODEL: "two words" });
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("drive.pass_model");
  });
});
