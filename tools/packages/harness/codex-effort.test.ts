import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { codexProgramVersion } from "../../../plugin/shared/agent-harness/codex-effort.ts";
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

test("a Codex that prints a version and fails has no version, so the launch keeps the -c override", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-codex-effort-"));
  try {
    const program = writeFakeProgram(
      join(dir, "codex"),
      `#!/bin/sh\necho "codex-cli 0.180.0"\nexit 1\n`,
    );
    const env = { PATH: process.env.PATH };
    const clientVersion = codexProgramVersion(program, env, dir, "linux");
    expect(clientVersion).toBeUndefined();
    const argv = TOOLS.codex.order({ ...launch, effort: "low", clientVersion });
    expect(argv).not.toContain("--effort");
    expect(legacy(argv)).toEqual(['model_reasoning_effort="low"']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a version probe on Windows asks the program nothing and keeps the -c override", () => {
  // Windows has no unreadable stand-in for CODEX_HOME, and a probe without one
  // would let Codex read the account directory under the user's home.
  const dir = mkdtempSync(join(tmpdir(), "jig-codex-effort-"));
  try {
    const ran = join(dir, "ran");
    const program = writeFakeProgram(
      join(dir, "codex"),
      `#!/bin/sh\n: > '${ran}'\necho "codex-cli 0.180.0"\n`,
    );
    const env = { PATH: process.env.PATH };
    expect(codexProgramVersion(program, env, dir, "linux")).toBe("0.180.0");
    rmSync(ran, { force: true });
    expect(codexProgramVersion(program, env, dir, "win32")).toBeUndefined();
    expect(existsSync(ran)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
