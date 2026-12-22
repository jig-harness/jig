/**
 * drive-pr suite: a drive the dispatcher starts runs as the `rearm` stage
 * (`ROUTING_STAGE_ENV`), and its passes read that stage's row of
 * `routing.stages` over the all-stages row (`lib/pass-model.ts`).
 */

import { describe, expect, it } from "bun:test";
import { runtimeModel } from "../../../plugin/shared/model-families.ts";
import {
  configuredCodexModel,
  effectivePassAt,
  configuredPassModel,
  passStage,
  ROUTING_STAGE_ENV,
  resolveModelValue,
} from "../../../packages/harness/src/skills/drive-pr/lib/pass-model.ts";

const REARM = {
  routing: {
    models: { codex: { standard: "terra" } },
    stages: {
      rearm: {
        models: {
          codex: { standard: "sol" },
          "claude-code": { standard: "opus", complex: "opus" },
        },
      },
    },
  },
};
const rearm = () => REARM;
const unset = () => undefined;
/** The model Codex is given for the Sol family today. */
const SOL = runtimeModel("codex", "sol");

describe("passStage", () => {
  it("reads the stage the dispatcher names and nothing else", () => {
    expect(passStage({ [ROUTING_STAGE_ENV]: "rearm" })).toBe("rearm");
    expect(passStage({ [ROUTING_STAGE_ENV]: " followup " })).toBe("followup");
    expect(passStage({ [ROUTING_STAGE_ENV]: "review" })).toBeUndefined();
    expect(passStage({})).toBeUndefined();
  });
});

describe("a Codex pass at the rearm stage", () => {
  it("runs on the stage's standard cell over the all-stages one, naming the stage's field", () => {
    expect(configuredCodexModel(rearm, "rearm")).toEqual({
      model: SOL,
      source: "routing.stages.rearm.models.codex.standard (sol)",
    });
  });

  it("runs on the all-stages cell outside a stage, and where the stage's row leaves the cell out", () => {
    expect(configuredCodexModel(rearm).source).toBe(
      "routing.models.codex.standard (terra)",
    );
    expect(configuredCodexModel(rearm, "followup").source).toBe(
      "routing.models.codex.standard (terra)",
    );
  });
});

describe("a Claude Code pass at the rearm stage", () => {
  it("runs on the stage's standard cell when drive.pass_model is not set", () => {
    expect(configuredPassModel("rearm", rearm, unset)).toEqual({
      model: "claude-opus-5-5",
      source:
        "routing.stages.rearm.models.claude-code.standard; drive.pass_model is not set (opus)",
    });
  });

  it("runs on a row written under the stage's configuration name drive", () => {
    const drive = () => ({
      routing: {
        stages: { drive: { models: { "claude-code": { standard: "opus" } } } },
      },
    });
    expect(configuredPassModel("rearm", drive, unset)).toEqual({
      model: "claude-opus-5-5",
      source:
        "routing.stages.drive.models.claude-code.standard; drive.pass_model is not set (opus)",
    });
  });

  it("refuses a malformed stage row instead of reading it as an absent cell", () => {
    for (const models of [
      null,
      { "claude-code": null },
      { "claude-code": { standard: null } },
    ])
      expect(() =>
        configuredPassModel(
          "rearm",
          () => ({ routing: { stages: { rearm: { models } } } }),
          unset,
        ),
      ).toThrow();
  });

  it("keeps the sonnet default outside a stage and at a stage whose row sets no standard cell", () => {
    expect(configuredPassModel(undefined, rearm, unset).model).toBe(
      "claude-sonnet-5-5",
    );
    expect(configuredPassModel("followup", rearm, unset).model).toBe(
      "claude-sonnet-5-5",
    );
    const complexOnly = () => ({
      routing: {
        stages: { rearm: { models: { "claude-code": { complex: "opus" } } } },
      },
    });
    expect(configuredPassModel("rearm", complexOnly, unset).model).toBe(
      "claude-sonnet-5-5",
    );
  });

  it("keeps sonnet where the stage's row names no standard cell, even if the table is unreadable", () => {
    const unreadable = () => ({
      routing: { stages: { followup: { models: null } } },
    });
    expect(configuredPassModel("rearm", unreadable, unset).model).toBe(
      "claude-sonnet-5-5",
    );
  });

  it("resolves drive.pass_model's tier through the stage's row", () => {
    expect(configuredPassModel("rearm", rearm, () => "complex")).toEqual({
      model: "claude-opus-5-5",
      source:
        "drive.pass_model: the complex tier, routing.stages.rearm.models.claude-code.complex (opus)",
    });
    expect(configuredPassModel("rearm", rearm, () => "haiku").model).toBe(
      "claude-haiku-5-5",
    );
  });

  it("keeps the family aliases on an alias-only launcher", () => {
    expect(configuredPassModel("rearm", rearm, unset, false)).toEqual({
      model: "opus",
      source:
        "routing.stages.rearm.models.claude-code.standard; drive.pass_model is not set",
    });
    expect(configuredPassModel(undefined, rearm, unset, false).model).toBe(
      "sonnet",
    );
    expect(configuredPassModel("rearm", rearm, () => "complex", false)).toEqual(
      {
        model: "opus",
        source:
          "drive.pass_model: the complex tier, routing.stages.rearm.models.claude-code.complex",
      },
    );
  });

  it("resolves a --pass-model tier through the stage's row", () => {
    expect(
      resolveModelValue("standard", "--pass-model", rearm, "codex", "rearm"),
    ).toEqual({
      model: SOL,
      source:
        "--pass-model: the standard tier, routing.stages.rearm.models.codex.standard (sol)",
    });
  });
});

