import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../../../../plugin/shared/guarded-git-spawn.ts";

const repoRoot = resolve(import.meta.dir, "../../../..");
const proseRel =
  "modules/M2-generated-artifact-freshness/reference/prose-facts";
const tempRoot = fs.mkdtempSync(join(tmpdir(), "jig-prose-facts-copy-"));
afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

/** Extract the repository-relative file list from the README's `## Vendoring` section. */
function readVendoredList(readme: string): string[] {
  const match = readme.match(
    /(?:^|\r?\n)## Vendoring\r?\n([\s\S]*?)(?=\r?\n## |$)/,
  );
  if (!match?.[1]) throw new Error("README.md is missing `## Vendoring`");
  return [...match[1].matchAll(/^- `([^`]+)`/gm)].map((m) => m[1] ?? "");
}

test("a copy made strictly from the README's Vendoring list runs all four scripts", () => {
  const readme = fs.readFileSync(join(import.meta.dir, "README.md"), "utf8");
  const listed = readVendoredList(readme);
  expect(listed.length).toBeGreaterThan(0);
  expect(new Set(listed).size).toBe(listed.length);

  const copyRoot = join(tempRoot, "copy");
  fs.mkdirSync(copyRoot);
  for (const rel of listed) {
    expect(isAbsolute(rel), rel).toBe(false);
    const src = resolve(repoRoot, rel);
    const back = relative(repoRoot, src);
    expect(back.startsWith("..") || isAbsolute(back), rel).toBe(false);
    expect(fs.lstatSync(src).isFile(), `${rel} must name a file`).toBe(true);
    const dst = join(copyRoot, rel);
    fs.mkdirSync(dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  expect(fs.existsSync(join(copyRoot, "node_modules"))).toBe(false);
  expect(fs.existsSync(join(copyRoot, "package.json"))).toBe(false);

  const workDir = join(tempRoot, "fixture");
  fs.cpSync(join(import.meta.dir, "fixture"), workDir, { recursive: true });
  const env = withoutLeakyGitEnv(process.env);

  const run = (script: string, args: string[]) => {
    const scriptPath = join(copyRoot, proseRel, script);
    expect(
      fs.existsSync(scriptPath),
      `${script} missing from README list`,
    ).toBe(true);
    const result = Bun.spawnSync([process.execPath, scriptPath, ...args], {
      cwd: workDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0, script);
  };

  run("check-registered-facts.ts", ["facts.yaml", "instructions.md"]);
  run("lint-derivable-counts.ts", [
    "--registry",
    "facts.yaml",
    "registered.md",
  ]);
  run("check-stated-counts.ts", ["instructions.md", "guides", "guides"]);
  run("check-referenced-paths.ts", ["instructions.md"]);
}, 30_000);
