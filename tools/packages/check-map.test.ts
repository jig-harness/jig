// The package check command in a scratch copy and the base's boundary map: a
// mapping the change drops, a base from before the map, and a map that cannot
// be read.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { git } from "../plugin/artifact.ts";
import { check, checkIn } from "./test-helpers/check-command.ts";
import {
  checkoutCopies,
  commitAll,
  type ScratchCopy,
} from "./scratch-workspace.ts";

const SLOW = 240_000;
const HANDLER = "packages/dispatcher/src/handlers/route-work-order.ts";

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("the package check command", () => {
  const copies = checkoutCopies();
  let copy: ScratchCopy;
  beforeAll(() => {
    copy = copies.copyOf("check-map");
  });
  afterAll(copies.remove);

  test(
    "a handler moved with its mapping dropped exits 1",
    () => {
      const { ws, branch } = copy;
      branch("moved");
      renameSync(
        join(ws, HANDLER),
        join(ws, "packages/dispatcher/src/handlers/route.ts"),
      );
      const map = join(ws, "packages", "boundaries.json");
      const doc = JSON.parse(readFileSync(map, "utf8")) as Record<
        string,
        unknown
      >;
      doc.obligations = [];
      writeFileSync(map, `${JSON.stringify(doc, null, 2)}\n`);
      commitAll(ws, "move the handler, drop the mapping");
      const run = check(ws, "--base", "main");
      expectSpawnExit(run, 1, "check");
      expect(run.text).toContain("[obligation-removed]");
    },
    SLOW,
  );

  test(
    "a base from before the boundary map passes under CI",
    () => {
      const { ws } = copy;
      git(ws, ["checkout", "-q", "main"]);
      git(ws, ["checkout", "-q", "-B", "old"]);
      git(ws, ["rm", "-q", "packages/boundaries.json"]);
      commitAll(ws, "before the boundary map");
      git(ws, ["checkout", "-q", "-B", "new"]);
      git(ws, ["checkout", "-q", "main", "--", "packages/boundaries.json"]);
      commitAll(ws, "the boundary map arrives");
      const run = checkIn(ws, "1", "--base", "old");
      expectSpawnExit(run, 0, "CI");
      expect(run.text).toContain("predates packages/boundaries.json");
      expect(run.text).not.toContain("not compared");
    },
    SLOW,
  );

  test(
    "a base whose map cannot be read is not compared: exit 2 under CI, never taken for absent",
    () => {
      const { ws } = copy;
      git(ws, ["checkout", "-q", "main"]);
      git(ws, ["checkout", "-q", "-B", "unreadable"]);
      const map = join(ws, "packages", "boundaries.json");
      writeFileSync(map, `${readFileSync(map, "utf8")}\n\n`);
      commitAll(ws, "a boundary map with its own blob");
      const blob = git(ws, [
        "rev-parse",
        "HEAD:packages/boundaries.json",
      ]).trim();
      git(ws, ["checkout", "-q", "-B", "reader"]);
      commitAll(ws, "reader");
      rmSync(join(ws, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
      const ci = checkIn(ws, "true", "--base", "unreadable");
      expectSpawnExit(ci, 2, "CI");
      expect(ci.text).toContain("not compared with a base");
      expect(ci.text).not.toContain("predates");
    },
    SLOW,
  );
});
