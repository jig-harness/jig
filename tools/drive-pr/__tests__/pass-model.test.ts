/**
 * drive-pr suite: the model a drive's passes run on (`lib/pass-model.ts`):
 * `--pass-model` over the pass command's own `--model` over the configured
 * one, a routing tier resolved through the tier-to-model table, and a pass
 * command that is not Claude Code's left to choose its own.
 */

import { describe, expect, it } from "bun:test";
import { registerHarness } from "../../../plugin/shared/agent-harness/index.ts";
import { fakeHarness } from "../../../plugin/shared/__tests__/fake-harness.ts";
import {
  diagLines,
  parseDiagText,
} from "../../../packages/harness/src/skills/drive-pr/lib/claim.ts";
import {
  effectivePass,
  withOwnSettings,
  type PassModel,
  PassModelUsageError,
  resolveModelValue,
  withoutModel,
} from "../../../packages/harness/src/skills/drive-pr/lib/pass-model.ts";

const PASS = ["claude", "-p", "/jig:drive-pr --bots-only 7"];
const SONNET: PassModel = { model: "sonnet", source: "the default" };
const configured = () => SONNET;
const noRouting = () => ({});

describe("resolveModelValue", () => {
  it("takes a model id as written and an alias as the model id it names", () => {
    expect(resolveModelValue("sonnet", "--pass-model", noRouting)).toEqual({
      alias: "sonnet",
      model: "claude-sonnet-5-5",
      source: "--pass-model: the model sonnet names",
    });
    expect(
      resolveModelValue("claude-opus-5-6", "--pass-model", noRouting),
    ).toEqual({ model: "claude-opus-5-6", source: "--pass-model" });
    expect(
      resolveModelValue("claude-sonnet-4-5", "drive.pass_model", noRouting)
        .model,
    ).toBe("claude-sonnet-4-5");
  });

  it("resolves a tier through the default tier-to-model table", () => {
    expect(
      resolveModelValue("standard", "drive.pass_model", noRouting),
    ).toEqual({
      alias: "sonnet",
      model: "claude-sonnet-5-5",
      source:
        "drive.pass_model: the standard tier, routing.models.claude-code.standard (sonnet)",
    });
    expect(resolveModelValue("complex", "--pass-model", noRouting).model).toBe(
      "claude-opus-5-5",
    );
  });

  it("reads the legacy tier names as standard and complex", () => {
    expect(
      resolveModelValue("execution", "drive.pass_model", noRouting),
    ).toEqual({
      alias: "sonnet",
      model: "claude-sonnet-5-5",
      source:
        "drive.pass_model: the standard tier (execution), routing.models.claude-code.standard (sonnet)",
    });
    expect(
      resolveModelValue("strategic", "--pass-model", noRouting).model,
    ).toBe("claude-opus-5-5");
  });

  it("resolves a tier through the repository's own table", () => {
    const routing = () => ({
      routing: {
        models: { "claude-code": { execution: "opus", strategic: "fable" } },
      },
    });
    expect(resolveModelValue("execution", "--pass-model", routing).model).toBe(
      "claude-opus-5-5",
    );
    expect(resolveModelValue("complex", "--pass-model", routing).model).toBe(
      "claude-fable-5-2",
    );
  });

  it("keeps a classified Claude model in the complete CLI pass argv", () => {
    const routing = () => ({
      routing: {
        models: { "claude-code": { complex: "claude-provider-model" } },
        model_tiers: {
          "claude-code": {
            "claude-provider-model": {
              tier: "strategic",
              reason: "the provider supports this CLI model",
            },
          },
        },
      },
    });
    const resolve = (value: string, where: string, runtime?: string) =>
      resolveModelValue(value, where, routing, runtime);
    expect(
      effectivePass(PASS, "complex", () => SONNET, undefined, resolve),
    ).toMatchObject({
      argv: ["claude", "--model", "claude-provider-model", ...PASS.slice(1)],
      model: "claude-provider-model",
    });
  });

  it("gives a Codex tier or family alias as the model the family names", () => {
    expect(
      resolveModelValue("complex", "--pass-model", noRouting, "codex"),
    ).toEqual({
      alias: "sol",
      model: "gpt-6.2-sol",
      source:
        "--pass-model: the complex tier, routing.models.codex.complex (sol)",
    });
    expect(
      resolveModelValue("terra", "--pass-model", noRouting, "codex"),
    ).toEqual({
      alias: "terra",
      model: "gpt-6.1-terra",
      source: "--pass-model: the model terra names",
    });
  });

  it("refuses a value that is not one word", () => {
    expect(() =>
      resolveModelValue("--model sonnet", "--pass-model", noRouting),
    ).toThrow(PassModelUsageError);
    expect(() =>
      resolveModelValue("sonnet\u001b", "--pass-model", noRouting),
    ).toThrow(PassModelUsageError);
    expect(() => resolveModelValue("", "--pass-model", noRouting)).toThrow(
      PassModelUsageError,
    );
  });
});

