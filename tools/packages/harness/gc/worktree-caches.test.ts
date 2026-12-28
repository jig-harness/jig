/** The pieces of kept-worktree pruning: target selection, pinned removal and the space ledger. */
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  pruneTargets,
  removePinned,
  SpaceLedger,
} from "../../../../packages/harness/src/gc/kinds/worktree-caches.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});
function scratch(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gc-caches-")));
  roots.push(root);
  return root;
}

test("prune targets keep .context/, verified files and nested duplicates out", () => {
  expect(
    pruneTargets(
      {
        rebuildable: ["node_modules/", "packages/a/node_modules/"],
        setAside: [
          { path: "dist/", rule: "regenerable-path" },
          { path: "dist/inner/", rule: "cache-tag" },
          { path: ".context/mailbox/", rule: "cache-tag" },
          { path: ".context/scratch/", rule: "jig-scratch" },
          { path: "build/", rule: "regenerable-path" },
          { path: "out.bin", rule: "verified-file" },
          { path: ".pr-drive-1.md", rule: "drive-handoff" },
        ],
      },
      ["build/generated.bin"],
    ),
  ).toEqual([
    { path: "dist", rule: "regenerable-path" },
    { path: "node_modules", rule: "dependency" },
    { path: "packages/a/node_modules", rule: "dependency" },
  ]);
});

test.skipIf(skipsOnWindows("file-system", "the test uses POSIX links"))(
  "pinned removal refuses a target below a link and leaves the link's target intact",
  () => {
    const root = scratch();
    const tree = join(root, "tree");
    const outside = join(root, "outside");
    mkdirSync(join(outside, "cache"), { recursive: true });
    writeFileSync(join(outside, "cache", "keep.txt"), "outside");
    mkdirSync(tree);
    symlinkSync(outside, join(tree, "pkg"));
    expect(removePinned(tree, tree, "pkg/cache")).toEqual({
      skipped: "a link or a file stands above it",
    });
    expect(readFileSync(join(outside, "cache", "keep.txt"), "utf8")).toBe(
      "outside",
    );

    mkdirSync(join(tree, "real", "cache"), { recursive: true });
    writeFileSync(join(tree, "real", "cache", "x"), "x");
    expect(removePinned(tree, tree, "real/cache")).toEqual({ removed: true });
    expect(readdirSync(join(tree, "real"))).toEqual([]);
    expect(removePinned(tree, tree, "real/cache")).toEqual({
      skipped: "gone before removal",
    });
    // A target that is itself a link loses the link, never what it names.
    symlinkSync(outside, join(tree, "linked"));
    expect(removePinned(tree, tree, "linked")).toEqual({ removed: true });
    expect(existsSync(join(outside, "cache", "keep.txt"))).toBe(true);
  },
);

test.skipIf(
  skipsOnWindows("file-system", "the test uses POSIX permissions") ||
    process.getuid?.() === 0,
)("the ledger marks a worktree it cannot fully read as partial", () => {
  const root = scratch();
  mkdirSync(join(root, "locked"));
  writeFileSync(join(root, "locked", "file"), "x".repeat(4096));
  chmodSync(join(root, "locked"), 0o000);
  try {
    const ledger = new SpaceLedger();
    expect(ledger.measure(root, [])).toMatchObject({ partial: true });
    expect(ledger.summary()).toMatchObject({ worktrees: 1, incomplete: 1 });
  } finally {
    chmodSync(join(root, "locked"), 0o755);
  }
});
