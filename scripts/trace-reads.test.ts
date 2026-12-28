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
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";
import {
  auditTracedRun,
  checkGeneratedFiles,
} from "./check-generated-files.ts";
import type { CheckInputs, Tree } from "./scope-inputs.ts";
import {
  auditTrace,
  auditTraceFile,
  auditWithRetries,
  gitIgnored,
  LOST_CALL_PROBLEM,
  parseTrace,
  rootExit,
  stateFreeGit,
  type Violation,
} from "./trace-reads.ts";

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
    expect(
      parseTrace(
        `10 openat(AT_FDCWD</repo>, "/proc/self/fd/5/sibling", O_RDONLY) = 3`,
        ROOT,
      ).blind,
    ).toHaveLength(1);
    // The /dev links lead to the same descriptors.
    for (const via of ["/dev/fd/5/", "/dev/stdin/", "/dev/stdout/"])
      expect(
        parseTrace(
          `10 openat(AT_FDCWD</repo>, "${via}sibling", O_RDONLY) = 3`,
          ROOT,
        ).blind,
      ).toHaveLength(1);
  });

  test("a non-ASCII name arrives as several escapes and decodes as UTF-8", () => {
    const parsed = parseTrace(
      `10 openat(AT_FDCWD</repo>, "caf\\303\\251.txt", O_RDONLY) = 3`,
      ROOT,
    );
    expect(parsed.accesses.map((a) => a.path)).toEqual(["/repo/café.txt"]);
    expect(parsed.blind).toEqual([]);
  });

  test("a name that is not UTF-8 is reported", () => {
    const parsed = parseTrace(
      `10 openat(AT_FDCWD</repo>, "bad\\377.txt", O_RDONLY) = 3`,
      ROOT,
    );
    expect(parsed.blind).toEqual([
      "a path the audit cannot represent, since it is not UTF-8",
    ]);
  });

  test("an openat naming AT_FDCWD bare resolves against the directory", () => {
    const parsed = parseTrace(
      [
        `10 chdir("sub") = 0`,
        `10 openat(AT_FDCWD, "x.txt", O_RDONLY) = 3`,
      ].join("\n"),
      ROOT,
    );
    expect(parsed.accesses.map((a) => a.path)).toEqual([
      "/repo/sub",
      "/repo/sub/x.txt",
    ]);
  });

  test("a file-access call whose path is not decoded is reported", () => {
    const parsed = parseTrace(
      `10 openat(9, "x.txt", O_RDONLY) = -1 EBADF (Bad file descriptor)`,
      ROOT,
    );
    expect(parsed.blind).toEqual([
      "a openat call whose path the audit could not decode",
    ]);
  });

  test("a failed io_uring probe is no blind spot, a successful or unknown one is", () => {
    const blind = (text: string) => parseTrace(text, ROOT).blind;
    expect(
      blind(
        `10 io_uring_setup(64, {flags=0}) = -1 ENOSYS (Function not implemented)`,
      ),
    ).toEqual([]);
    expect(
      blind(
        [
          `10 io_uring_setup(64, {flags=0} <unfinished ...>`,
          `10 <... io_uring_setup resumed>) = 4<anon_inode:[io_uring]>`,
        ].join("\n"),
      ),
    ).toEqual(["a process set up io_uring"]);
    expect(blind(`10 io_uring_setup(64, {flags=0} <unfinished ...>`)).toEqual([
      `${LOST_CALL_PROBLEM} 10, so what that call read is unknown`,
      "a process called io_uring_setup, whose result the trace did not show",
    ]);
  });

  test("the same access repeated is kept once", () => {
    const line = `10 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3`;
    expect(
      parseTrace(Array(50).fill(line).join("\n"), ROOT).accesses,
    ).toHaveLength(1);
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

  test("a call strace lost is reported whether or not its process ended", () => {
    const lost = (pid: number) =>
      `strace lost a call of process ${pid}, so what that call read is unknown`;
    expect(
      parseTrace(
        [
          `11 ???( <unfinished ...>`,
          `10 ???( <detached ...>`,
          `13  ???()                             = ?`,
          `11 +++ exited with 0 +++`,
          `10 +++ killed by SIGKILL (core dumped) +++`,
        ].join("\n"),
        ROOT,
      ).blind,
    ).toEqual([lost(11), lost(10), lost(13)]);
    expect(
      parseTrace(
        [`11 ???( <unfinished ...>`, `12 +++ exited with 0 +++`].join("\n"),
        ROOT,
      ).blind,
    ).toEqual([lost(11)]);
    // Anything else shaped like it is still reported.
    expect(parseTrace(`10 ???( <something else ...>`, ROOT).blind).toEqual([
      'the trace held 1 line(s) the audit could not read, the first: "10 ???( <something else ...>"',
    ]);
    expect(parseTrace(`10 ???()=?`, ROOT).blind).toEqual([
      'the trace held 1 line(s) the audit could not read, the first: "10 ???()=?"',
    ]);
    expect(parseTrace(`10 ???(  <unfinished ...>`, ROOT).blind).toEqual([
      'the trace held 1 line(s) the audit could not read, the first: "10 ???(  <unfinished ...>"',
    ]);
  });

  test("an interrupted call whose entry strace lost is a lost call", () => {
    const lost = (pid: number) =>
      `strace lost a call of process ${pid}, so what that call read is unknown`;
    expect(
      parseTrace(
        [
          `10 ???( <unfinished ...>`,
          `10  <... ??? resumed>)                = ?`,
          `10 +++ exited with 0 +++`,
        ].join("\n"),
        ROOT,
      ).blind,
    ).toEqual([lost(10)]);
    // The resumed half alone is as lost as the entry half.
    expect(
      parseTrace(`11  <... ??? resumed>)                = ?`, ROOT).blind,
    ).toEqual([lost(11)]);
    expect(
      parseTrace(`12 <... ??? resumed>) = ? <unavailable>`, ROOT).blind,
    ).toEqual([lost(12)]);
    // A whole call strace could not decode, with or without its result.
    expect(parseTrace(`13 ???() = ?`, ROOT).blind).toEqual([lost(13)]);
    expect(parseTrace(`14 ???() = ? <unavailable>`, ROOT).blind).toEqual([
      lost(14),
    ]);
    // A malformed spelling of it stays unread rather than passing as lost.
    expect(parseTrace(`10 <... ??? resumed>) =?`, ROOT).blind).toEqual([
      'the trace held 1 line(s) the audit could not read, the first: "10 <... ??? resumed>) =?"',
    ]);
  });

  test.each([
    ["10 openat( <unavailable>) = ? <unavailable>", 10],
    ["10 openat() = ?", 10],
    ["10 openat( <detached ...>", 10],
    ["10 openat( <unfinished ...>", 10],
    ["10 openat( <unfinished ...>\n10 +++ exited with 0 +++", 10],
    ["10 <... openat resumed>) = 3", 10],
    ["10 <... openat resumed>) = ? <unavailable>", 10],
  ])("reports an incomplete named call: %s", (line, pid) => {
    // Only the lost call: an extra finding beside it would stop the retry.
    expect(parseTrace(line, ROOT).blind).toEqual([
      `${LOST_CALL_PROBLEM} ${pid}, so what that call read is unknown`,
    ]);
  });
});

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the audit resolves Linux paths against the host's file system",
  ),
)("auditing a trace against the inputs", () => {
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

  test("a name that only starts with two dots is inside the repository", () => {
    expect(
      audit(
        [`1 openat(AT_FDCWD</repo>, "..cache/data.txt", O_RDONLY) = 3`],
        inputs([]),
        ["..cache/data.txt"],
      ),
    ).toEqual(["..cache/data.txt: reads a file that is not an input"]);
  });

  test("a glob that fits only some names does not cover a listing", () => {
    expect(
      audit([`1 getdents64(3</repo/data>, 0x1, 1) = 0`], inputs(["data/__*"]), [
        "data/__a.txt",
      ]),
    ).toEqual(["data: lists a directory whose every entry is not an input"]);
  });

  test("declaring sample names does not cover a listing", () => {
    expect(
      audit(
        [`1 getdents64(3</repo/data>, 0x1, 1) = 0`],
        inputs(["data/a", "data/b", "data/0", "data/Z"]),
        ["data/a"],
      ),
    ).toEqual(["data: lists a directory whose every entry is not an input"]);
    expect(
      audit(
        [`1 getdents64(3</repo/data/deep>, 0x1, 1) = 0`],
        inputs(["data/**"]),
        ["data/deep/a"],
      ),
    ).toEqual([]);
  });

  test("a check whose inputs cannot be bounded is reported, not passed", () => {
    const unbounded: CheckInputs = {
      ...inputs([]),
      unbounded: "a dynamic import",
    };
    expect(
      audit([`1 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3`], unbounded, [
        "a.ts",
      ]),
    ).toEqual([
      ": has inputs the model cannot bound (a dynamic import), so its reads are not held to any",
    ]);
  });

  test("a trace over the size bound is reported unread", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-trace-big-"));
    temps.push(root);
    write(root, "trace", `1 openat(AT_FDCWD<${root}>, "a.ts", O_RDONLY) = 3\n`);
    const violations = auditTraceFile(
      join(root, "trace"),
      inputs([]),
      tree(["a.ts"]),
      root,
      none,
      [],
      8,
    );
    expect(violations.map((v) => v.problem)).toEqual([
      expect.stringContaining("over the 8 the audit reads"),
    ]);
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

  test("an immutable revision model covers only the commit and paths it declares", () => {
    const revision = "760af669d64643a486cc4315aa521cc6b83f3087";
    const model = { revision, paths: ["plugin/CONFIGURATION.md"] };
    const read = (argv: string) => [
      `1 execve("/usr/bin/git", [${argv}], 0x1 /* 1 var */) = 0`,
      `1 openat(AT_FDCWD</repo>, "/repo/.git/HEAD", O_RDONLY) = 3`,
    ];
    const run = (argv: string, git: typeof model | undefined) =>
      auditTrace(
        parseTrace(read(argv).join("\n"), ROOT),
        { ...inputs([]), git },
        tree([]),
        ROOT,
        none,
        ["/repo/.git"],
      ).map((v) => v.path);
    const spec = `${revision}:plugin/CONFIGURATION.md`;
    const show = `"git", "--no-replace-objects", "show", "${spec}", "--"`;
    const covered = [
      show,
      `"git", "--no-replace-objects", "cat-file", "blob", "${spec}"`,
    ];
    for (const argv of covered) expect(run(argv, model)).toEqual([]);
    const reported = [
      // Without the model.
      [show, undefined],
      // Replace refs could change what it reads.
      [`"git", "show", "${spec}", "--"`, model],
      // An abbreviation resolves against the current object database.
      [
        `"git", "--no-replace-objects", "show", "760af669d646:plugin/CONFIGURATION.md", "--"`,
        model,
      ],
      // Another full commit, at the declared path.
      [
        `"git", "--no-replace-objects", "show", "0123456789abcdef0123456789abcdef01234567:plugin/CONFIGURATION.md", "--"`,
        model,
      ],
      [
        `"git", "--no-replace-objects", "show", "origin/main:plugin/CONFIGURATION.md", "--"`,
        model,
      ],
      [
        `"git", "--no-replace-objects", "show", "${revision}:plugin/README.md", "--"`,
        model,
      ],
      // Options that change how git reads, at the declared commit and path.
      [
        `"git", "--no-replace-objects", "show", "--textconv", "${spec}", "--"`,
        model,
      ],
      [
        `"git", "--no-replace-objects", "show", "${spec}", "--", "plugin"`,
        model,
      ],
      [
        `"git", "--no-replace-objects", "cat-file", "--textconv", "${spec}"`,
        model,
      ],
      [
        `"git", "-C", "/other", "--no-replace-objects", "show", "${spec}", "--"`,
        model,
      ],
      [
        `"git", "--no-replace-objects", "-c", "core.attributesFile=/x", "show", "${spec}", "--"`,
        model,
      ],
      [`"git", "--git-dir", "/other/.git", "show", "${spec}", "--"`, model],
      // A model whose revision is not a full commit id.
      [
        `"git", "--no-replace-objects", "show", "760af669d646:plugin/CONFIGURATION.md", "--"`,
        { ...model, revision: "760af669d646" },
      ],
    ] as const;
    for (const [argv, git] of reported)
      expect({ argv, paths: run(argv, git) }).toEqual({
        argv,
        paths: ["<git dir>/HEAD"],
      });
  });

  test("a read is covered only when the trace shows every argument of its git", () => {
    const revision = "760af669d64643a486cc4315aa521cc6b83f3087";
    const model = { revision, paths: ["plugin/CONFIGURATION.md"] };
    const spec = `${revision}:plugin/CONFIGURATION.md`;
    const run = (argv: string) =>
      auditTrace(
        parseTrace(
          [
            `1 execve("/usr/bin/git", [${argv}], 0x1 /* 1 var */) = 0`,
            `1 openat(AT_FDCWD</repo>, "/repo/.git/HEAD", O_RDONLY) = 3`,
          ].join("\n"),
          ROOT,
        ),
        { ...inputs([]), git: model },
        tree([]),
        ROOT,
        none,
        ["/repo/.git"],
      );
    const read = `"git", "--no-replace-objects", "show", "${spec}", "--"`;
    // A bracket inside an argument does not end the argument list.
    expect(run(`${read}, "a]b"`).map((v) => v.path)).toEqual([
      "<git dir>/HEAD",
    ]);
    // An argument list strace cut short is reported, and covers nothing.
    for (const cut of [`${read}, ...`, `${read}, "plu"...`])
      expect(run(cut)).toEqual([
        {
          path: "",
          problem:
            "process 1 started a program whose arguments the trace did not show in full",
        },
        {
          path: "<git dir>/HEAD",
          problem:
            "reads git's repository state, which the file model cannot bound",
        },
      ]);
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
/** Set where the live test must run, so a missing strace fails it instead of skipping it. */
const REQUIRE_STRACE = process.env.JIG_REQUIRE_STRACE === "1";

describe("the audit around a real check", () => {
  test.skipIf(
    process.platform !== "linux" || (strace === null && !REQUIRE_STRACE),
  )(
    "a check that reads an undeclared file fails the stage, and declaring it passes",
    async () => {
      expect(strace).not.toBeNull();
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

  test("a traced run is repeated only while a lost call is all that is wrong", async () => {
    const lost = {
      path: "",
      problem: `${LOST_CALL_PROBLEM} 11, so what that call read is unknown`,
    };
    const read = { path: "a.ts", problem: "reads a file that is not an input" };
    const run = async (
      results: Violation[][],
      unfit: (string | undefined)[] = [],
    ) => {
      let reruns = 0;
      const violations = await auditWithRetries(
        () => results[Math.min(reruns, results.length - 1)] as Violation[],
        async () => {
          reruns += 1;
          return unfit[reruns - 1];
        },
      );
      return { violations, reruns };
    };
    // A whole trace on the second run decides the audit.
    expect(await run([[lost], []])).toEqual({ violations: [], reruns: 1 });
    // A call lost on every run is reported after the retries.
    expect(await run([[lost]])).toEqual({ violations: [lost], reruns: 2 });
    // A real finding, alone or beside a lost call, is not re-run away.
    expect(await run([[read], []])).toEqual({
      violations: [read],
      reruns: 0,
    });
    expect(await run([[lost, read], []])).toEqual({
      violations: [lost, read],
      reruns: 0,
    });
    expect(await run([[]])).toEqual({ violations: [], reruns: 0 });
  });

  test("a trace whose only fault is a lost resumed call is retried, and a persistent one fails", async () => {
    const audit = (log: string) =>
      auditTrace(
        parseTrace(log, ROOT),
        inputs(["a.ts"]),
        tree(["a.ts"]),
        ROOT,
        none,
      );
    const clean = [
      `10 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3`,
      `10 +++ exited with 0 +++`,
    ].join("\n");
    const lost = [
      `10 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3`,
      `11  <... ??? resumed>)                = ?`,
      `10 +++ exited with 0 +++`,
    ].join("\n");
    let reruns = 0;
    expect(
      await auditWithRetries(
        () => audit(reruns === 0 ? lost : clean),
        async () => {
          reruns += 1;
          return undefined;
        },
      ),
    ).toEqual([]);
    expect(reruns).toBe(1);
    let attempts = 0;
    const persistent = await auditWithRetries(
      () => audit(lost),
      async () => {
        attempts += 1;
        return undefined;
      },
    );
    expect(attempts).toBe(2);
    expect(persistent.map((v) => v.problem)).toEqual([
      `${LOST_CALL_PROBLEM} 11, so what that call read is unknown`,
    ]);
  });

  test("a lost resumed call is traced again, and only a repeat that ends as the first run did clears it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-trace-repeat-"));
    temps.push(dir);
    const read = `10 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3`;
    const lost = `${LOST_CALL_PROBLEM} 11, so what that call read is unknown`;
    const firstTrace = `${read}\n11  <... ??? resumed>)                = ?\n10 +++ exited with 0 +++\n`;
    // The first run's trace holds a lost resumed call and ends with exit 0;
    // the repeat (a real process under the bounded runner) leaves `next`.
    const audited = async (next: string, maxBytes?: number) => {
      const trace = join(dir, "trace");
      const replacement = join(dir, "next");
      writeFileSync(trace, firstTrace);
      writeFileSync(replacement, next);
      const run = {
        command: [
          process.execPath,
          "-e",
          `require("node:fs").copyFileSync(${JSON.stringify(replacement)}, ${JSON.stringify(trace)})`,
        ],
        trace,
        // The test removes `dir` itself.
        cleanup: () => undefined,
      };
      const audit = () =>
        auditTraceFile(
          trace,
          inputs(["a.ts"]),
          tree(["a.ts", "b.ts"]),
          ROOT,
          none,
          [],
          maxBytes,
        );
      const violations = await auditTracedRun(run, dir, audit, maxBytes);
      return violations.map((v) => v.problem);
    };
    // Each trace names its own first process.
    const again = `20 openat(AT_FDCWD</repo>, "a.ts", O_RDONLY) = 3`;
    expect(await audited(`${again}\n20 +++ exited with 0 +++\n`)).toEqual([]);
    // The repeat's trace decides the audit, so its reads are held to the
    // inputs as the first run's are.
    expect(
      await audited(
        `${again}\n20 openat(AT_FDCWD</repo>, "b.ts", O_RDONLY) = 3\n20 +++ exited with 0 +++\n`,
      ),
    ).toEqual(["reads a file that is not an input"]);
    // A whole trace that does not show the first process ending, or shows it
    // ending otherwise, is no evidence of what the first run read.
    expect(await audited(`${again}\n`)).toEqual([
      lost,
      "could not be traced again after a lost call: the repeat left a trace that does not show it ending",
    ]);
    expect(await audited(`${again}\n20 +++ exited with 1 +++\n`)).toEqual([
      lost,
      "could not be traced again after a lost call: the repeat exited 1, not the first run's 0",
    ]);
    // A repeat's trace over the bound is not read for its end either.
    const large = `${`${again}\n`.repeat(8)}20 +++ exited with 0 +++\n`;
    const first = Buffer.byteLength(firstTrace);
    expect(await audited(large, first)).toEqual([
      lost,
      `could not be traced again after a lost call: the repeat left a trace of ${Buffer.byteLength(large)} bytes, over the ${first} the audit reads`,
    ]);
  });

  test("a repeat that cannot stand in for the first run leaves the lost call reported", async () => {
    const lost = {
      path: "",
      problem: `${LOST_CALL_PROBLEM} 11, so what that call read is unknown`,
    };
    let reruns = 0;
    const violations = await auditWithRetries(
      () => (reruns === 0 ? [lost] : []),
      async () => {
        reruns += 1;
        return "timed out";
      },
    );
    // The clean trace of a repeat that did not complete is not read, and no
    // further repeat is made.
    expect(reruns).toBe(1);
    expect(violations).toEqual([
      lost,
      {
        path: "",
        problem:
          "could not be traced again after a lost call: the repeat timed out",
      },
    ]);
  });

  test("the first process's exit is read from the trace, or not known", () => {
    expect(
      rootExit(
        "10 execve(...) = 0\n11 +++ exited with 3 +++\n10 +++ exited with 0 +++\n",
      ),
    ).toBe(0);
    expect(rootExit("10 execve(...) = 0\n10 +++ exited with 1 +++\n")).toBe(1);
    // A first process that was killed, or never shown ending, has no exit.
    expect(rootExit("10 execve(...) = 0\n10 +++ killed by SIGKILL +++\n")).toBe(
      undefined,
    );
    expect(rootExit("10 execve(...) = 0\n11 +++ exited with 0 +++\n")).toBe(
      undefined,
    );
    expect(rootExit("")).toBe(undefined);
  });
});

describe("a lookup beyond a workspace link", () => {
  test.skipIf(
    skipsOnWindows(
      "file-system",
      "creating symlinks needs a privilege Windows withholds",
    ),
  )("is audited as the package directory it reaches, not asked of git", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-trace-beyond-"));
    temps.push(root);
    expectSpawnExit(Bun.spawnSync(["git", "init", "-q", root]), 0);
    write(root, ".gitignore", "node_modules\n");
    write(root, "packages/p/src/a.ts", "x");
    mkdirSync(join(root, "node_modules"));
    symlinkSync("../packages/p", join(root, "node_modules/p"));
    const violations = auditTrace(
      parseTrace(
        `1 openat(AT_FDCWD<${root}>, "node_modules/p/src", O_RDONLY|O_DIRECTORY) = 3`,
        root,
      ),
      inputs(["packages/p/src/a.ts"]),
      tree(["packages/p/src/a.ts"]),
      root,
      gitIgnored(root),
    );
    expect(violations).toEqual([]);
  });
});