describe("withOwnSettings", () => {
  const VIA_ALIAS: PassModel = {
    model: "claude-sonnet-5-5",
    source: "the default",
    alias: "sonnet",
  };

  it("puts the family alias back once the final command chooses its own settings", () => {
    const pass = effectivePass(PASS, undefined, () => VIA_ALIAS);
    const argv = [...pass.argv, "--settings", "provider.json"];
    expect(withOwnSettings(pass, argv)).toEqual({
      argv: [
        "claude",
        "--model",
        "sonnet",
        ...PASS.slice(1),
        "--settings",
        "provider.json",
      ],
      model: "sonnet",
      source:
        "the default, as written: the pass command chooses its own settings",
    });
  });

  it("leaves another program's model alone", () => {
    const codex = {
      argv: ["codex", "-m", "gpt-6.2-sol", "exec", "--settings", "x"],
      model: "gpt-6.2-sol",
      source: "--pass-model: the model sol names",
      alias: "sol",
    };
    expect(withOwnSettings(codex, codex.argv)).toEqual(codex);
  });

  it("keeps the model and takes the final command where nothing else changes", () => {
    const pass = effectivePass(PASS, undefined, () => VIA_ALIAS);
    const argv = [...pass.argv, "--permission-mode", "default"];
    expect(withOwnSettings(pass, argv)).toEqual({ ...pass, argv });
    const pinned = effectivePass(PASS, undefined, () => ({
      model: "claude-opus-5-6",
      source: "drive.pass_model",
    }));
    expect(
      withOwnSettings(pinned, [...pinned.argv, "--settings", "p.json"]).model,
    ).toBe("claude-opus-5-6");
  });
});

