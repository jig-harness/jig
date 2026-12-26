/**
 * drive-pr suite: the model name each pass hands to `claude` when the
 * environment, the account's settings or `--settings` may send it to a gateway
 * or map the alias: the alias or the command's own pin, never a catalog id.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  CLAUDE_PASS,
  COMPATIBLE_CLAUDE,
  launchedModels,
  loggedReviewModels,
  OPUS_REARM,
  ROUND_READY,
  runRedCiDrive,
  wouldRun,
} from "./pass-model-drives.ts";
import { runDrive } from "./scratch-policy.ts";

useDrivePrSuite(); // Measured: slowest case ~8 s on a shared runner; a starved one passes 30 s; 120 s end-to-end budget.
setDefaultTimeout(120_000);

describe("Claude model choices at launch", () => {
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
      expect(loggedReviewModels(log)).toEqual(["opus"]);
    },
  );

  it("keeps the alias the account's settings map, without naming the mapped model", async () => {
    const marker = "settings-model-marker";
    const { argv, log } = await runRedCiDrive(
      ["--model", "opus"],
      {
        ...OPUS_REARM,
        JIG_PROVIDER_IDENTITY: "",
        CLAUDE_SETTINGS_MARKER: marker,
      },
      { ANTHROPIC_DEFAULT_OPUS_MODEL: marker },
    );
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(JSON.stringify(argv)).not.toContain(marker);
    expect(loggedReviewModels(log)).toEqual(["opus"]);
    expect(log).not.toContain(marker);
  });

  it("keeps the alias a model override in the environment maps, without naming it", async () => {
    const marker = "environment-model-marker";
    const { argv, log } = await runRedCiDrive(["--model", "opus"], {
      ...OPUS_REARM,
      JIG_PROVIDER_IDENTITY: "",
      ANTHROPIC_DEFAULT_OPUS_MODEL: marker,
    });
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(JSON.stringify(argv)).not.toContain(marker);
    expect(log).not.toContain(marker);
  });

  it("keeps the command's pin through CI repair when the account's settings select a gateway", async () => {
    const { argv, log } = await runRedCiDrive(
      ["--model", "opus"],
      {
        ...OPUS_REARM,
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
        ...OPUS_REARM,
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
          ...OPUS_REARM,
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
});
