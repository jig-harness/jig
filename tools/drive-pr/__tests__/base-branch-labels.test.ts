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
  /** The base pull request 7 targets, at each read; the last one stays. */
  base: string | string[];
  /** The rule types the forge applies to `next`; `null` answers 500. */
  rules: string[] | null;
  /** The bypass list of each branch's ruleset; one it leaves out is not shown. */
  bypass?: { main?: object[]; next?: object[] };
  /** Branches with no configuration file. */
  bare?: string[];
}

/** A stand-in `gh` answering as `forge` says; every call it was asked is appended to `calls.log`. */
const gh = (forge: Forge) => `#!/usr/bin/env bun
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync("calls.log", args.join(" ") + "\\n");
const forge = ${JSON.stringify(forge)};
const configs = {
  main: 'dispatch:\\n  labels:\\n    enabled: true\\n    prefix: "main:"\\n',
  next: 'dispatch:\\n  labels:\\n    enabled: true\\n    prefix: "next:"\\n',
};
const say = (value) => console.log(JSON.stringify(value));
const missing = () => { console.error("gh: Not Found (HTTP 404)"); process.exit(1); };
const asked = (text) => readFileSync("calls.log", "utf8").split("\\n").filter((l) => l === "api " + text).length;
const commits = { main: "a".repeat(40), next: "b".repeat(40) };
const rulesets = { 1: "main", 2: "next" };
const path = (args[1] ?? "").replace("repos/acme/app/", "");
const last = path.split("/").at(-1);
if (args[0] === "repo") {
  say({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } });
} else if (path === "pulls/7") {
  const bases = [forge.base].flat();
  const ref = bases[Math.min(asked(args[1]), bases.length) - 1];
  say({ number: 7, base: { ref }, head: { ref: "topic" } });
} else if (path.startsWith("rules/branches/")) {
  if (forge.rules === null) { console.error("HTTP 500"); process.exit(1); }
  const branch = last.split("?")[0];
  const types = branch === "main" ? ["pull_request"] : branch === "next" ? forge.rules : [];
  say(types.map((type) => ({ type, ruleset_id: branch === "main" ? 1 : 2 })));
} else if (path.startsWith("rulesets/")) {
  say({ id: Number(last), enforcement: "active", bypass_actors: forge.bypass?.[rulesets[last]] });
} else if (path.startsWith("git/ref/heads/")) {
  if (commits[last] === undefined) missing();
  say({ ref: "refs/heads/" + last, object: { sha: commits[last] } });
} else if (path.startsWith("contents/.config/jig.yaml?ref=")) {
  const at = path.split("?ref=")[1];
  const branch = Object.keys(commits).find((name) => commits[name] === at);
  if (branch === undefined || forge.bare?.includes(branch)) missing();
  say({ encoding: "base64", content: Buffer.from(configs[branch]).toString("base64") });
} else { console.error("unexpected gh " + args.join(" ")); process.exit(1); }
`;

async function read(
  forge: Forge,
  pr: number | null,
): Promise<{ out: Record<string, unknown>; calls: string; stderr: string }> {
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
    stderr: result.stderr,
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

  test("refuses a pull request retargeted while its policy was read", async () => {
    const { out } = await read(
      { base: ["next", "main"], rules: ["pull_request"] },
      7,
    );
    expect(out).toMatchObject({
      ok: false,
      failure: {
        reason: expect.stringContaining("retargeted from next to main"),
      },
    });
  });

  test("tells a base with no configuration file from one that does not exist", async () => {
    const bare = await read(
      { base: "next", rules: ["pull_request"], bare: ["next"] },
      7,
    );
    expect(bare.out.ok).toBe(true);
    expect(prefixOf(bare.out)).not.toBe("main:");
    // The rules of a branch that does not exist read as an empty list.
    const gone = await read({ base: "gone", rules: [] }, 7);
    expect(gone.out).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("gone") },
    });
  });

  describe("a bypass list on the base's ruleset", () => {
    const admins = {
      actor_type: "RepositoryRole",
      actor_id: 5,
      bypass_mode: "always",
    };
    const app = {
      actor_type: "Integration",
      actor_id: 77,
      bypass_mode: "always",
    };
    const protectedBase = { base: "next", rules: ["pull_request"] };

    test("never disqualifies the base, and passes unsaid where the default branch has the same", async () => {
      const { out, stderr } = await read(
        { ...protectedBase, bypass: { main: [admins, app], next: [admins] } },
        7,
      );
      expect(prefixOf(out)).toBe("next:");
      expect(stderr).not.toContain("bypass");
    });

    test("is a warning where it names an actor the default branch's rules do not", async () => {
      const { out, stderr } = await read(
        { ...protectedBase, bypass: { main: [admins], next: [admins, app] } },
        7,
      );
      expect(prefixOf(out)).toBe("next:");
      expect(stderr).toContain("warning: acme/app@next");
      expect(stderr).toContain("Integration 77");
      expect(stderr).not.toContain("RepositoryRole 5");
    });

    test("neither fails nor is guessed at where the forge does not show it", async () => {
      for (const bypass of [{ main: [admins] }, { next: [app] }, {}]) {
        const { out, stderr } = await read({ ...protectedBase, bypass }, 7);
        expect(prefixOf(out)).toBe("next:");
        expect(stderr).not.toContain("bypass");
      }
    });
  });
});
