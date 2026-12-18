import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";
import { checkGeneratedFiles } from "./check-generated-files.ts";
import type { CheckInputs, Tree } from "./scope-inputs.ts";
import { auditTrace, parseTrace, stateFreeGit } from "./trace-reads.ts";

const ROOT = "/repo";

/** A tree holding `files`, with their directories. */
function tree(files: string[]): Tree {
  const kinds = new Map<string, "file" | "dir">();
  for (const file of files) {
    kinds.set(file, "file");
    for (let dir = dirname(file); dir !== "."; dir = dirname(dir))
      kinds.set(dir, "dir");
  }
  return { kind: (p) => kinds.get(p), read: () => "", files: () => files };
}

function inputs(globs: string[], listed: string[] = [""]): CheckInputs {
  return { check: "c", globs, paths: new Set(), listed: new Set(listed) };
}

const none = (_paths: string[]) => new Set<string>();

describe("parsing a trace", () => {
  test("paths resolve against the descriptor or the process's directory", () => {
    const parsed = parseTrace(
      [
        `10 openat(AT_FDCWD</repo>, "a/b.ts", O_RDONLY) = 3</repo/a/b.ts>`,
        `10 newfstatat(4</repo/a>, "c.json", 0x7ffd, 0) = -1 ENOENT (No such file or directory)`,
        `10 getdents64(5</repo/dir>, 0x1 /* 3 entries */, 32768) = 72`,
        `10 chdir("sub") = 0`,
        `10 stat("x.txt", 0x1) = 0`,
      ].join("\n"),
      ROOT,
    );
    expect(parsed.accesses.map(({ path, how }) => [path, how])).toEqual([
      ["/repo/a/b.ts", "use"],
      ["/repo/a/c.json", "use"],
      ["/repo/dir", "list"],
      ["/repo/sub", "use"],
      ["/repo/sub/x.txt", "use"],
    ]);
  });

  test("a child inherits its parent's directory and arguments, and takes its own on exec", () => {
    const parsed = parseTrace(
      [
        `10 chdir("/repo/tools") = 0`,
        `10 clone3({flags=CLONE_VM}, 88 <unfinished ...>`,
        `10 <... clone3 resumed>) = 11`,
        `11 execve("/usr/bin/git", ["git", "diff", "--no-index", "a", "b"], 0x1 /* 3 vars */ <unfinished ...>`,
        `11 <... execve resumed>) = 0`,
        `11 open("rel", O_RDONLY) = 3</repo/tools/rel>`,
      ].join("\n"),
      ROOT,
    );
    const last = parsed.accesses.at(-1);
    expect(last?.path).toBe("/repo/tools/rel");
    expect(last?.argv).toEqual(["git", "diff", "--no-index", "a", "b"]);
  });

  test("a child that runs before its parent's fork returns keeps its own directory and arguments", () => {
    const parsed = parseTrace(
      [
        `10 vfork( <unfinished ...>`,
        `11 chdir("/repo/tools") = 0`,
        `11 execve("/usr/bin/git", ["git", "diff", "--no-index", "a", "b"], 0x1 /* 3 vars */) = 0`,
        `10 <... vfork resumed>) = 11`,
        `11 stat("HEAD", 0x1) = -1 ENOENT (No such file or directory)`,
      ].join("\n"),
      ROOT,
    );
    expect(
      parsed.accesses.map(({ path, argv }) => [path, argv.join(" ")]),
    ).toEqual([
      ["/repo/tools", ""],
      ["/usr/bin/git", "git diff --no-index a b"],
      ["/repo/tools/HEAD", "git diff --no-index a b"],
    ]);
    expect(parsed.blind).toEqual([]);
  });

  test("a process the trace never shows starting is reported", () => {
    const parsed = parseTrace(
      [
        `10 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3</repo/a.ts>`,
        `12 stat("b.ts", 0x1) = 0`,
      ].join("\n"),
      ROOT,
    );
    expect(parsed.blind).toEqual([
      "process 12 ran, but the trace never showed which process started it",
    ]);
  });

  test("what the audit cannot see is reported, not passed", () => {
    const parsed = parseTrace(
      [
        `10 io_uring_setup(64, {flags=0}) = 4<anon_inode:[io_uring]>`,
        `10 openat(AT_FDCWD</repo>, "/proc/self/cwd/secret", O_RDONLY) = 3`,
        `10 openat(7<anon_inode:[eventpoll]>, "rel", O_RDONLY) = -1 ENOTDIR`,
      ].join("\n"),
      ROOT,
    );
    expect(parsed.blind).toHaveLength(3);
  });

  test("a line the reader cannot parse is reported, not dropped", () => {
    const parsed = parseTrace(
      [
        `10 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3</repo/a.ts>`,
        `strace: an unexpected message`,
        ``,
      ].join("\n"),
      ROOT,
    );
    expect(parsed.blind).toEqual([
      'the trace held 1 line(s) the audit could not read, the first: "strace: an unexpected message"',
    ]);
  });
});

