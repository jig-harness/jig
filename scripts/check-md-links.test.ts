import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEAKY_GIT_ENV,
  spawnSync,
} from "../plugin/shared/guarded-git-spawn.ts";

const script = join(import.meta.dir, "check-md-links.ts");
const scratch = mkdtempSync(join(tmpdir(), "jig-md-links-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An environment without the caller's git variables, for scratch repositories. */
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !(LEAKY_GIT_ENV as readonly string[]).includes(key.toUpperCase()),
  ),
);

function git(dir: string, args: string[]): void {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args],
    { env },
  );
  expect(result.status).toBe(0);
}

function check(dir: string) {
  return spawnSync(process.execPath, [script, dir], { env });
}

test("a released changelog section keeps its links to pages later releases removed", () => {
  const dir = mkdtempSync(join(scratch, "case-"));
  git(dir, ["init", "-q"]);
  const changelog = (unreleased: string) =>
    [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "### Added",
      "",
      `- [current](plugin/current.md) ${unreleased}`,
      "",
      "## [1.0.0] - 2026-01-01",
      "",
      "### Removed",
      "",
      "- [gone](plugin/skills/gone/README.md)",
      "",
      "```md",
      "## [Unreleased]",
      "```",
      "",
      "- [also gone](plugin/skills/old/README.md)",
      "",
    ].join("\n");
  mkdirSync(join(dir, "plugin"));
  writeFileSync(join(dir, "plugin/current.md"), "Current.\n");
  writeFileSync(join(dir, "CHANGELOG.md"), changelog(""));
  git(dir, ["add", "CHANGELOG.md", "plugin/current.md"]);
  expect(check(dir).status).toBe(0);
  // Unreleased and text outside a released heading are still checked.
  writeFileSync(
    join(dir, "CHANGELOG.md"),
    changelog("[also missing](gone.md)"),
  );
  const unreleased = check(dir);
  expect(unreleased.status).toBe(1);
  expect(unreleased.stderr.toString()).toContain("broken link to gone.md");
  writeFileSync(
    join(dir, "CHANGELOG.md"),
    "# Changelog\n\n[missing](gone.md)\n",
  );
  expect(check(dir).status).toBe(1);
});
