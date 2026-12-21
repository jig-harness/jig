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
  it("gives Claude Code the alias and Codex the model id", () => {
    expect(runtimeModel("claude-code", "opus")).toBe("opus");
    expect(runtimeModel("codex", "sol")).toBe("gpt-6.2-sol");
  });

  it("passes a name outside the list, or a runtime with none, as written", () => {
    expect(runtimeModel("codex", "gpt-house")).toBe("gpt-house");
    expect(runtimeModel("other", "terra")).toBe("terra");
  });
});
