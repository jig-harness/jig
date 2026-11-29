/**
 * drive-pr suite: a drive the dispatcher starts runs as the `rearm` stage
 * (`ROUTING_STAGE_ENV`), and its passes read that stage's row of
 * `routing.stages` over the all-stages row (`lib/pass-model.ts`).
 */

import { describe, expect, it } from "bun:test";
import { runtimeModel } from "../../../shared/model-families.ts";
import {
  configuredCodexModel,
  configuredPassModel,
  passStage,
  ROUTING_STAGE_ENV,
  resolveModelValue,
} from "../scripts/lib/pass-model.ts";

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
      model: "opus",
      source:
        "routing.stages.rearm.models.claude-code.standard; drive.pass_model is not set",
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
    expect(configuredPassModel(undefined, rearm, unset).model).toBe("sonnet");
    expect(configuredPassModel("followup", rearm, unset).model).toBe("sonnet");
    const complexOnly = () => ({
      routing: {
        stages: { rearm: { models: { "claude-code": { complex: "opus" } } } },
      },
    });
    expect(configuredPassModel("rearm", complexOnly, unset).model).toBe(
      "sonnet",
    );
  });

  it("keeps sonnet where the stage's row names no standard cell, even if the table is unreadable", () => {
    const unreadable = () => ({
      routing: { stages: { followup: { models: null } } },
    });
    expect(configuredPassModel("rearm", unreadable, unset).model).toBe(
      "sonnet",
    );
  });

  it("resolves drive.pass_model's tier through the stage's row", () => {
    expect(configuredPassModel("rearm", rearm, () => "complex")).toEqual({
      model: "opus",
      source:
        "drive.pass_model: the complex tier, routing.stages.rearm.models.claude-code.complex",
    });
    expect(configuredPassModel("rearm", rearm, () => "haiku").model).toBe(
      "haiku",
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
