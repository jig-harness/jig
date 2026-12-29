/**
 * drive-pr suite: the model name each pass hands to `claude`: the catalog id
 * when the client's version takes one, the family alias on an older or unknown
 * client, and a profile's own alias or a dated snapshot as the caller wrote it.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  launchedModels,
  OPUS_REARM,
  loggedReviewModels,
  runRedCiDrive,
} from "./pass-model-drives.ts";

useDrivePrSuite(); // Measured: slowest case ~8 s on a shared runner; a starved one passes 30 s; 120 s end-to-end budget.
setDefaultTimeout(120_000);

describe("Claude model choices at launch", () => {
  it("keeps a profiled Opus alias and its context window on both passes", async () => {
    const { argv, log } = await runRedCiDrive(["--model", "opus"], {
      ...OPUS_REARM,
      JIG_PROVIDER_MODEL: "opus",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      EXPECTED_CONTEXT_WINDOW: "200000",
    });
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
    expect(loggedReviewModels(log)).toEqual(["opus"]);
    expect(log).toContain("CI repair pass model: opus (");
  });

  it.each(["opus", "sonnet"])(
    "runs the catalog id %s on a compatible subscription client",
    async (alias) => {
      const model = `claude-${alias}-5-5`;
      const { argv, log } = await runRedCiDrive([], {
        JIG_PROVIDER_IDENTITY: "",
        ...(alias === "opus" ? OPUS_REARM : {}),
        EXPECTED_CLAUDE_MODELS: model,
        JIG__routing__subagents__ci_repair: JSON.stringify({
          "claude-code": alias,
        }),
      });
      expect(launchedModels(argv)).toEqual([model, model]);
      expect(loggedReviewModels(log)).toEqual([model]);
    },
  );

  it.each(["opus", "sonnet"])(
    "runs the family alias %s on an alias-only launcher",
    async (model) => {
      const { argv, log } = await runRedCiDrive([], {
        JIG_PROVIDER_IDENTITY: "",
        CLAUDE_STUB_VERSION: "",
        CLAUDE_CODE_EXECPATH: "/opt/claude/versions/2.1.354",
        ...(model === "opus" ? OPUS_REARM : {}),
        EXPECTED_CLAUDE_MODELS: model,
        JIG__routing__subagents__ci_repair: JSON.stringify({
          "claude-code": model,
        }),
      });
      expect(launchedModels(argv)).toEqual([model, model]);
      expect(loggedReviewModels(log)).toEqual([model]);
    },
  );

  it("asks an unversioned claude for its version and gives a supported one the catalog id", async () => {
    const { argv, log } = await runRedCiDrive([], {
      ...OPUS_REARM,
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
    expect(loggedReviewModels(log)).toEqual(["claude-opus-5-5"]);
  });

  it("keeps the alias on an unversioned claude that reports an older release", async () => {
    const { argv } = await runRedCiDrive([], {
      ...OPUS_REARM,
      JIG_PROVIDER_IDENTITY: "",
      CLAUDE_CODE_EXECPATH: "",
      CLAUDE_STUB_VERSION: "2.1.200",
      EXPECTED_CLAUDE_MODELS: "opus",
      JIG__routing__subagents__ci_repair: '{"claude-code":"opus"}',
    });
    expect(launchedModels(argv)).toEqual(["opus", "opus"]);
  });

  it("launches a caller's dated snapshot as written", async () => {
    const snapshot = "claude-opus-5-5-20260101";
    const { argv, log } = await runRedCiDrive([`--model=${snapshot}`], {
      ...OPUS_REARM,
      JIG_PROVIDER_MODEL: snapshot,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      EXPECTED_CLAUDE_MODELS: snapshot,
    });
    expect(argv).toHaveLength(2);
    for (const pass of argv) expect(pass).toContain(`--model=${snapshot}`);
    expect(loggedReviewModels(log)).toEqual([snapshot]);
  });
});
