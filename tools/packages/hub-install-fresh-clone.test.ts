// Scope: the `owner-chores` command in a clone where nothing is generated. It
// checks grants with generated validators, so it says what to run.
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const ROOT = join(import.meta.dir, "../..");
const LEFT_OUT = new Set(["generated", "node_modules", "__tests__", "dist"]);

/** A clone with its dependencies and without its generated files. */
function freshClone(): string {
  const clone = mkdtempSync(join(tmpdir(), "jig-fresh-clone-"));
  for (const part of [
    "lib",
    "package.json",
    "packages/dispatcher",
    "packages/hub",
    "packages/protocol",
    "plugin/shared",
    "tools/hub-install",
  ])
    cpSync(join(ROOT, part), join(clone, part), {
      recursive: true,
      filter: (path) => !LEFT_OUT.has(basename(path)),
    });
  mkdirSync(join(clone, "node_modules/@jig"), { recursive: true });
  symlinkSync(
    join(clone, "packages/protocol"),
    join(clone, "node_modules/@jig/protocol"),
  );
  return clone;
}

/** What the command says from this clone, without a command of its own. */
function ownerChores(cwd: string): string {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      "tools/hub-install/owner-chores.ts",
      "status",
    ],
    { cwd },
  );
  expectSpawnExit(child, 2);
  return `${child.stdout}${child.stderr}`;
}

test("owner-chores says what to run in a clone where nothing is generated", () => {
  const clone = freshClone();
  try {
    expect(ownerChores(clone)).toBe(
      "This clone has no generated files yet. Run `bun run generate` in it as its owner, without sudo, and then this command again.\n",
    );
    // With them, the command itself answers: here it misses an option.
    expect(ownerChores(ROOT)).toStartWith("usage: ");
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
});
