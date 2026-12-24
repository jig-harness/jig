import { expect, test } from "bun:test";
import { orderArgs, TOOLS } from "../../../packages/harness/src/tools.ts";

// Codex 0.180.0 added `codex exec --effort` and warns on the older
// `-c model_reasoning_effort=…`; 0.159.0 to 0.179.0 refuse `--effort` (#4915).
const launch = {
  model: "gpt-6.2-sol",
  workspace: "/work",
  outputDir: "/out",
  pluginRoot: "/plugin",
  timeoutSeconds: 60,
};

const legacy = (argv: readonly string[]) =>
  argv.filter((word) => word.startsWith("model_reasoning_effort="));

test("an isolated Codex launch at 0.180.0 or later takes --effort and no -c override", () => {
  for (const clientVersion of [
    "0.180.0",
    "0.180.0+build.1",
    "0.181.2",
    "1.0.0",
  ]) {
    const argv = TOOLS.codex.order({
      ...launch,
      effort: "high",
      clientVersion,
    });
    const at = argv.indexOf("--effort");
    expect(at).toBeGreaterThan(-1);
    expect(argv[at + 1]).toBe("high");
    expect(legacy(argv)).toEqual([]);
  }
});

test("an isolated Codex launch keeps max as xhigh on both spellings", () => {
  const current = TOOLS.codex.order({
    ...launch,
    effort: "max",
    clientVersion: "0.180.0",
  });
  expect(current[current.indexOf("--effort") + 1]).toBe("xhigh");
  const older = TOOLS.codex.order({
    ...launch,
    effort: "max",
    clientVersion: "0.179.0",
  });
  expect(older).not.toContain("--effort");
  expect(legacy(older)).toEqual(['model_reasoning_effort="xhigh"']);
});

test("an older, pre-release or unknown Codex keeps the -c override it accepts", () => {
  for (const clientVersion of [
    "0.159.0",
    "0.179.0",
    "0.179.9+build.1",
    "0.180.0-alpha.3",
    undefined,
  ]) {
    const argv = TOOLS.codex.order({ ...launch, effort: "low", clientVersion });
    expect(argv).not.toContain("--effort");
    const at = argv.indexOf('model_reasoning_effort="low"');
    expect(at).toBeGreaterThan(0);
    expect(argv[at - 1]).toBe("-c");
    expect(legacy(argv)).toEqual(['model_reasoning_effort="low"']);
  }
});

test("an isolated Codex launch with no effort keeps Codex's default", () => {
  const argv = TOOLS.codex.order({
    ...launch,
    effort: undefined,
    clientVersion: "0.180.0",
  });
  expect(argv).not.toContain("--effort");
  expect(legacy(argv)).toEqual([]);
});

test("the effort words sit after the model and leave provider and isolation settings as they were", () => {
  const before = TOOLS.codex.order({ ...launch, effort: undefined });
  const after = orderArgs(
    "codex",
    { ...launch, effort: "medium", clientVersion: "0.180.0" },
    {},
  );
  expect(after).toEqual([...before.slice(0, -1), "--effort", "medium", "-"]);
});
