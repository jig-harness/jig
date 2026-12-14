/**
 * drive-pr suite: the model `drive.ts` runs each pass on — `sonnet` with no
 * setting, `drive.pass_model` or `--pass-model` (a routing tier resolved
 * through the tier-to-model table) when set — named in the driver log and
 * carried by the command a dry run says it would run. A provider account's
 * pinned `--model` outranks a consumer's `routing.subagents.ci_repair` alias,
 * with or without a declared context window.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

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

describe("the CI repair pass model", () => {
  // This suite runs inside a drive pass as often as not, and a provider
  // account's launch exports its identity into everything beneath it. These
  // probes model subscription accounts unless they set the identity
  // themselves; the context-window variable comes from the account too.
  const ACCOUNT_ENV = [
    "JIG_PROVIDER_IDENTITY",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  ] as const;
  let ambient: Map<string, string | undefined>;
  beforeEach(() => {
    ambient = new Map(ACCOUNT_ENV.map((k) => [k, process.env[k]] as const));
    for (const key of ACCOUNT_ENV) delete process.env[key];
  });
  afterEach(() => {
    for (const [key, value] of ambient) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("uses the role's tier on the drive stage and keeps other command arguments", () => {
    const argv = ["claude", "--model", "opus", ...CLAUDE_PASS.slice(1)];
    const overlay = () => ({
      routing: {
        subagents: { ci_repair: { "claude-code": "standard" } },
        stages: { rearm: { models: { "claude-code": { standard: "opus" } } } },
      },
    });
    expect(ciRepairPassModel(argv, () => ({}), "rearm")).toEqual(argv);
    expect(ciRepairPassModel(argv, overlay, "pickup")).toEqual([
      "claude",
      "--model",
      "sonnet",
      ...CLAUDE_PASS.slice(1),
    ]);
    expect(ciRepairPassModel(argv, overlay, "rearm")).toEqual(argv);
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
    const before = process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "200000";
    try {
      expect(() =>
        ciRepairPassModel(
          ["claude", "--model", "gateway/model", ...CLAUDE_PASS.slice(1)],
          () => ({
            routing: {
              subagents: { ci_repair: { "claude-code": "standard" } },
            },
          }),
          "rearm",
        ),
      ).toThrow(
        "cannot replace the model of a pass with a declared context window",
      );
    } finally {
      if (before === undefined)
        delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
      else process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = before;
    }
  });

  it("keeps a provider account's pinned model instead of the role's alias", () => {
    // A dispatched drive on an Anthropic-compatible provider account: its
    // launch exports the account's identity, and the dispatcher pinned the
    // account's model into the pass command. A consumer's subscription
    // `ci_repair` alias must not replace it, with or without the declared
    // context window, and the pass must not be refused for having one.
    process.env.JIG_PROVIDER_IDENTITY = "provider:example:0123456789ab";
    const argv = [
      "claude",
      "--model",
      "deepseek/deepseek-v4.1-flash",
      ...CLAUDE_PASS.slice(1),
    ];
    const overlay = () => ({
      routing: {
        subagents: { ci_repair: { "claude-code": "standard" } },
      },
    });
    expect(ciRepairPassModel(argv, overlay, "rearm")).toEqual(argv);
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "200000";
    expect(ciRepairPassModel(argv, overlay, "rearm")).toEqual(argv);
  });

  it("keeps the model the dispatcher pins across the review and CI-repair passes", () => {
    // `driveCommand()` builds the pass command for a provider account: the
    // dispatcher's `withHarnessModel` pins `record.provider.model`, without
    // passing `--pass-model`, so the driver's `passModelOverride` is false.
    process.env.JIG_PROVIDER_IDENTITY = "provider:example:0123456789ab";
    const dispatched = [
      "claude",
      "--model",
      "gateway/pinned-model",
      ...CLAUDE_PASS.slice(1),
    ];
    const overlay = () => ({
      routing: {
        subagents: { ci_repair: { "claude-code": "standard" } },
      },
    });
    expect(
      effectivePassAt(dispatched, undefined, "rearm", undefined, overlay),
    ).toMatchObject({
      argv: dispatched,
      model: "gateway/pinned-model",
    });
    expect(ciRepairPassModel(dispatched, overlay, "rearm")).toEqual(dispatched);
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
