import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("only the listed retired targets of CHANGELOG.md may be gone", () => {
  const dir = mkdtempSync(join(scratch, "case-"));
  git(dir, ["init", "-q"]);
  const retired = "[steward](plugin/skills/steward/README.md)";
  const write = (name: string, text: string) =>
    writeFileSync(join(dir, name), `${text}\n`);
  write("CHANGELOG.md", retired);
  write("README.md", "No links.");
  git(dir, ["add", "CHANGELOG.md", "README.md"]);
  expect(check(dir).status).toBe(0);
  // A typo in a changelog entry stays a failure.
  write("CHANGELOG.md", "[steward](plugin/skills/stewrad/README.md)");
  const typo = check(dir);
  expect(typo.status).toBe(1);
  expect(typo.stderr.toString()).toContain(
    "broken link to plugin/skills/stewrad/README.md",
  );
  // Another document may not link a retired page.
  write("CHANGELOG.md", retired);
  write("README.md", retired);
  expect(check(dir).status).toBe(1);
});
