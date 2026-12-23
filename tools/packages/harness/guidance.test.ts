import { expect, test } from "bun:test";
import { orderArgs, TOOLS } from "../../../packages/harness/src/tools.ts";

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

const { guidance: _, ...order } = launch;
const handed = { JIG_BRIEF_GUIDANCE: "Prefer the smaller change." };

test("an order passes the guidance the dispatcher handed the harness", () => {
  expect(orderArgs("claude-code", order, handed)).toContain(
    "Prefer the smaller change.",
  );
  expect(
    orderArgs("codex", { ...order, model: "gpt-6.1-terra" }, handed),
  ).toContain('developer_instructions="Prefer the smaller change."');
});

test("an order passes no guidance to a harness that cannot take it, nor blank guidance", () => {
  for (const [id, model] of [
    ["opencode", "openrouter/sonnet"],
    ["antigravity", "gemini-3-pro"],
  ] as const)
    expect(orderArgs(id, { ...order, model }, handed).join(" ")).not.toContain(
      "Prefer the smaller change.",
    );
  for (const env of [
    {},
    { JIG_BRIEF_GUIDANCE: "" },
    { JIG_BRIEF_GUIDANCE: " \n" },
  ])
    expect(orderArgs("claude-code", order, env)).not.toContain(
      "--append-system-prompt",
    );
});
