import { expect, test } from "bun:test";
import { TOOLS } from "../../../packages/harness/src/tools.ts";

const launch = {
  model: "claude-sonnet-5-5",
  effort: undefined,
  workspace: "/work",
  outputDir: "/out",
  pluginRoot: "/plugin",
  guidance: "Prefer the smaller change.",
  timeoutSeconds: 60,
};

test("Claude Code and Codex get the brief guidance as system instructions", () => {
  const claude = TOOLS["claude-code"].order({
    ...launch,
    model: "claude-sonnet-5-5",
  });
  expect(claude).toContain("--append-system-prompt");
  expect(claude).toContain("Prefer the smaller change.");
  const codex = TOOLS.codex.order({ ...launch, model: "gpt-6.1-terra" });
  expect(codex).toContain(
    'developer_instructions="Prefer the smaller change."',
  );
});

test("a harness that cannot take guidance gets none", () => {
  expect(TOOLS.opencode.guidance).toBe(false);
  expect(TOOLS.antigravity.guidance).toBe(false);
  const opencode = TOOLS.opencode.order({
    ...launch,
    model: "openrouter/sonnet",
    guidance: undefined,
  });
  expect(opencode.join(" ")).not.toContain("Prefer the smaller change.");
  const antigravity = TOOLS.antigravity.order({
    ...launch,
    model: "gemini-3-pro",
    guidance: undefined,
  });
  expect(antigravity.join(" ")).not.toContain("Prefer the smaller change.");
});

test("a launch without guidance has no empty instruction flag", () => {
  const claude = TOOLS["claude-code"].order({
    ...launch,
    guidance: undefined,
  });
  expect(claude).not.toContain("--append-system-prompt");
  const codex = TOOLS.codex.order({
    ...launch,
    model: "gpt-6.1-terra",
    guidance: undefined,
  });
  expect(codex.join(" ")).not.toContain("developer_instructions");
});
