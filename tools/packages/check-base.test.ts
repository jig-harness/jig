// The package check command in a scratch copy and the base it compares with: one
// that is missing, and the one a pull request names.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { git } from "../plugin/artifact.ts";
import { check, checkIn, checkWith } from "./test-helpers/check-command.ts";
import {
  checkoutCopies,
  commitAll,
  type ScratchCopy,
} from "./scratch-workspace.ts";

const SLOW = 240_000;

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("the package check command", () => {
  const copies = checkoutCopies();
  let copy: ScratchCopy;
  beforeAll(() => {
    copy = copies.copyOf("check-base");
  });
  afterAll(copies.remove);

  test(
    "no merge base: a note locally, exit 2 under CI",
    () => {
      const { ws, branch } = copy;
      branch("no-base");
      const local = check(ws, "--base", "no-such-ref");
      expectSpawnExit(local, 0, "local");
      expect(local.text).toContain("not compared with a base");
      const ci = checkIn(ws, "true", "--base", "no-such-ref");
      expectSpawnExit(ci, 2, "CI");
      expect(ci.text).toContain("not compared with a base");
    },
    SLOW,
  );

  test(
    "the base is the pull request's, unless --base names another",
    () => {
      const { ws, branch } = copy;
      branch("pr-base");
      const display = join(ws, "packages", "app", "src", "display.ts");
      writeFileSync(
        display,
        readFileSync(display, "utf8").replace("Dashboard", "Overview"),
      );
      commitAll(ws, "edit the app");
      // The pull request's base already holds the app edit, so against it no
      // package is affected; against `main` the app is. A local branch spelled
      // `origin/hub-1.0` sits on `main` and must not stand in for the
      // remote-tracking ref.
      git(ws, ["update-ref", "refs/remotes/origin/hub-1.0", "HEAD"]);
      git(ws, ["update-ref", "refs/heads/origin/hub-1.0", "main"]);
      const named = checkWith(ws, "", { DRIVE_PR_BASE_BRANCH: "hub-1.0" });
      expectSpawnExit(named, 0, "the named base");
      expect(named.text).not.toContain("not compared with a base");
      expect(named.text).toContain("packages: no package is affected");
      const againstMain = check(ws, "--base", "main");
      expectSpawnExit(againstMain, 0, "the default branch");
      expect(againstMain.text).toMatch(/^packages: selected @jig\/app$/m);
      const missing = checkWith(ws, "", { DRIVE_PR_BASE_BRANCH: "no-such" });
      expectSpawnExit(missing, 0, "a base that is not there");
      expect(missing.text).toContain("not compared with a base");
      expect(missing.text).toContain("origin/no-such");
      const explicit = checkWith(
        ws,
        "",
        { DRIVE_PR_BASE_BRANCH: "no-such" },
        "--base",
        "main",
      );
      expectSpawnExit(explicit, 0, "an explicit base");
      expect(explicit.text).not.toContain("not compared with a base");
    },
    SLOW,
  );
});