describe("effectivePass", () => {
  it.each([
    [["--settings", "provider.json"]],
    [["--setting-sources", "project"]],
    [["--settings=provider.json"]],
  ])(
    "leaves a family alias for Claude Code to resolve when the pass command loads its own settings (%s)",
    (words: string[]) => {
      const argv = ["claude", ...words, "-p", "/jig:drive-pr --bots-only 7"];
      const viaAlias: PassModel = {
        model: "claude-sonnet-5-5",
        source: "the default",
        alias: "sonnet",
      };
      const chosen = effectivePass(argv, undefined, () => viaAlias);
      expect(chosen.model).toBe("sonnet");
      expect(chosen.argv).toContain("sonnet");
      expect(chosen.source).toBe(
        "the default, as written: the pass command chooses its own settings",
      );
      const own = effectivePass(
        ["claude", "--model", "opus", ...argv.slice(1)],
        undefined,
        () => viaAlias,
      );
      expect(own.model).toBe("opus");
      expect(own.argv).not.toContain("claude-opus-5-5");
    },
  );

  it("gives the model id when the pass command loads no settings of its own", () => {
    const chosen = effectivePass(PASS, undefined, () => ({
      model: "claude-sonnet-5-5",
      source: "the default",
      alias: "sonnet",
    }));
    expect(chosen.model).toBe("claude-sonnet-5-5");
  });

  it("adds the configured model after claude when nothing names one", () => {
    expect(effectivePass(PASS, undefined, configured)).toEqual({
      argv: ["claude", "--model", "sonnet", ...PASS.slice(1)],
      model: "sonnet",
      source: "the default",
    });
  });

  it("keeps the pass command's own --model, in either spelling, whatever the setting says, an alias as its id", () => {
    const unread = () => {
      throw new Error("the setting cannot be read");
    };
    const own = ["claude", "--model", "opus", ...PASS.slice(1)];
    expect(effectivePass(own, undefined, unread)).toEqual({
      argv: ["claude", "--model", "claude-opus-5-5", ...PASS.slice(1)],
      alias: "opus",
      model: "claude-opus-5-5",
      source: "the pass command's own --model opus",
    });
    const inline = ["claude", "--model=haiku", ...PASS.slice(1)];
    expect(effectivePass(inline, undefined, unread).model).toBe(
      "claude-haiku-5-5",
    );
    expect(effectivePass(own, undefined, configured).source).toBe(
      "the pass command's own --model opus",
    );
    const pinned = ["claude", "--model", "claude-opus-5-6", ...PASS.slice(1)];
    expect(effectivePass(pinned, undefined, unread)).toEqual({
      argv: pinned,
      model: "claude-opus-5-6",
      source: "the pass command's own --model",
    });
  });

  it("names the setting an own --model came from when the configuration resolves to it", () => {
    const own = ["claude", "--model", "sonnet", ...PASS.slice(1)];
    expect(effectivePass(own, undefined, configured)).toEqual({
      argv: ["claude", "--model", "claude-sonnet-5-5", ...PASS.slice(1)],
      alias: "sonnet",
      model: "claude-sonnet-5-5",
      source: "the default, as the pass command's --model",
    });
  });

  it("reads an own --model that names no model as none", () => {
    for (const own of [
      ["claude", "--model=", ...PASS.slice(1)],
      ["claude", "--model", "", ...PASS.slice(1)],
    ]) {
      const pass = effectivePass(own, undefined, configured);
      expect([pass.model, pass.argv]).toEqual([null, own]);
      expect(pass.source).toContain("which names no model");
    }
  });

  it("names --pass-model alone when it names the model the pass command already carries", () => {
    for (const written of [
      "opus",
      "claude-opus-5-5",
      "claude-opus-5-5-20261101",
      "claude-opus-5-5-latest",
    ]) {
      const own = ["claude", "--model", written, ...PASS.slice(1)];
      const pass = effectivePass(own, "complex", configured);
      expect([pass.argv, pass.source]).toEqual([
        ["claude", "--model", "claude-opus-5-5", ...PASS.slice(1)],
        "--pass-model: the complex tier, routing.models.claude-code.complex (opus)",
      ]);
    }
  });

  it("replaces an own alias with another model of its family, naming what it replaced", () => {
    const own = ["claude", "--model", "opus", ...PASS.slice(1)];
    const pass = effectivePass(own, "claude-opus-5-6", configured);
    expect([pass.argv, pass.model, pass.source]).toEqual([
      ["claude", "--model", "claude-opus-5-6", ...PASS.slice(1)],
      "claude-opus-5-6",
      "--pass-model, replacing the pass command's --model opus",
    ]);
  });

  it("lets --pass-model replace the pass command's own --model where it stands", () => {
    const own = ["claude", "-p", "/jig:drive-pr 7", "--model=haiku"];
    const pass = effectivePass(own, "opus", configured);
    expect(pass.argv).toEqual([
      "claude",
      "-p",
      "/jig:drive-pr 7",
      "--model",
      "claude-opus-5-5",
    ]);
    expect(pass.source).toBe(
      "--pass-model: the model opus names, replacing the pass command's --model haiku",
    );
  });

  it("escapes a replaced model before including it in the driver log source", () => {
    const pass = effectivePass(
      ["claude", "--model", "old\u202Emodel", "-p", "x"],
      "opus",
      configured,
    );
    expect(pass.source).toContain('"old\\u202emodel"');
    expect(pass.source).not.toContain("old\u202Emodel");
  });

  it("knows Claude Code's CLI by its program name, a full path or a Windows launcher", () => {
    for (const program of ["/home/me/.local/bin/claude", "claude.exe"])
      expect(
        effectivePass([program, "-p", "x 7"], undefined, configured).argv,
      ).toEqual([program, "--model", "sonnet", "-p", "x 7"]);
  });

  it("leaves another pass command to choose its own model", () => {
    const other = ["other-agent", "run", "/jig:drive-pr 7"];
    expect(effectivePass(other, undefined, configured)).toEqual({
      argv: other,
      model: null,
      source: "chosen by the pass command (other-agent)",
    });
    expect(() => effectivePass(other, "sonnet", configured)).toThrow(
      PassModelUsageError,
    );
  });

  it("runs a Codex pass on its own model, else routing.models.codex's standard tier after exec, else Codex's own", () => {
    const codex = ["codex", "exec", "/jig:drive-pr 7"];
    const routed = () => ({
      model: "gpt-example",
      source: "routing.models.codex.standard",
    });
    const none = () => ({ model: null, source: "Codex's own configuration" });
    expect(effectivePass(codex, undefined, configured, routed)).toEqual({
      argv: ["codex", "exec", "-m", "gpt-example", "/jig:drive-pr 7"],
      model: "gpt-example",
      source: "routing.models.codex.standard",
    });
    expect(effectivePass(codex, undefined, configured, none)).toEqual({
      argv: codex,
      model: null,
      source: "Codex's own configuration",
    });
    const own = ["codex", "exec", "-m", "gpt-own", "/jig:drive-pr 7"];
    expect(effectivePass(own, undefined, configured, routed)).toEqual({
      argv: own,
      model: "gpt-own",
      source: "the pass command's own model",
    });
    expect(
      effectivePass(own, "gpt-override", configured, routed),
    ).toMatchObject({
      argv: ["codex", "exec", "-m", "gpt-override", "/jig:drive-pr 7"],
      model: "gpt-override",
    });
  });

  it("replaces all Codex model flags while preserving the prompt and other arguments", () => {
    const prompt = "Use jig:drive-pr with --model mentioned in prose";
    const pass = [
      "codex",
      "exec",
      "--model=old",
      "-m",
      "other",
      "--json",
      prompt,
    ];
    expect(effectivePass(pass, "gpt-new", configured).argv).toEqual([
      "codex",
      "exec",
      "-m",
      "gpt-new",
      "--json",
      prompt,
    ]);
    expect(() => effectivePass(pass, "two words", configured)).toThrow(
      PassModelUsageError,
    );
  });

  it("has nothing to decide without a pass command", () => {
    expect(effectivePass([], undefined, configured).model).toBeNull();
  });
});