describe("auditing a trace against the inputs", () => {
  const audit = (
    lines: string[],
    model: CheckInputs,
    files: string[],
    ignored = none,
  ) =>
    auditTrace(
      parseTrace(lines.join("\n"), ROOT),
      model,
      tree(files),
      ROOT,
      ignored,
    ).map((v) => `${v.path}: ${v.problem}`);

  test("a file read outside the inputs is a violation, one inside is not", () => {
    expect(
      audit(
        [
          `1 openat(AT_FDCWD</repo>, "data/a.txt", O_RDONLY) = 3`,
          `1 openat(AT_FDCWD</repo>, "design/plan.md", O_RDONLY) = 3`,
        ],
        inputs(["data/*"]),
        ["data/a.txt", "design/plan.md"],
      ),
    ).toEqual(["design/plan.md: reads a file that is not an input"]);
  });

  test("a probe for a missing file counts: adding it would change the run", () => {
    expect(
      audit(
        [`1 openat(AT_FDCWD</repo>, "gen/x.local.yaml", O_RDONLY) = -1 ENOENT`],
        inputs(["data/*"]),
        ["data/a.txt"],
      ),
    ).toEqual(["gen/x.local.yaml: reads a file that is not an input"]);
  });

  test("a listed directory needs every name in it to be an input", () => {
    expect(
      audit(
        [`1 getdents64(3</repo/data>, 0x1, 1) = 0`],
        inputs(["data/*.txt"]),
        ["data/a.txt"],
      ),
    ).toEqual(["data: lists a directory whose every entry is not an input"]);
    expect(
      audit([`1 getdents64(3</repo/data>, 0x1, 1) = 0`], inputs(["data/**"]), [
        "data/a.txt",
      ]),
    ).toEqual([]);
    expect(
      audit(
        [`1 getdents64(3</repo/gen>, 0x1, 1) = 0`],
        inputs([], ["", "gen"]),
        ["gen/a.ts"],
      ),
    ).toEqual([]);
  });

  test("a directory looked up is covered by an input beneath it", () => {
    expect(
      audit(
        [`1 newfstatat(AT_FDCWD</repo>, "data", 0x1, 0) = 0`],
        inputs(["data/a.txt"]),
        ["data/a.txt"],
      ),
    ).toEqual([]);
    expect(
      audit(
        [`1 newfstatat(AT_FDCWD</repo>, "docs", 0x1, 0) = 0`],
        inputs(["data/a.txt"]),
        ["data/a.txt", "docs/x.md"],
      ),
    ).toEqual(["docs: looks up a directory holding no input"]);
  });

  test("paths git ignores are not inputs", () => {
    const ignored = (paths: string[]) =>
      new Set(paths.filter((p) => p.startsWith("node_modules/")));
    expect(
      audit(
        [`1 openat(AT_FDCWD</repo>, "node_modules/x/index.js", O_RDONLY) = 3`],
        inputs([]),
        [],
        ignored,
      ),
    ).toEqual([]);
  });

  test("repository state read through git is a violation, unless git compares files or locates the repository", () => {
    const read = (argv: string) => [
      `1 execve("/usr/bin/git", [${argv}], 0x1 /* 1 var */) = 0`,
      `1 openat(AT_FDCWD</repo>, "/repo/.git/HEAD", O_RDONLY) = 3`,
    ];
    const run = (argv: string) =>
      auditTrace(
        parseTrace(read(argv).join("\n"), ROOT),
        inputs([]),
        tree([]),
        ROOT,
        none,
        ["/repo/.git"],
      );
    expect(run(`"git", "show", "origin/main:x"`)).toEqual([
      {
        path: "<git dir>/HEAD",
        problem:
          "reads git's repository state, which the file model cannot bound",
      },
    ]);
    expect(run(`"git", "diff", "--no-index", "a", "b"`)).toEqual([]);
    expect(run(`"git", "-C", "/repo", "rev-parse", "--show-toplevel"`)).toEqual(
      [],
    );
    expect(stateFreeGit(["git", "rev-parse", "HEAD"])).toBe(false);
    expect(stateFreeGit(["bun", "diff", "--no-index"])).toBe(false);
  });
});

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("symlinks resolve before the audit", () => {
  test.skipIf(
    skipsOnWindows(
      "file-system",
      "creating symlinks needs a privilege Windows withholds",
    ),
  )("a read through a link counts as a read of the file it reaches", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-trace-link-"));
    temps.push(root);
    write(root, "packages/p/src/a.ts", "x");
    mkdirSync(join(root, "node_modules"));
    symlinkSync("../packages/p", join(root, "node_modules/p"));
    const ignored = (paths: string[]) =>
      new Set(paths.filter((p) => p.startsWith("node_modules")));
    const violations = auditTrace(
      parseTrace(
        `1 openat(AT_FDCWD<${root}>, "node_modules/p/src/a.ts", O_RDONLY) = 3`,
        root,
      ),
      inputs([]),
      tree(["packages/p/src/a.ts"]),
      root,
      ignored,
    );
    expect(violations.map((v) => v.path)).toEqual(["packages/p/src/a.ts"]);
  });

  test.skipIf(
    skipsOnWindows(
      "file-system",
      "creating symlinks needs a privilege Windows withholds",
    ),
  )("a read through a link that cannot be resolved is reported", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-trace-loop-"));
    temps.push(root);
    symlinkSync("b", join(root, "a"));
    symlinkSync("a", join(root, "b"));
    const violations = auditTrace(
      parseTrace(
        `1 openat(AT_FDCWD<${root}>, "a/x.ts", O_RDONLY) = -1 ELOOP`,
        root,
      ),
      inputs(["a/**"]),
      tree(["a/x.ts"]),
      root,
      none,
    );
    expect(violations.map((v) => v.problem)).toEqual([
      `${join(root, "a/x.ts")} could not be resolved (ELOOP)`,
    ]);
  });
});

