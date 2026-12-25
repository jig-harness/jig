/**
 * Guards that keep a worktree: open pull requests, uncommitted work, process
 * holders, reflog rewrites and the idle guard.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { shellQuote } from "../../../../plugin/shared/cli.ts";
import {
  cleanupFixtures,
  gc,
  idle,
  line,
  setup,
} from "./agent-worktree-fixture.ts";

afterAll(cleanupFixtures);

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("worktrees the agent tool made", () => {
  test("one holding an open pull request's branch is kept, naming the branch and how to release it", () => {
    const f = setup();
    f.forge("OPEN");
    idle(f);
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("refused");
    expect(kept.reason).toContain("branch has an open pull request");
    expect(kept.reason).toContain(
      `it holds branch topic; \`git -C ${shellQuote(f.tree)} switch --detach\``,
    );
    expect(existsSync(join(f.tree, "change.txt"))).toBe(true);
  }, 60_000);

  test("one with uncommitted changes or a commit no remote holds is never touched", () => {
    const dirty = setup();
    writeFileSync(join(dirty.tree, "draft.txt"), "unsaved\n");
    idle(dirty);
    const keptDirty = line(gc(dirty, ["--collect"]));
    expect(keptDirty.outcome).toBe("refused");
    expect(keptDirty.reason).toContain("uncommitted or untracked changes");
    expect(readFileSync(join(dirty.tree, "draft.txt"), "utf8")).toBe(
      "unsaved\n",
    );

    const ahead = setup();
    writeFileSync(join(ahead.tree, "more.txt"), "after the merge\n");
    ahead.command(["git", "add", "more.txt"], ahead.tree);
    ahead.command(["git", "commit", "-m", "more"], ahead.tree);
    idle(ahead);
    const keptAhead = line(gc(ahead, ["--collect"]));
    expect(keptAhead.outcome).toBe("refused");
    expect(keptAhead.reason).toContain(
      "commits are outside remote branches and merged pull request heads",
    );
    expect(existsSync(join(ahead.tree, "more.txt"))).toBe(true);
  }, 120_000);

  test("an lsof warning about a mount outside the tree leaves it proven idle; one about the tree's own mount keeps it unverified", () => {
    const f = setup();
    idle(f);
    const warning = (mount: string) =>
      `lsof: WARNING: can't stat() fuse.portal file system ${mount}\n      Output information may be incomplete.\n`;
    f.lsof(
      `${warning("/run/user/1000/doc")}${warning("/run/docker/netns/default")}`,
    );
    expect(line(gc(f, []))).toMatchObject({ outcome: "would-collect" });
    f.lsof(`${warning("/run/user/1000/doc")}${warning(f.root)}`);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining(
        "process holders could not be enumerated: lsof's standard error holds more than warnings about unrelated mounts",
      ),
    });
    // Killed after its warnings, it may not have read a process at all.
    f.lsof(warning("/run/user/1000/doc"), "kill -9 $$");
    expect(line(gc(f, [])).outcome).toBe("unverified");
  }, 60_000);

  test("lsof listing a holder while exiting 1 over unrelated mount warnings reads the tree as held, not unknown", () => {
    const f = setup();
    idle(f);
    // lsof's own output for a worktree a process works in on a host with
    // portal, network-namespace and container mounts: warnings, a listed
    // process, and exit status 1.
    const warnings = [
      ["fuse.portal", "/run/user/1000/doc"],
      ["nsfs", "/run/docker/netns/default"],
      [
        "overlay",
        "/var/lib/docker/rootfs/overlayfs/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ],
    ]
      .map(
        ([type, mount]) =>
          `lsof: WARNING: can't stat() ${type} file system ${mount}\n      Output information may be incomplete.\n`,
      )
      .join("");
    const holder = `printf 'p4242\\nfcwd\\nn%s\\n' '${f.tree}'\nexit 1`;
    f.lsof(warnings, holder);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("a process has a working directory"),
    });
    // The same listing beside a warning about the tree's own mount still
    // names a holder: the tree is kept as held.
    f.lsof(
      `${warnings}lsof: WARNING: can't stat() ext4 file system ${f.root}\n      Output information may be incomplete.\n`,
      holder,
    );
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("a process has a working directory"),
    });
  }, 60_000);

  test("a holder lsof lists only after the remove hook keeps the tree through collection", () => {
    const f = setup();
    idle(f);
    const warning = `lsof: WARNING: can't stat() fuse.portal file system /run/user/1000/doc\n      Output information may be incomplete.\n`;
    // Idle until the remove hook has run, then a process works in the tree.
    f.lsof(
      warning,
      `if [ -e '${join(f.root, "hook-ran")}' ]; then printf 'p4242\\nfcwd\\nn%s\\n' '${f.tree}'; fi\nexit 1`,
    );
    const kept = line(gc(f, ["--collect"]), 1);
    expect(kept).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("a process holds the worktree"),
    });
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "a process whose working directory path is too long to read keeps the worktree unverified in a localized environment",
    () => {
      const f = setup();
      idle(f);
      const bin = join(f.root, "bin");
      // Run the real probe shell and simulate find's translated diagnostic.
      rmSync(join(bin, "sh"));
      f.env.LC_ALL = "fr_FR.UTF-8";
      writeFakeProgram(
        join(bin, "find"),
        `#!/bin/sh
printf '/proc/1\\t/\\n/proc/4242\\t\\n'
if [ "$LC_ALL" = C ]; then
  printf '%s\\n' "find: '/proc/4242/cwd': File name too long" >&2
else
  printf '%s\\n' "find: '/proc/4242/cwd': Nom de fichier trop long" >&2
fi
exit 1
`,
      );
      const kept = line(gc(f, ["--collect"]));
      expect(kept).toMatchObject({
        outcome: "unverified",
        reason: expect.stringContaining(
          "process holders could not be enumerated: process 4242's working directory path is too long to read",
        ),
      });
      expect(existsSync(f.tree)).toBe(true);
    },
    60_000,
  );

  test("a clone-wide reflog rewrite keeps the worktree until the idle guard elapses again", () => {
    const f = setup();
    idle(f);
    f.command([
      "git",
      "reflog",
      "expire",
      "--all",
      "--expire=never",
      "--expire-unreachable=never",
    ]);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("idle guard has not elapsed"),
    });
  }, 60_000);

  test("a recent checkout keeps a worktree with old files", () => {
    const f = setup();
    idle(f);
    f.command(["git", "switch", "--detach"], f.tree);
    f.command(["git", "switch", "topic"], f.tree);
    idle(f, { head: false });
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("idle guard has not elapsed"),
    });
  }, 60_000);

  test("an empty HEAD reflog retains its observed write time as idle evidence", () => {
    const f = setup();
    idle(f);
    f.command(["git", "reflog", "expire", "--expire=all", "HEAD"], f.tree);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("HEAD reflog has no entries"),
    });
  }, 60_000);

  test("one the idle guard has not passed is kept", () => {
    const f = setup();
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("refused");
    expect(kept.reason).toContain("idle guard has not elapsed");
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);
});
