/**
 * The known model families: each runtime's aliases with their M0 tier, and
 * the model a runtime is given for an alias.
 */
import { describe, expect, it } from "bun:test";
import {
  familiesOf,
  familyOf,
  familyOfModel,
  delegateModel,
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
  it("gives each runtime the model id the alias names, never the alias", () => {
    expect(runtimeModel("claude-code", "opus", {})).toBe("claude-opus-5-5");
    expect(runtimeModel("claude-code", "sonnet", {})).toBe("claude-sonnet-5-5");
    expect(runtimeModel("codex", "sol", {})).toBe("gpt-6.2-sol");
  });

  it("passes a pinned id as written", () => {
    expect(runtimeModel("claude-code", "claude-opus-5-6", {})).toBe(
      "claude-opus-5-6",
    );
  });

  it("gives Claude Code the model its environment's override names for the family", () => {
    const env = {
      ANTHROPIC_DEFAULT_OPUS_MODEL: " us.anthropic.claude-opus-x ",
    };
    expect(runtimeModel("claude-code", "opus", env)).toBe(
      "us.anthropic.claude-opus-x",
    );
    expect(runtimeModel("claude-code", "sonnet", env)).toBe(
      "claude-sonnet-5-5",
    );
  });

  it.each(["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"])(
    "keeps the alias for the provider to resolve while %s is set, whatever its value",
    (name) => {
      for (const value of ["1", "0"])
        expect(runtimeModel("claude-code", "opus", { [name]: value })).toBe(
          "opus",
        );
      expect(runtimeModel("claude-code", "opus", { [name]: "" })).toBe(
        "claude-opus-5-5",
      );
    },
  );

  it("prefers the family's override to the provider's own mapping", () => {
    expect(
      runtimeModel("claude-code", "haiku", {
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "provider-haiku",
      }),
    ).toBe("provider-haiku");
  });

  it("leaves a pinned id and other runtimes to the list, whatever the environment says", () => {
    const env = {
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "provider-opus",
    };
    expect(runtimeModel("claude-code", "claude-opus-5-6", env)).toBe(
      "claude-opus-5-6",
    );
    expect(runtimeModel("codex", "sol", env)).toBe("gpt-6.2-sol");
  });
});

describe("delegateModel", () => {
  it("keeps the alias for Claude Code's Agent tool, which takes only an alias", () => {
    expect(delegateModel("claude-code", "sonnet")).toBe("sonnet");
  });

  it("gives Codex the model id", () => {
    expect(delegateModel("codex", "sol")).toBe("gpt-6.2-sol");
  });
});

describe("sameModel", () => {
  it.each([
    ["opus", "claude-opus-5-5"],
    ["claude-opus-5-5", "claude-opus-5-5-20261101"],
    ["sonnet", "claude-sonnet-5-5-latest"],
    ["claude-3-5-haiku-20241022", "claude-3-5-haiku-latest"],
  ])("reads %s and %s as one model", (a, b) => {
    expect(sameModel("claude-code", a, b, {})).toBe(true);
    expect(sameModel("claude-code", b, a, {})).toBe(true);
  });

  it.each([
    ["opus", "claude-opus-5-6"],
    ["sonnet", "opus"],
    ["claude-opus-5-5", "claude-opus-5"],
  ])("reads %s and %s as two models", (a, b) => {
    expect(sameModel("claude-code", a, b, {})).toBe(false);
  });

  it("reads an alias as the model its provider override names", () => {
    const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: "provider-opus" };
    expect(sameModel("claude-code", "opus", "provider-opus", env)).toBe(true);
    expect(sameModel("claude-code", "opus", "claude-opus-5-5", env)).toBe(
      false,
    );
  });

  it("reads Codex aliases through Codex's families", () => {
    expect(sameModel("codex", "sol", "gpt-6.2-sol")).toBe(true);
  });

  it("passes a name outside the list, or a runtime with none, as written", () => {
    expect(runtimeModel("codex", "gpt-house")).toBe("gpt-house");
    expect(runtimeModel("other", "terra")).toBe("terra");
  });
});
