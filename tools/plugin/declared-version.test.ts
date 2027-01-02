// A version names one plugin. The clone holds a released plugin and its tag,
// as `main` did when it carried the released number, and each case changes one
// thing after it.
import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { git, MARKETPLACE_FILES, writeWorkingArtifact } from "./artifact.ts";
import { declaredVersionProblem } from "./declared-version.ts";

const ROOT = resolve(import.meta.dir, "../..");
const MANIFEST = "plugin/.claude-plugin/plugin.json";
const scratch = mkdtempSync(join(tmpdir(), "jig-declared-version-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let repo: string;
const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const commit = (message: string): void => {
  git(repo, ["add", "-A"]);
  git(repo, [
    ...["-c", "user.name=Test", "-c", "user.email=test@example.com"],
    ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
    ...["commit", "-q", "-m", message],
  ]);
};
const problem = (version = "0.442.6"): string | null =>
  declaredVersionProblem(
    repo,
    version,
    writeWorkingArtifact(repo, mkdtempSync(join(scratch, "artifact-"))),
  );

beforeEach(() => {
  repo = mkdtempSync(join(scratch, "repo-"));
  git(repo, ["init", "-q"]);
  for (const file of MARKETPLACE_FILES) write(file, "{}\n");
  write(MANIFEST, '{ "version": "0.442.6" }\n');
  write("plugin/skills/drive-pr/scripts/main.ts", "export {};\n");
  write("plugin/shared/__tests__/one.test.ts", "// a test\n");
  write("plugin/AGENTS.md", "For agents.\n");
  commit("release");
  git(repo, ["tag", "v0.442.6"]);
});

test("the tagged plugin itself may say its version, whatever changes beside it", () => {
  expect(problem()).toBeNull();
  write("plugin/shared/__tests__/one.test.ts", "// another test\n");
  write("plugin/AGENTS.md", "Other words.\n");
  write("packages/harness/src/main.ts", "export {};\n");
  commit("what a channel leaves out");
  expect(problem()).toBeNull();
});

test.each<[string, () => void, string]>([
  [
    "a changed file",
    () =>
      write("plugin/skills/drive-pr/scripts/main.ts", "export const a = 1;\n"),
    "plugin/skills/drive-pr/scripts/main.ts",
  ],
  [
    "a new file",
    () => write("plugin/runtime/standalone-harness.ts", "export {};\n"),
    "plugin/runtime/standalone-harness.ts",
  ],
  [
    "a removed file",
    () => rmSync(join(repo, "plugin/skills/drive-pr/scripts/main.ts")),
    "plugin/skills/drive-pr/scripts/main.ts",
  ],
  [
    "a changed marketplace file",
    () => write(MARKETPLACE_FILES[0], '{ "name": "jig" }\n'),
    MARKETPLACE_FILES[0],
  ],
])(
  "%s makes it another plugin than the version names",
  (_name, change, file) => {
    change();
    const said =
      "says version 0.442.6 and is not the plugin tagged v0.442.6: 1 file(s) differ";
    expect(problem()).toContain(said);
    expect(problem()).toContain(file);
    commit("a change under the released number");
    expect(problem()).toContain(said);
  },
);

test("a version without a tag cannot be compared, so it is refused", () => {
  expect(problem("0.500.0")).toContain("no tag v0.500.0");
});

test("the development version names no release", () => {
  write("plugin/skills/drive-pr/scripts/main.ts", "changed\n");
  expect(problem("0.0.0-dev")).toBeNull();
});

test("this repository's plugin says the development version in both manifests", () => {
  for (const manifest of [MANIFEST, "plugin/.codex-plugin/plugin.json"])
    expect(
      JSON.parse(readFileSync(join(ROOT, manifest), "utf8")),
    ).toMatchObject({ version: "0.0.0-dev" });
});