describe("withoutModel", () => {
  it("replaces attached Codex short model options", () => {
    for (const option of ["-mold", "-m=old"]) {
      const argv = ["codex", "exec", option, "prompt"];
      expect(effectivePass(argv, undefined, configured).model).toBe("old");
      expect(effectivePass(argv, "gpt-new", configured).argv).toEqual([
        "codex",
        "exec",
        "-m",
        "gpt-new",
        "prompt",
      ]);
      expect(withoutModel(argv)).toEqual(["codex", "exec", "prompt"]);
    }
  });

  it("preserves model-like prompt content after the option terminator", () => {
    for (const prompt of ["--model=old is an example", "-mold", "--model"]) {
      const argv = ["codex", "exec", "--", prompt];
      expect(withoutModel(argv)).toEqual(argv);
      expect(effectivePass(argv, "gpt-new", configured).argv).toEqual([
        "codex",
        "exec",
        "-m",
        "gpt-new",
        "--",
        prompt,
      ]);
      expect(withoutModel(["codex", "exec", "-mold", "--", prompt])).toEqual(
        argv,
      );
    }
  });

  it("drops a claude pass's --model, so a model id is never read as the PR", () => {
    expect(
      withoutModel(["claude", "--model", "claude-sonnet-4-5", "-p", "x"]),
    ).toEqual(["claude", "-p", "x"]);
    expect(
      withoutModel(["claude", "--model", "a", "--model=b", "-p", "x"]),
    ).toEqual(["claude", "-p", "x"]);
    expect(withoutModel(["codex", "exec", "-m", "4", "x"])).toEqual([
      "codex",
      "exec",
      "x",
    ]);
    expect(withoutModel(["other-agent", "--model", "4"])).toEqual([
      "other-agent",
      "--model",
      "4",
    ]);
  });
});

