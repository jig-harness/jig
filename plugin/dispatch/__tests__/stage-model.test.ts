/**
 * dispatch: the model a stage's headless pass runs on is the stage's own
 * cell of `routing.stages`, else the all-stages `routing.models` cell, else
 * the runtime's default, with the host's layers under the repository's
 * (`lib/stage-model.ts`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeModel } from "../../shared/model-families.ts";
import { registerHarness } from "../../shared/agent-harness/index.ts";
import { fakeHarness } from "../../shared/__tests__/fake-harness.ts";
import { stageModel, stageRouting } from "../lib/stage-model.ts";

const staged = {
  routing: {
    models: { codex: { standard: "terra" } },
    stages: { followup: { models: { codex: { standard: "sol" } } } },
  },
};

/** No host layer: the user file left out, no `JIG__` variable. */
const NO_HOST = { JIG_USER_LAYER: "off" };

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true });
});

/** An environment whose user file holds `yaml`. */
function hostWith(yaml: string): { JIG_HOME: string } {
  const home = mkdtempSync(join(tmpdir(), "stage-model-"));
  homes.push(home);
  writeFileSync(join(home, "jig.yaml"), yaml);
  return { JIG_HOME: home };
}

describe("stageModel", () => {
  it("uses the batch's standard cell only when the stage is configured", () => {
    const resolve = (
      values: Record<string, unknown>,
      vendor: "claude" | "codex",
    ) => stageModel(values, vendor, "work_batch", "standard", NO_HOST);
    expect(resolve(staged, "codex")).toEqual({ ok: true, value: null });
    const configured = {
      routing: {
        ...staged.routing,
        stages: { work_batch: { models: { codex: { standard: "sol" } } } },
      },
    };
    expect(resolve(configured, "codex")).toEqual({
      ok: true,
      value: runtimeModel("codex", "sol"),
    });
    expect(resolve(configured, "claude")).toEqual({
      ok: true,
      value: "sonnet",
    });
    expect(
      resolve({ routing: { stages: { work_batch: {} } } }, "codex"),
    ).toEqual({
      ok: true,
      value: runtimeModel("codex", "terra"),
    });
  });

  it("gives the stage's own cell, as the runtime takes it", () => {
    expect(
      stageModel(staged, "codex", "followup", "standard", NO_HOST),
    ).toEqual({ ok: true, value: runtimeModel("codex", "sol") });
  });

  it("falls back to the all-stages cell where the stage's row sets none", () => {
    expect(stageModel(staged, "codex", "rearm", "standard", NO_HOST)).toEqual({
      ok: true,
      value: runtimeModel("codex", "terra"),
    });
  });

  it("runs followup and steward on the runtime's standard default where no routing is set", () => {
    for (const stage of ["followup", "steward"] as const) {
      expect(stageModel({}, "claude", stage, "standard", NO_HOST)).toEqual({
        ok: true,
        value: "sonnet",
      });
      expect(stageModel({}, "codex", stage, "standard", NO_HOST)).toEqual({
        ok: true,
        value: "gpt-5.6-terra",
      });
    }
  });

  it("names no model where no configuration was read", () => {
    expect(
      stageModel(undefined, "codex", "followup", "standard", NO_HOST),
    ).toEqual({ ok: true, value: null });
  });

  it("uses a configured standard cell on a runtime with no defaults, and names none without one", () => {
    const off = registerHarness(fakeHarness);
    try {
      expect(
        stageModel({}, fakeHarness.name, "steward", "standard", NO_HOST),
      ).toEqual({ ok: true, value: null });
      const configured = {
        routing: {
          models: {
            [fakeHarness.runtime]: {
              simple: "house-1",
              standard: "house-1",
              complex: "house-2",
            },
          },
        },
      };
      expect(
        stageModel(
          configured,
          fakeHarness.name,
          "followup",
          "standard",
          NO_HOST,
        ),
      ).toEqual({ ok: true, value: "house-1" });
    } finally {
      off();
    }
  });

  it("reads a host's stage cell from its user file, and the repository's cell over it", () => {
    const host = hostWith(
      "routing:\n  stages:\n    steward:\n      models:\n        claude-code:\n          standard: opus\n",
    );
    expect(stageModel({}, "claude", "steward", "standard", host)).toEqual({
      ok: true,
      value: "opus",
    });
    // The host's stage cell is more specific than the repository's all-stages cell.
    expect(
      stageModel(
        { routing: { models: { "claude-code": { standard: "sonnet" } } } },
        "claude",
        "steward",
        "standard",
        host,
      ),
    ).toEqual({ ok: true, value: "opus" });
    expect(
      stageModel(
        {
          routing: {
            stages: {
              steward: { models: { "claude-code": { standard: "sonnet" } } },
            },
          },
        },
        "claude",
        "steward",
        "standard",
        host,
      ),
    ).toEqual({ ok: true, value: "sonnet" });
  });

  it("lets the dispatcher's JIG__ROUTING variables set a cell over both files", () => {
    const env = {
      ...hostWith(
        "routing:\n  stages:\n    followup:\n      models:\n        codex:\n          standard: sol\n",
      ),
      JIG__ROUTING__STAGES__FOLLOWUP__MODELS__CODEX__STANDARD: "terra",
    };
    expect(stageModel(staged, "codex", "followup", "standard", env)).toEqual({
      ok: true,
      value: runtimeModel("codex", "terra"),
    });
  });

  it("reads case-insensitive routing environment names but excludes adjacent sections", () => {
    const env = {
      ...NO_HOST,
      JIG__routing__models__codex__standard: "sol",
      JIG__ROUTING_EXTRA: "[unclosed",
    };
    expect(stageModel({}, "codex", "followup", "standard", env)).toEqual({
      ok: true,
      value: runtimeModel("codex", "sol"),
    });
  });

  it("reads the variable that sets the whole routing section", () => {
    const env = {
      ...NO_HOST,
      JIG__ROUTING: "{models: {codex: {standard: sol}}}",
    };
    expect(stageModel({}, "codex", "followup", "standard", env)).toEqual({
      ok: true,
      value: runtimeModel("codex", "sol"),
    });
  });

  it("takes only routing from the host's layers, so another section's variable never fails it", () => {
    const host = hostWith(
      "review:\n  sticky_marker: host\nrouting:\n  models:\n    codex:\n      standard: sol\n",
    );
    expect(
      stageRouting(
        { dispatch: { identity: "bot" } },
        { ...host, JIG__REVIEW__BOTS: "[unclosed" },
      ),
    ).toEqual({
      ok: true,
      value: { routing: { models: { codex: { standard: "sol" } } } },
    });
  });

  it("fails as unreadable, naming the field, when the routing section does not read", () => {
    const read = stageModel(
      { routing: { stages: { followup: { models: null } } } },
      "claude",
      "followup",
      "standard",
      NO_HOST,
    );
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("unreadable");
    expect(read.failure.reason).toContain(
      "the routing section does not read: routing.stages.followup.models is null",
    );
  });

  it("fails as unreadable, naming the file, when the host's user file does not read", () => {
    const host = hostWith("routing: [unclosed\n");
    const read = stageModel({}, "claude", "steward", "standard", host);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("unreadable");
    expect(read.failure.reason).toContain(join(host.JIG_HOME, "jig.yaml"));
  });
});
