/**
 * A harness that does not fill `${CLAUDE_SKILL_DIR}` leaves the agent to put
 * the installed skill's absolute directory in its place. The commands must
 * then resolve and run from the plugin copy, with the variable unset.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  skillDirPathsIn,
  withoutFrontmatter,
} from "../../scripts/check-skill-runtime-forms.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  LEAKY_GIT_ENV,
  spawnSync,
} from "../../plugin/shared/guarded-git-spawn.ts";
import { writeWorkingArtifact } from "./artifact.ts";

const root = resolve(import.meta.dirname, "../..");
const variable = `$${"{CLAUDE_SKILL_DIR}"}`;
const env: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !LEAKY_GIT_ENV.some((name) => name === key.toUpperCase()),
  ),
);
for (const name of ["JIG_OVERLAY", "JIG_CONSUMER_ROOT", "CLAUDE_SKILL_DIR"])
  delete env[name];

let scratch: string;
let cache: string;
beforeAll(() => {
  scratch = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "jig-skill-dir-")),
  );
  const home = fs.mkdtempSync(join(scratch, "no-harness-"));
  Object.assign(env, { HOME: home, USERPROFILE: home });
  writeWorkingArtifact(root, join(scratch, "artifact"));
  fs.renameSync(join(scratch, "artifact", "plugin"), join(scratch, "cache"));
  cache = join(scratch, "cache", "skills");
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("every path a skill writes under its directory exists in the plugin copy", () => {
  const missing: string[] = [];
  for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(cache, entry.name);
    const text = withoutFrontmatter(
      fs.readFileSync(join(dir, "SKILL.md"), "utf8"),
    );
    for (const path of skillDirPathsIn(text))
      if (!fs.existsSync(join(dir, `.${path}`)))
        missing.push(`${entry.name}: ${variable}${path}`);
  }
  expect(missing).toEqual([]);
});

test("a skill's harness command starts the plugin copy's launcher once its directory is filled in by hand", () => {
  const dir = join(cache, "code-stats");
  const line = fs
    .readFileSync(join(dir, "SKILL.md"), "utf8")
    .split("\n")
    .find((l) => l.includes(" -- skill code-stats code-stats --json"));
  expect(line).toBeDefined();
  const [, config, launcher, rest] =
    (line ?? "")
      .replaceAll(variable, dir)
      .replace(/\s+#.*$/, "")
      .match(/^bun --no-env-file --config="([^"]+)" "([^"]+)"(.*)$/) ?? [];
  expect(config).toBeDefined();
  expect(launcher).toBeDefined();
  const home = join(scratch, "no-harness");
  fs.mkdirSync(home);
  const run = spawnSync(
    process.execPath,
    [
      "--no-env-file",
      `--config=${config}`,
      launcher ?? "",
      ...(rest ?? "").trim().split(/\s+/),
    ],
    {
      cwd: home,
      env: { ...env, HOME: home, JIG_HOME: join(home, ".jig") },
      encoding: "utf8",
    },
  );
  // No harness is installed for this home, so the launcher runs nothing.
  expectSpawnExit({ ...run, exitCode: run.status }, 4);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain("harness");
});
