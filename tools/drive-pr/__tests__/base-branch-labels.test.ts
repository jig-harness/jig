/**
 * The pull request state labels' setting is read from the branch the pull
 * request merges into: its base when the forge takes changes there through
 * pull requests only, else the default branch; never its head. The reader
 * runs in a subprocess whose `gh` answers as a forge with a default branch
 * `main` and a base `next`, each holding its own `dispatch.labels`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runWithFakeGh } from "../../../lib/test-helpers/run-with-fake-gh.ts";

const READER = join(
  import.meta.dir,
  "../../../packages/harness/src/shared/pr-labels/default-branch.ts",
);

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Forge {
  /** The base pull request 7 targets. */
  base: string;
  /** The rule types the forge applies to `next`; `null` answers 500. */
  rules: string[] | null;
}

/** A stand-in `gh` answering as `forge` says; every call it was asked is appended to `calls.log`. */
const gh = (forge: Forge) => `#!/usr/bin/env bun
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync("calls.log", args.join(" ") + "\\n");
const forge = ${JSON.stringify(forge)};
const configs = {
  main: 'dispatch:\\n  labels:\\n    enabled: true\\n    prefix: "main:"\\n',
  next: 'dispatch:\\n  labels:\\n    enabled: true\\n    prefix: "next:"\\n',
};
const say = (value) => console.log(JSON.stringify(value));
if (args[0] === "repo") {
  say({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } });
} else if (args[1] === "repos/acme/app/pulls/7") {
  say({ number: 7, base: { ref: forge.base }, head: { ref: "topic" } });
} else if (args[1]?.startsWith("repos/acme/app/rules/branches/next")) {
  if (forge.rules === null) { console.error("HTTP 500"); process.exit(1); }
  say(forge.rules.map((type) => ({ type })));
} else if (args[1]?.startsWith("repos/acme/app/contents/.config/jig.yaml?ref=")) {
  const ref = decodeURIComponent(args[1].split("?ref=")[1]);
  say({ encoding: "base64", content: Buffer.from(configs[ref]).toString("base64") });
} else { console.error("unexpected gh " + args.join(" ")); process.exit(1); }
`;

async function read(
  forge: Forge,
  pr: number | null,
): Promise<{ out: Record<string, unknown>; calls: string }> {
  const dir = mkdtempSync(join(tmpdir(), "jig-base-labels-"));
  dirs.push(dir);
  const result = await runWithFakeGh({
    dir,
    unset: ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_REPO"],
    gh: gh(forge),
    code: `process.env.JIG_GH_CACHE = "off";
process.env.JIG_FORGE_BUDGET = "off";
const { baseBranchLabels } = await import(${JSON.stringify(READER)});
const out = await baseBranchLabels(process.cwd(), ${pr === null ? "{}" : `{ pr: ${pr} }`});
console.log(JSON.stringify(out));`,
  });
  expectSpawnExit(result, 0);
  const calls = await Bun.file(join(dir, "calls.log"))
    .text()
    .catch(() => "");
  return {
    out: JSON.parse(result.stdout.trim().split("\n").at(-1) ?? ""),
    calls,
  };
}

const prefixOf = (out: Record<string, unknown>) =>
  (out as { value?: { config?: { prefix?: string } } }).value?.config?.prefix;

describe("baseBranchLabels", () => {
  test("reads the base a pull request merges into when the forge takes changes there by pull request only", async () => {
    const { out } = await read(
      { base: "next", rules: ["deletion", "pull_request"] },
      7,
    );
    expect(out.ok).toBe(true);
    expect(prefixOf(out)).toBe("next:");
  });

  test("reads the default branch for a base that takes direct pushes", async () => {
    const { out } = await read({ base: "next", rules: ["deletion"] }, 7);
    expect(out.ok).toBe(true);
    expect(prefixOf(out)).toBe("main:");
  });

  test("reads the default branch, asking no rules, for a pull request into it", async () => {
    const { out, calls } = await read({ base: "main", rules: [] }, 7);
    expect(prefixOf(out)).toBe("main:");
    expect(calls).not.toContain("rules/branches");
  });

  test("fails closed when the base's rules cannot be read", async () => {
    const { out } = await read({ base: "next", rules: null }, 7);
    expect(out.ok).toBe(false);
  });

  test("reads the default branch when no pull request is named", async () => {
    const { out, calls } = await read(
      { base: "next", rules: ["pull_request"] },
      null,
    );
    expect(prefixOf(out)).toBe("main:");
    expect(calls).not.toContain("pulls/");
  });
});
