import { describe, expect, it } from "bun:test";
import {
  parseRoutingModels,
  subagentModelCell,
  workBatchModelCell,
} from "../scripts/lib/routing.ts";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

describe("subagent and batch routing", () => {
  const stages = { work_batch: { models: { codex: { standard: "sol" } } } };

  it("uses the batch's standard cell only when the stage is declared", () => {
    expect(workBatchModelCell({ routing: { stages } }, "codex")?.model).toBe(
      "sol",
    );
    expect(
      workBatchModelCell({ routing: { stages } }, "claude-code")?.model,
    ).toBe("sonnet");
    expect(
      workBatchModelCell({ routing: { stages } }, "other"),
    ).toBeUndefined();
    expect(workBatchModelCell({ routing: {} }, "codex")).toBeUndefined();
  });

  it("resolves role models before stage, all-stage and runtime tier defaults", () => {
    const routing = {
      stages: { work_batch: { models: { codex: { standard: "terra" } } } },
      models: { codex: { standard: "sol" } },
      subagents: {
        scout: { codex: "luna" },
        review_standard: { codex: "standard", "claude-code": "standard" },
      },
    };
    expect(
      subagentModelCell({ routing }, "codex", "scout", "work_batch")?.model,
    ).toBe("luna");
    expect(
      subagentModelCell({ routing }, "codex", "review_standard", "work_batch")
        ?.model,
    ).toBe("terra");
    expect(
      subagentModelCell({ routing }, "codex", "review_standard", "pickup")
        ?.model,
    ).toBe("sol");
    expect(
      subagentModelCell({ routing }, "claude-code", "review_standard")?.model,
    ).toBe("sonnet");
    expect(
      subagentModelCell({ routing }, "codex", "ci_repair", "work_batch"),
    ).toBeUndefined();
  });

  it("reports an explicitly selected tier without a model for the runtime", () => {
    const routing = { subagents: { ci_repair: { other: "standard" } } };
    expect(() => subagentModelCell({ routing }, "other", "ci_repair")).toThrow(
      "routing.subagents.ci_repair.other",
    );
  });

  it("validates all role models while loading the routing table", () => {
    expect(() =>
      parseRoutingModels({
        routing: { subagents: { ci_repair: { codex: "unclassified" } } },
      }),
    ).toThrow("routing.subagents.ci_repair.codex");
    expect(() =>
      parseRoutingModels({
        routing: { subagents: { ci_repair: { codex: "luna" } } },
      }),
    ).toThrow("Scout");
  });

  it("refuses a stage argument for work_batch", () => {
    const result = spawnSync(
      "bun",
      [
        resolve(import.meta.dir, "../scripts/resolve-role.ts"),
        "work_batch",
        "codex",
        "pickup",
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage: resolve-role.ts");
  });
});