describe("a pass command naming --model twice", () => {
  it("ends with one --model, the flag's", () => {
    const pass = effectivePass(
      ["claude", "--model", "opus", "--model", "sonnet", "-p", "x"],
      "haiku",
      configured,
    );
    expect(pass.argv).toEqual([
      "claude",
      "--model",
      "claude-haiku-5-5",
      "-p",
      "x",
    ]);
  });
});

describe("the drives listing", () => {
  const diag = {
    pr: "7",
    worktree: "/w",
    log: "/l",
    started: "s",
    account: {
      account: null,
      vendor: null,
      provenance: "p",
      reason: "r",
    },
  };

  it("names the model a claim records, and says when the pass command chooses it", () => {
    const opus = parseDiagText(JSON.stringify({ ...diag, model: "opus" }));
    expect(opus?.model).toBe("opus");
    expect(diagLines(opus ?? diag)).toContain("    model:    opus");
    const own = parseDiagText(JSON.stringify({ ...diag, model: null }));
    expect(own?.model).toBeNull();
    expect(diagLines(own ?? diag)).toContain(
      "    model:    chosen by the pass command",
    );
  });

  it("reads a claim from before the model, or with a malformed one, as unknown, keeping the rest", () => {
    const older = parseDiagText(JSON.stringify(diag));
    expect(older).toEqual(diag);
    expect(diagLines(diag)).toContain(
      "    model:    unknown (claim predates the model)",
    );
    for (const model of [4, "", ["opus"]]) {
      const torn = parseDiagText(JSON.stringify({ ...diag, model }));
      expect(torn).toEqual(diag);
    }
  });
});

describe("withoutModel for a registered harness's compact short flag", () => {
  it("removes -Mold and -M=old as it removes -M old", () => {
    const off = registerHarness({ ...fakeHarness, modelFlags: ["-M"] });
    try {
      const prog = fakeHarness.program;
      for (const own of [["-Mold"], ["-M=old"], ["-M", "old"]])
        expect(withoutModel([prog, ...own, "-p", "x"])).toEqual([
          prog,
          "-p",
          "x",
        ]);
    } finally {
      off();
    }
  });

  it("passes the caller's resolver to a registered harness", () => {
    const off = registerHarness({ ...fakeHarness, modelFlags: ["-M"] });
    try {
      const resolve = (value: string, where: string, runtime?: string) => ({
        model: `${runtime}-${value}`,
        source: where,
      });
      expect(
        effectivePass(
          [fakeHarness.program, "-M", "old", "run", "x"],
          "complex",
          configured,
          undefined,
          resolve,
        ),
      ).toEqual({
        argv: [
          fakeHarness.program,
          "--fake-model",
          `${fakeHarness.runtime}-complex`,
          "run",
          "x",
        ],
        model: `${fakeHarness.runtime}-complex`,
        source: "--pass-model",
      });
    } finally {
      off();
    }
  });
});
