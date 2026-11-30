/**
 * dispatch: the model a stage's headless pass runs on comes from that
 * stage's own row of `routing.stages` only (`lib/stage-model.ts`).
 */
import { describe, expect, it } from "bun:test";
import { runtimeModel } from "../../shared/model-families.ts";
import { stageOwnModel } from "../lib/stage-model.ts";

const staged = {
  routing: {
    models: { codex: { standard: "terra" } },
    stages: { followup: { models: { codex: { standard: "sol" } } } },
  },
};

describe("stageOwnModel", () => {
  it("gives a Codex account the model the stage's cell names, as Codex takes it", () => {
    expect(stageOwnModel(staged, "codex", "followup", "standard")).toEqual({
      ok: true,
      value: runtimeModel("codex", "sol"),
    });
  });

  it("names no model where only the all-stages row sets the cell, or no configuration was read", () => {
    expect(stageOwnModel(staged, "claude", "followup", "standard")).toEqual({
      ok: true,
      value: null,
    });
    expect(stageOwnModel(staged, "codex", "rearm", "standard")).toEqual({
      ok: true,
      value: null,
    });
    expect(stageOwnModel(undefined, "codex", "followup", "standard")).toEqual({
      ok: true,
      value: null,
    });
  });

  it("fails as unreadable, naming the field, when the routing section does not read", () => {
    const read = stageOwnModel(
      { routing: { stages: { followup: { models: null } } } },
      "claude",
      "followup",
      "standard",
    );
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("unreadable");
    expect(read.failure.reason).toContain(
      "the routing section does not read: routing.stages.followup.models is null",
    );
  });
});
