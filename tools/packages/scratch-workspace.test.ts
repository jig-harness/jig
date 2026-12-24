// A scratch copy's git repository borrows the checkout's objects: committing
// the copy writes no loose object for a file the checkout already holds, so a
// suite's removal of its copies stays small on a slow disk.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { commitAll, copyWorkspace } from "./scratch-workspace.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-copy-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const COMMITTED = [
  "package.json",
  "packages/a/package.json",
  "packages/a/src/index.ts",
  "tools/packages/check.ts",
];
const UNCOMMITTED = "packages/a/src/new.ts";

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** Whether `repo` stores `oid` as a loose object of its own. */
function storesLoose(repo: string, oid: string): boolean {
  return existsSync(
    join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2)),
  );
}

// A checkout path holding a newline must reach the alternates file quoted;
// Windows names cannot hold one.
const NEWLINE = process.platform === "win32" ? "-" : "\n";

test.each([
  { format: "sha1", dir: "sha1-checkout" },
  { format: "sha256", dir: `sha256${NEWLINE}checkout` },
])(
  "a scratch copy of a $format checkout stores only the objects the checkout lacks",
  ({ format, dir }) => {
    // A folder per run, so a retried or repeated case starts afresh.
    const checkout = mkdtempSync(join(scratch, `${dir}-`));
    git(checkout, ["init", "-q", "-b", "main", `--object-format=${format}`]);
    for (const path of COMMITTED) write(checkout, path, `// ${path}\n`);
    commitAll(checkout, "checkout");
    write(checkout, UNCOMMITTED, "// not committed yet\n");

    const ws = mkdtempSync(join(scratch, `${format}-ws-`));
    const head = copyWorkspace(checkout, ws, { links: false });

    expect(git(ws, ["rev-parse", "--show-object-format"]).trim()).toBe(format);
    for (const path of COMMITTED) {
      const oid = git(ws, ["rev-parse", `${head}:${path}`]).trim();
      expect(git(checkout, ["cat-file", "-t", oid]).trim()).toBe("blob");
      expect(storesLoose(ws, oid)).toBe(false);
    }
    const added = git(ws, ["rev-parse", `${head}:${UNCOMMITTED}`]).trim();
    expect(storesLoose(ws, added)).toBe(true);
    // Every object of the commit is readable from the copy.
    expect(
      git(ws, ["rev-list", "--objects", "--missing=print", head]),
    ).not.toMatch(/^\?/m);
  },
);
