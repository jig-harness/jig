import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE } from "./models.ts";

const repoRoot = join(import.meta.dir, "../../..");
const flat = (text: string) => text.replace(/\s+/g, " ");

const ALL = Object.values(EVIDENCE).flat();

// Work in your own session is read at the release a reader installs. That does
// not change, so a checkout without its tag may skip it.
const git = (...args: string[]) =>
  Bun.spawnSync(["git", "-C", repoRoot, ...args]);

test.each(ALL)("$says: $file still says so", ({ file, holds, at }) => {
  if (at && git("rev-parse", "--verify", "--quiet", at).exitCode) return;
  const source = at
    ? git("show", `${at}:${file}`).stdout.toString()
    : readFileSync(join(repoRoot, file), "utf8");
  expect(flat(source)).toContain(holds);
});