describe("an OpenCode pass at the rearm stage", () => {
  const argv = ["opencode", "run", "--prompt", "review"];

  it("reports the command's own model and lets an explicit override replace it", () => {
    const own = [
      ...argv.slice(0, 2),
      "-m",
      "melious/kimi-k3#high",
      ...argv.slice(2),
    ];
    expect(effectivePassAt(own, undefined, "rearm", "melious")).toMatchObject({
      argv: own,
      model: "melious/kimi-k3#high",
    });
    expect(
      effectivePassAt(own, "melious/other", "rearm", "melious"),
    ).toMatchObject({
      argv: [...argv.slice(0, 2), "-m", "melious/other", ...argv.slice(2)],
      model: "melious/other",
    });
  });

  it("with no --pass-model and no model of its own, launches with -m from routing.models.opencode", () => {
    const overlay = () => ({
      routing: {
        models: {
          opencode: {
            simple: "melious/small",
            standard: "melious/kimi-k3#high",
            complex: "melious/large",
          },
        },
      },
    });
    expect(
      effectivePassAt(argv, undefined, "rearm", "melious", overlay),
    ).toEqual({
      argv: [
        ...argv.slice(0, 2),
        "-m",
        "melious/kimi-k3#high",
        ...argv.slice(2),
      ],
      model: "melious/kimi-k3#high",
      source: "routing.models.opencode.standard",
    });
  });

  it("names a malformed stage model instead of treating it as another provider", () => {
    const overlay = () => ({
      routing: {
        stages: {
          rearm: {
            models: { opencode: { standard: "model-without-provider" } },
          },
        },
      },
    });
    expect(() =>
      effectivePassAt(argv, undefined, "rearm", "melious", overlay),
    ).toThrow(
      "routing.stages.rearm.models.opencode.standard must name a provider-qualified model",
    );
  });

  it("keeps canonical error field paths while reporting written source labels for opencode", () => {
    const provider = "example-provider";
    const driveBad = () => ({
      routing: {
        stages: {
          drive: {
            models: { opencode: { standard: "model-without-provider" } },
          },
        },
      },
    });
    expect(() =>
      effectivePassAt(argv, undefined, "rearm", provider, driveBad),
    ).toThrow(
      "routing.stages.rearm.models.opencode.standard must name a provider-qualified model",
    );

    const driveGood = () => ({
      routing: {
        stages: {
          drive: {
            models: {
              opencode: { standard: `${provider}/example-model#high` },
            },
          },
        },
      },
    });
    expect(
      effectivePassAt(argv, undefined, "rearm", provider, driveGood).source,
    ).toBe("routing.stages.drive.models.opencode.standard");
  });

  it("tries the compatible all-stages cell when the stage cell targets another provider", () => {
    const overlay = () => ({
      routing: {
        models: {
          opencode: {
            simple: "melious/global",
            standard: "melious/global",
            complex: "melious/global",
          },
        },
        stages: {
          rearm: { models: { opencode: { standard: "opencode-go/stage" } } },
        },
      },
    });
    for (const [provider, model] of [
      ["melious", "melious/global"],
      ["opencode-go", "opencode-go/stage"],
      ["openrouter", null],
    ] as const)
      expect(
        effectivePassAt(argv, undefined, "rearm", provider, overlay).model,
      ).toBe(model);
  });
});