const strace = Bun.which("strace");

describe("the audit around a real check", () => {
  test.skipIf(process.platform !== "linux" || strace === null)(
    "a check that reads an undeclared file fails the stage, and declaring it passes",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "jig-trace-live-"));
      temps.push(root);
      const catalog = (sources: string) => `areas:
  gen:
    title: Gen
    paths: ["**"]
    generated:
      - outputs: ["out.txt"]
        source: [${sources}]
        command: "true"
        check: "bun gen/gen.ts"
        parallel: true
`;
      write(
        root,
        "gen/gen.ts",
        'import { readFileSync } from "node:fs";\nreadFileSync("data.txt"); readFileSync("extra.txt");\n',
      );
      write(root, "data.txt", "d");
      write(root, "extra.txt", "e");
      write(root, "out.txt", "o");
      write(root, ".config/change-areas.yaml", catalog('"data.txt"'));
      Bun.spawnSync(["git", "init", "-q", root]);
      Bun.spawnSync(["git", "-C", root, "add", "-A"]);
      expect(await checkGeneratedFiles(root, { trace: true })).toBe(1);
      write(
        root,
        ".config/change-areas.yaml",
        catalog('"data.txt", "extra.txt"'),
      );
      Bun.spawnSync(["git", "-C", root, "add", "-A"]);
      expect(await checkGeneratedFiles(root, { trace: true })).toBe(0);
    },
  );
});
