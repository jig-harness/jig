/**
 * Kept worktrees lose only content a rule proves rebuildable: a declared
 * regenerable path, a package manager's dependency directory with tracked
 * rebuild inputs, and a cache-tagged directory. The checkout, undeclared
 * ignored files and Jig's `.context/` records stay. The receipt measures
 * the kept worktrees' allocated space with hard links counted once.
 */
import { expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { CACHEDIR_TAG_SIGNATURE } from "../../../../plugin/shared/disposable-mark.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import type { ReceiptLine } from "../../../../packages/harness/src/gc/types.ts";
import { gc, line, setup } from "./orca-fixture.ts";
import { receiptOf } from "./receipt-of.ts";
import { ageHeadReflog } from "./age-head-reflog.ts";

const posixOnly = skipsOnWindows(
  "git-bash",
  "the fixture uses a shell script as Git's SSH transport",
);
const DAY_MS = 86_400_000;
type Fixture = ReturnType<typeof setup>;

/** Every entry of a worktree and its git directory, eight days old. */
function age(tree: string, admin: string): void {
  const then = (Temporal.Now.instant().epochMilliseconds - 8 * DAY_MS) / 1000;
  const walk = (path: string): void => {
    if (lstatSync(path).isDirectory())
      for (const entry of readdirSync(path)) walk(join(path, entry));
    if (!lstatSync(path).isSymbolicLink()) utimesSync(path, then, then);
  };
  walk(tree);
  ageHeadReflog(admin, then);
  walk(admin);
}

/** Declare `build-cache` regenerable in the base branch and the machine's bounds. */
function declareCache(f: Fixture, machine: Record<string, unknown> = {}): void {
  const [installed] = f.machine.repositories;
  if (installed === undefined) throw new Error("Missing fixture installation");
  const declaration = {
    ...installed.bounds,
    regenerable_paths: [".fallow", "build-cache"],
  };
  writeFileSync(join(f.repo, ".config/jig.yaml"), dump({ gc: declaration }));
  f.command(["git", "add", ".config/jig.yaml"]);
  f.command(["git", "commit", "-m", "Declare the build cache"]);
  f.command(["git", "push", "origin", "main"]);
  writeFileSync(
    join(f.root, "home", ".jig", "jig.yaml"),
    dump({
      gc: {
        ...f.machine,
        repositories: [{ ...installed, bounds: declaration }],
        ...machine,
      },
    }),
  );
}

/** Commit the ignore rules and rebuild inputs on a worktree's branch and push it. */
function commitInputs(f: Fixture, tree: string, branch: string): void {
  writeFileSync(
    join(tree, ".gitignore"),
    "node_modules/\nbuild-cache/\ntool-cache/\nnotes.env\n.context/\n",
  );
  writeFileSync(join(tree, "package.json"), '{ "name": "app" }\n');
  writeFileSync(join(tree, "bun.lock"), "{}\n");
  f.command(["git", "-C", tree, "add", "."]);
  f.command(["git", "-C", tree, "commit", "-m", "inputs"]);
  f.command(["git", "-C", tree, "push", "origin", branch]);
}

/** Ignored content: three rebuildable paths, one undeclared file and a tagged `.context/` directory. */
function fill(tree: string): void {
  mkdirSync(join(tree, "build-cache"));
  writeFileSync(join(tree, "build-cache", "out.bin"), "x".repeat(8192));
  mkdirSync(join(tree, "node_modules", "dep"), { recursive: true });
  writeFileSync(
    join(tree, "node_modules", "dep", "index.js"),
    "module.exports = 1;\n",
  );
  mkdirSync(join(tree, "tool-cache"));
  writeFileSync(
    join(tree, "tool-cache", "CACHEDIR.TAG"),
    `${CACHEDIR_TAG_SIGNATURE}\n`,
  );
  writeFileSync(join(tree, "tool-cache", "blob"), "cached");
  writeFileSync(join(tree, "notes.env"), "TOKEN=only-copy\n");
  mkdirSync(join(tree, ".context", "mailbox"), { recursive: true });
  writeFileSync(
    join(tree, ".context", "mailbox", "CACHEDIR.TAG"),
    `${CACHEDIR_TAG_SIGNATURE}\n`,
  );
  writeFileSync(join(tree, ".context", "mailbox", "message.md"), "a reply");
}

const admin = (f: Fixture, name = "topic") =>
  join(f.repo, ".git", "worktrees", name);

test.skipIf(posixOnly)(
  "a kept worktree loses its declared and proven caches and keeps its checkout and protected files",
  () => {
    const f = setup();
    try {
      f.writeState({ worktrees: [] });
      commitInputs(f, f.tree, "topic");
      f.refreshGh();
      declareCache(f);
      fill(f.tree);
      age(f.tree, admin(f));

      const report = line(gc(f, ["--json"]));
      expect(report.outcome).toBe("finding");
      expect(report.reason).toContain("notes.env");
      expect(report.details).toMatchObject({
        prune: {
          targets: [
            { path: "build-cache", rule: "regenerable-path" },
            { path: "node_modules", rule: "dependency" },
            { path: "tool-cache", rule: "cache-tag" },
          ],
        },
      });
      expect((report.details as { prune: object }).prune).not.toHaveProperty(
        "protected",
      );
      // A report deletes nothing.
      for (const path of ["build-cache", "node_modules", "tool-cache"])
        expect(existsSync(join(f.tree, path))).toBe(true);

      const collected = line(gc(f, ["--collect", "--json"]));
      expect(collected.outcome).toBe("finding");
      expect(collected.details).toMatchObject({
        pruned: {
          outcome: "pruned",
          removed: [
            { path: "build-cache", rule: "regenerable-path" },
            { path: "node_modules", rule: "dependency" },
            { path: "tool-cache", rule: "cache-tag" },
          ],
        },
      });
      for (const path of ["build-cache", "node_modules", "tool-cache"])
        expect(existsSync(join(f.tree, path))).toBe(false);
      expect(readFileSync(join(f.tree, "notes.env"), "utf8")).toBe(
        "TOKEN=only-copy\n",
      );
      expect(
        readFileSync(join(f.tree, ".context", "mailbox", "message.md"), "utf8"),
      ).toBe("a reply");
      expect(existsSync(join(f.tree, "package.json"))).toBe(true);
      expect(f.command(["git", "-C", f.tree, "status", "--porcelain"])).toBe(
        "",
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(posixOnly).each([
  ["not idle", "the pruning idle guard has not elapsed"],
  ["pruning off", "pruning is off (gc.prune_idle_days: 0)"],
  [
    "held",
    "a process has a working directory or open file inside the worktree",
  ],
  ["dirty", ""],
])(
  "a kept worktree keeps its caches when it is %s",
  (kind, reason) => {
    const f = setup();
    try {
      f.writeState({ worktrees: [] });
      commitInputs(f, f.tree, "topic");
      f.refreshGh();
      declareCache(f, kind === "pruning off" ? { prune_idle_days: 0 } : {});
      fill(f.tree);
      if (kind === "dirty") writeFileSync(join(f.tree, "work.txt"), "draft");
      if (kind !== "not idle") age(f.tree, admin(f));
      if (kind === "held")
        writeFakeProgram(
          join(f.root, "bin", "lsof"),
          `#!/bin/sh\nprintf 'p4242\\nfcwd\\nn%s\\n' ${JSON.stringify(f.tree)}\n`,
        );
      const result = line(gc(f, ["--collect", "--json"]));
      if (kind === "dirty") {
        expect(result.outcome).toBe("refused");
        expect(result.details).not.toHaveProperty("prune");
        expect(result.details).not.toHaveProperty("pruned");
      } else if (kind === "held") {
        expect(result.details).toMatchObject({
          pruned: { outcome: "kept", reason: expect.stringContaining(reason) },
        });
      } else
        expect(result.details).toMatchObject({ prune: { protected: reason } });
      for (const path of [
        "build-cache",
        "node_modules",
        "tool-cache",
        "notes.env",
      ])
        expect(existsSync(join(f.tree, path))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  120_000,
);

/** A commit on the worktree's branch that no remote holds. */
function commitLocally(f: Fixture): void {
  writeFileSync(join(f.tree, "local.txt"), "only here\n");
  f.command(["git", "-C", f.tree, "add", "local.txt"]);
  f.command(["git", "-C", f.tree, "commit", "-m", "unpushed"]);
}
/** The fake `gh` answering one pull request in `state` at the checkout's head. */
function answerRequest(f: Fixture, state: string): void {
  const head = f.command(["git", "-C", f.tree, "rev-parse", "HEAD"]);
  writeFakeProgram(
    join(f.root, "bin", "gh"),
    `#!/usr/bin/env bun\nconsole.log(JSON.stringify([{ state: "${state}", headRefOid: ${JSON.stringify(head)}, headRepository: { name: "app" }, headRepositoryOwner: { login: "acme" } }]));\n`,
  );
}

test.skipIf(posixOnly).each([
  [
    "has an unpushed commit",
    "commits are outside remote branches and merged pull request heads",
  ],
  ["has an open pull request", "branch has an open pull request"],
  [
    "has a closed pull request and local-only commits",
    "closed pull request has commits on no remote branch",
  ],
])(
  "a worktree kept for its content keeps every cache when it %s",
  (kind, reason) => {
    const f = setup();
    try {
      f.writeState({ worktrees: [] });
      commitInputs(f, f.tree, "topic");
      f.refreshGh();
      declareCache(f);
      if (kind !== "has an open pull request") commitLocally(f);
      if (kind === "has an open pull request") answerRequest(f, "OPEN");
      if (kind.includes("closed")) answerRequest(f, "CLOSED");
      fill(f.tree);
      age(f.tree, admin(f));
      const result = line(gc(f, ["--collect", "--json"]));
      expect(result.outcome).toBe("finding");
      expect(result.details).toMatchObject({
        keptBy: reason,
        prune: { protected: reason },
      });
      expect(result.details).not.toHaveProperty("pruned");
      for (const path of ["build-cache", "node_modules", "tool-cache"])
        expect(existsSync(join(f.tree, path))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  120_000,
);

/** Allocated bytes of one path, as the ledger counts them. */
const blocks = (path: string): number => Number(lstatSync(path).blocks) * 512;

test.skipIf(posixOnly)(
  "the receipt counts a file hard-linked across two kept worktrees once and frees it only when every link is pruned",
  () => {
    const f = setup();
    try {
      f.writeState({ worktrees: [] });
      commitInputs(f, f.tree, "topic");
      const second = join(f.root, "worktrees", "second");
      f.command([
        "git",
        "-C",
        f.repo,
        "worktree",
        "add",
        "-b",
        "second",
        second,
        "topic",
      ]);
      f.command(["git", "-C", second, "push", "origin", "second"]);
      f.refreshGh();
      declareCache(f);
      for (const tree of [f.tree, second]) {
        mkdirSync(join(tree, "build-cache"));
        writeFileSync(join(tree, "build-cache", "own.bin"), "o".repeat(16_384));
        writeFileSync(join(tree, "notes.env"), "TOKEN=only-copy\n");
      }
      const shared = join(f.tree, "build-cache", "shared.bin");
      writeFileSync(shared, "s".repeat(65_536));
      linkSync(shared, join(second, "build-cache", "shared.bin"));
      age(f.tree, admin(f));
      age(second, admin(f, "second"));

      const report = () => {
        const result = gc(f, ["--json"]);
        expectSpawnExit(result, 0);
        return receiptOf(result.stdout);
      };
      const cache = (tree: string) =>
        blocks(join(tree, "build-cache")) +
        blocks(join(tree, "build-cache", "own.bin"));
      const both = report();
      const lines = both.resources as ReceiptLine[];
      expect(lines.map((entry) => entry.outcome)).toEqual([
        "finding",
        "finding",
      ]);
      expect(both.kinds[0]).toMatchObject({
        space: {
          worktrees: 2,
          sharedBytes: blocks(shared),
          reclaimableBytes: cache(f.tree) + cache(second) + blocks(shared),
        },
      });
      const space = (both.kinds[0] as { space: { allocatedBytes: number } })
        .space;
      const perTree = lines.map(
        (entry) =>
          (entry.details as { space: { allocatedBytes: number } }).space
            .allocatedBytes,
      );
      // Each line counts the shared file; the total counts it once.
      expect(space.allocatedBytes).toBe(
        (perTree[0] as number) + (perTree[1] as number) - blocks(shared),
      );

      // A link outside the kept worktrees keeps the blocks allocated after pruning.
      linkSync(shared, join(f.root, "outside.bin"));
      age(f.tree, admin(f));
      age(second, admin(f, "second"));
      expect(report().kinds[0]).toMatchObject({
        space: {
          worktrees: 2,
          sharedBytes: blocks(shared),
          reclaimableBytes: cache(f.tree) + cache(second),
        },
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  120_000,
);
