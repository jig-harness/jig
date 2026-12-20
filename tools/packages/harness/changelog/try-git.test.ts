import { expect, test } from "bun:test";
import { tryGit } from "../../../../plugin/shared/changelog/notes-dir.ts";
import { repository } from "./scratch.ts";

test("reading a file out of a revision accepts a changelog bigger than spawnSync's default buffer", () => {
  // `spawnSync` stops reading git's output at 1 MiB by default, and a read
  // that stops is how a base's changelog reads as missing; the test stays
  // an order above that limit, so a regression fails every time rather
  // than when the race happens to land against it.
  const big = `${"c".repeat(1024)}\n`.repeat(17 * 1024);
  const root = repository({ "CHANGELOG.md": big });
  const read = tryGit(root, ["show", "HEAD:CHANGELOG.md"]);
  expect(read).not.toBeNull();
  expect(read?.length).toBe(big.length);
});
