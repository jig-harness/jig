// Scope: shared temporary-repository fixture helpers for the selection-audit
// tests (audit.test.ts and audit-helpers.test.ts).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";

export const temporary: string[] = [];
export function tempDir(prefix = "jig-selection-audit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}
/** Remove every temporary directory this file's tests created. */
export function cleanupTemporary(): void {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
}

export function gitRun(cwd: string, args: string[]): string {
  const res = spawnSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, env: withoutLeakyGitEnv(process.env) },
  );
  expectSpawnExit({ ...res, exitCode: res.status }, 0);
  return res.stdout.toString().trim();
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
}

/**
 * Create a self-contained git repository fixture with a change-area catalog
 * (two narrowed areas, one separateSuite area, one docs area) and two
 * workspace packages so the real `planChange` and `selectEvidence` code run
 * end to end.
 */
export function createFixtureRepo(): string {
  const repo = tempDir("jig-selection-repo-");
  gitRun(repo, ["init", "-q", "-b", "main"]);
  writeFiles(repo, {
    "bunfig.toml": "[test]\npreload = []\n",
    ".config/change-areas.yaml": [
      "vocabularies:",
      "  category: [library, tooling, docs]",
      "  deployTier: [none]",
      "profiles:",
      "  docs:",
      '    localChecks: ["bun run gates --fast"]',
      '    verificationChecks: ["bun run gates --fast"]',
      "  area:",
      '    localChecks: ["bun run gates --fast"]',
      '    verificationChecks: ["bun run gates --fast"]',
      "  deep:",
      '    localChecks: ["bun run gates"]',
      '    verificationChecks: ["bun run gates"]',
      "areas:",
      "  alpha:",
      '    title: "alpha"',
      "    category: library",
      '    paths: ["src/alpha/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./src/alpha/"',
      "  beta:",
      '    title: "beta"',
      "    category: library",
      '    paths: ["src/beta/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./src/beta/"',
      "  separate:",
      '    title: "separate suite"',
      "    category: tooling",
      '    paths: ["src/separate/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./src/separate/"',
      "      separateSuite: true",
      "  pkg-a:",
      '    title: "pkg-a"',
      "    category: library",
      '    paths: ["packages/pkg-a/**"]',
      '    workspace: ["packages/pkg-a"]',
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./packages/pkg-a/"',
      "  pkg-b:",
      '    title: "pkg-b"',
      "    category: library",
      '    paths: ["packages/pkg-b/**"]',
      '    workspace: ["packages/pkg-b"]',
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./packages/pkg-b/"',
      "  docs:",
      '    title: "docs"',
      "    category: docs",
      '    paths: ["**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: docs",
      "",
    ].join("\n"),
    "packages/boundaries.json": JSON.stringify(
      {
        schema: 1,
        lines: {
          internal: {
            tagPrefix: null,
            packages: ["@fixture/pkg-a", "@fixture/pkg-b"],
          },
        },
        obligations: [],
        retirements: [],
        taskRetirements: [],
      },
      null,
      2,
    ),
    "packages/pkg-a/package.json": JSON.stringify({
      name: "@fixture/pkg-a",
      version: "0.1.0",
      scripts: { typecheck: "true", test: "true" },
    }),
    "packages/pkg-a/src/a.ts": "export const a = 1;\n",
    "packages/pkg-a/src/a.test.ts":
      'import { expect, test } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n',
    "packages/pkg-b/package.json": JSON.stringify({
      name: "@fixture/pkg-b",
      version: "0.1.0",
      scripts: { typecheck: "true", test: "true" },
    }),
    "packages/pkg-b/src/b.ts": "export const b = 1;\n",
    "packages/pkg-b/src/b.test.ts":
      'import { expect, test } from "bun:test";\ntest("b", () => expect(1).toBe(1));\n',
    "src/alpha/a.ts": "export const alpha = 1;\n",
    "src/alpha/a.test.ts":
      'import { expect, test } from "bun:test";\nimport { alpha } from "./a.ts";\ntest("alpha", () => expect(alpha).toBe(1));\n',
    "src/beta/b.ts": "export const beta = 1;\n",
    "src/beta/b.test.ts":
      'import { expect, test } from "bun:test";\nimport { beta } from "./b.ts";\ntest("beta", () => expect(beta).toBe(1));\n',
    "src/separate/s.ts": "export const sep = 1;\n",
    "src/separate/s.test.ts":
      'import { expect, test } from "bun:test";\nimport { sep } from "./s.ts";\ntest("sep", () => expect(sep).toBe(1));\n',
  });
  gitRun(repo, ["add", "-A"]);
  gitRun(repo, ["commit", "-qm", "chore: initial fixture"]);
  return repo;
}
