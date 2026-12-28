/**
 * The known model families: each runtime's aliases with their M0 tier, and
 * the model a runtime is given for an alias.
 */
import { describe, expect, it } from "bun:test";
import {
  familiesOf,
  familyOf,
  familyOfModel,
  M0_TIERS,
  runtimeModel,
  sameModel,
} from "../model-families.ts";

describe("the known families", () => {
  it.each([
    ["claude-code", ["haiku", "sonnet", "opus", "fable"]],
    ["codex", ["luna", "terra", "sol", "astra"]],
  ])(
    "lists %s's families, one per M0 tier, cheapest first",
    (runtime, aliases) => {
      const known = familiesOf(runtime)?.families ?? [];
      expect(known.map((f) => f.alias)).toEqual(aliases);
      expect(known.map((f) => f.tier)).toEqual([...M0_TIERS]);
    },
  );

  it("names OpenAI's models by their ids", () => {
    expect(familyOf("codex", "luna")?.model).toBe("gpt-6-luna");
    expect(familyOf("codex", "terra")?.model).toBe("gpt-6.1-terra");
    expect(familyOf("codex", "sol")?.model).toBe("gpt-6.2-sol");
    expect(familyOf("codex", "astra")?.model).toBe("gpt-6.3-astra");
  });

  it("names the current Fable model by its id", () => {
    expect(familyOf("claude-code", "fable")?.model).toBe("claude-fable-5-2");
  });

  it.each([
    ["codex", "gpt-6.1-sol", "sol"],
    ["codex", "gpt-5.6-terra", "terra"],
    ["codex", "gpt-6-astra", "astra"],
    ["claude-code", "claude-fable-5-1", "fable"],
  ])("recognises %s's earlier id %s as %s", (runtime, model, alias) => {
    expect(familyOfModel(runtime, model)?.alias).toBe(alias);
    expect(runtimeModel(runtime, model)).toBe(model);
  });

  it.each([
    ["claude-opus-5-6", "opus", "strategic"],
    ["claude-sonnet-5-6", "sonnet", "execution"],
  ])(
    "classifies the newer id %s with %s before the alias names it",
    (model, alias, tier) => {
      expect(familyOfModel("claude-code", model)).toMatchObject({
        alias,
        tier,
      });
      expect(familyOf("claude-code", alias)?.model).not.toBe(model);
      expect(runtimeModel("claude-code", model)).toBe(model);
    },
  );

  it("has no list for another runtime", () => {
    expect(familiesOf("other")).toBeUndefined();
    expect(familiesOf("toString")).toBeUndefined();
  });
});

describe("runtimeModel", () => {
  it("gives a compatible client both runtimes' model id for a family alias", () => {
    for (const { alias, model } of familiesOf("claude-code")?.families ?? [])
      expect(runtimeModel("claude-code", alias, true)).toBe(model);
    expect(runtimeModel("claude-code", "opus")).toBe("claude-opus-5-5");
    expect(runtimeModel("claude-code", "sonnet")).toBe("claude-sonnet-5-5");
    expect(runtimeModel("codex", "sol")).toBe("gpt-6.2-sol");
  });

  it("keeps Claude's family alias for an alias-only launcher or delegation", () => {
    for (const { alias } of familiesOf("claude-code")?.families ?? [])
      expect(runtimeModel("claude-code", alias, false)).toBe(alias);
    expect(runtimeModel("codex", "sol", false)).toBe("gpt-6.2-sol");
  });

  it("passes a pinned id or a name outside the list, or a runtime with none, as written", () => {
    expect(runtimeModel("claude-code", "claude-opus-5-6")).toBe(
      "claude-opus-5-6",
    );
    expect(runtimeModel("codex", "gpt-house")).toBe("gpt-house");
    expect(runtimeModel("other", "terra")).toBe("terra");
  });
});

describe("sameModel", () => {
  it("compares an alias with the model id it names, and different releases apart", () => {
    expect(sameModel("claude-code", "opus", "claude-opus-5-5")).toBe(true);
    expect(sameModel("claude-code", "opus", "claude-opus-5-6")).toBe(false);
    expect(sameModel("codex", "sol", "gpt-6.2-sol")).toBe(true);
    expect(sameModel("codex", "gpt-6.1-sol", "gpt-6.2-sol")).toBe(false);
  });

  it("compares Claude aliases with the same context-window suffix", () => {
    expect(sameModel("claude-code", "opus[1m]", "claude-opus-5-5[1m]")).toBe(
      true,
    );
    expect(sameModel("claude-code", "opus[1m]", "claude-opus-5-5")).toBe(false);
  });

  it("keeps explicit snapshots and latest names distinct", () => {
    const dated = "claude-opus-5-5-20260101";
    expect(sameModel("claude-code", dated, dated)).toBe(true);
    for (const other of [
      "claude-opus-5-5-20260201",
      "claude-opus-5-5@20260101",
      "claude-opus-5-5",
      "claude-opus-5-5-latest",
    ])
      expect(sameModel("claude-code", dated, other)).toBe(false);
  });

  it("compares names outside the list as written", () => {
    expect(sameModel("other", "model-a", "model-a")).toBe(true);
    expect(sameModel("other", "model-a", "model-b")).toBe(false);
  });
});
