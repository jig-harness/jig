// The module that answers whether git ignores a path, held to the real thing:
// each table entry writes `.gitignore` files into a real repository, commits
// them, and compares the module's answer for every path with `git
// check-ignore`. The patterns come from repository content, so a hostile one
// must not take long.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { GitObjects } from "../../../packages/harness/src/git-objects.ts";
import {
  type GitIgnore,
  gitIgnore,
  type IgnoreEntry,
} from "../../../packages/harness/src/git-ignore.ts";
import { GIT, git } from "./git-fixture.ts";

interface Case {
  readonly name: string;
  /** The rule files, by path below the case's own directory. */
  readonly rules: Readonly<Record<string, string>>;
  /** The paths asked about, below the case's directory; a trailing slash makes a directory. */
  readonly paths: readonly string[];
}

const BOM = "\uFEFF";

const CASES: readonly Case[] = [
  {
    name: "comments and blank lines",
    rules: { ".gitignore": "# note\n\n*.log\n   \n" },
    paths: ["a.log", "# note", "a.txt"],
  },
  {
    name: "an escaped hash and an escaped bang",
    rules: { ".gitignore": "\\#hash\n\\!bang\n#not\n" },
    paths: ["#hash", "!bang", "hash", "bang", "#not"],
  },
  {
    name: "trailing spaces, escaped or not",
    rules: { ".gitignore": "a \nb\\ \n" },
    paths: ["a", "a ", "b ", "b"],
  },
  {
    name: "a carriage return before the newline",
    rules: { ".gitignore": "*.tmp\r\n!keep.tmp\r\n" },
    paths: ["x.tmp", "keep.tmp", "keep.tmp\r"],
  },
  {
    name: "a byte order mark before the first rule",
    rules: { ".gitignore": `${BOM}*.bom\n*.next\n` },
    paths: ["a.bom", "a.next"],
  },
  {
    name: "negation, with the last match winning",
    rules: { ".gitignore": "*.log\n!keep.log\n" },
    paths: ["a.log", "keep.log", "d/keep.log"],
  },
  {
    name: "a negation before the rule it would undo",
    rules: { ".gitignore": "!keep.log\n*.log\n" },
    paths: ["keep.log", "a.log"],
  },
  {
    name: "a deeper file over a shallower one",
    rules: {
      ".gitignore": "*.log\n",
      "sub/.gitignore": "!*.log\nonly\n",
      "sub/deeper/.gitignore": "*.log\n",
    },
    paths: ["a.log", "sub/a.log", "sub/deeper/a.log", "sub/only", "only"],
  },
  {
    name: "a leading slash anchors a rule to its own directory",
    rules: { ".gitignore": "/foo\n", "sub/.gitignore": "/bar\n" },
    paths: ["foo", "d/foo", "sub/bar", "sub/d/bar", "bar"],
  },
  {
    name: "a slash in the middle anchors a rule",
    rules: { ".gitignore": "a/b\n", "sub/.gitignore": "c/d\n" },
    paths: ["a/b", "x/a/b", "sub/c/d", "sub/x/c/d", "c/d"],
  },
  {
    name: "a trailing slash matches directories only",
    rules: { ".gitignore": "build/\n" },
    paths: ["d1/build/", "f1/build", "d1/build/x.o", "build/"],
  },
  {
    name: "a star, a question mark and what they do not cross",
    rules: { ".gitignore": "*.o\na?c\nx*z\n" },
    paths: ["a.o", "d/b.o", "abc", "ac", "a/c", "xz", "xyz", "x/z"],
  },
  {
    name: "a star in an anchored rule stays in its segment",
    rules: { ".gitignore": "a/*.c\nb/*/e\n" },
    paths: ["a/x.c", "a/b/x.c", "b/c/e", "b/c/d/e", "b/e"],
  },
  {
    name: "bracket expressions, ranges, negation and classes",
    rules: {
      ".gitignore":
        "[a-c]x\n[!a-c]y\n[]]z\n[[:digit:]]n\n[\\]]w\n[a-]v\n[^0-9]u\n[[:upper:][:punct:]]t\n",
    },
    paths: [
      "ax",
      "dx",
      "ay",
      "dy",
      "]z",
      "az",
      "1n",
      "an",
      "]w",
      "bw",
      "-v",
      "av",
      "bv",
      "1u",
      "au",
      "Ut",
      "!t",
      "at",
    ],
  },
  {
    name: "an unterminated bracket matches nothing",
    rules: { ".gitignore": "[a\nok\n" },
    paths: ["[a", "a", "ok"],
  },
  {
    name: "escaped wildcards are literal",
    rules: { ".gitignore": "\\*star\na\\?b\n\\[x\n" },
    paths: ["*star", "xstar", "a?b", "aab", "[x", "x"],
  },
  {
    name: "a leading double star",
    rules: { ".gitignore": "**/foo\n**/a/b\n" },
    paths: ["foo", "d/foo", "d/e/foo", "a/b", "x/a/b", "x/a/c"],
  },
  {
    name: "a trailing double star takes what is inside",
    rules: { ".gitignore": "abc/**\n" },
    paths: ["abc/", "abc/x", "abc/d/y", "abcd/x", "x/abc/y"],
  },
  {
    name: "a double star between slashes takes zero or more directories",
    rules: { ".gitignore": "a/**/b\n" },
    paths: ["a/b", "a/x/b", "a/x/y/b", "a/xb", "b", "x/a/b"],
  },
  {
    name: "a double star that is not a whole segment is a star",
    rules: { ".gitignore": "a**b\nc/d**e\n" },
    paths: ["axxb", "a/b", "ab", "c/dxe", "c/d/e", "c/dye"],
  },
  {
    name: "a whole pattern of double stars",
    rules: { ".gitignore": "**\n!keep\n" },
    paths: ["a", "keep", "d/e", "d/keep"],
  },
  {
    name: "nothing below an ignored directory comes back",
    rules: { ".gitignore": "build/\n!build/keep.txt\n!build/\n" },
    paths: ["build/keep.txt", "build/x", "other/keep.txt"],
  },
  {
    name: "a rule that ignores a directory's contents can be undone one by one",
    rules: {
      ".gitignore": "/*\n!/foo\n/foo/*\n!/foo/bar\n",
    },
    paths: ["foo/", "foo/bar", "foo/baz", "other"],
  },
  {
    name: "a rule in an ignored directory's own file is not read",
    rules: { ".gitignore": "hid/\n", "hid/.gitignore": "!*\n" },
    paths: ["hid/a", "hid/b/c", "show/a"],
  },
  {
    name: "non-ASCII names are matched by bytes",
    rules: { ".gitignore": "é*\n?x\n" },
    paths: ["éa", "ea", "éx", "ax"],
  },
  {
    name: "lines that state no rule",
    rules: { ".gitignore": "/\n!\n!/\n \n" },
    paths: ["a", "b/", "!", " "],
  },
  {
    name: "a repeated slash never matches",
    rules: { ".gitignore": "a//b\n" },
    paths: ["a/b"],
  },
];

let scratch: string;
let repository: string;
let objects: GitObjects;
let files: Map<string, IgnoreEntry>;
let ignore: GitIgnore;

/** A path in the table's form to a path and whether it is a directory. */
const shape = (written: string): { path: string; directory: boolean } => ({
  path: written.replace(/\/$/, ""),
  directory: written.endsWith("/"),
});

const placed = (index: number, written: string): string =>
  `c${index}/${written}`;

/** The files the commit holds with their mode and object, from the index. */
function committedFiles(): Map<string, IgnoreEntry> {
  const listed = git(repository, ["ls-files", "-s", "-z"]);
  const out = new Map<string, IgnoreEntry>();
  for (const line of listed.split("\0")) {
    const match = /^(\d+) ([0-9a-f]{40}) \d\t(.+)$/s.exec(line);
    if (match !== null)
      out.set(match[3] as string, {
        mode: Number.parseInt(match[1] as string, 8),
        sha: match[2] as string,
      });
  }
  return out;
}

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-ignore-")));
  repository = join(scratch, "work");
  git(scratch, ["init", "-q", repository]);
  git(repository, ["config", "user.email", "jig@example"]);
  git(repository, ["config", "user.name", "Jig"]);
  for (const [index, one] of CASES.entries()) {
    for (const [rule, text] of Object.entries(one.rules)) {
      const at = join(repository, placed(index, rule));
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, text);
    }
  }
  git(repository, ["add", "-A", "-f"]);
  git(repository, ["commit", "-q", "-m", "rules"]);
  for (const [index, one] of CASES.entries()) {
    for (const written of one.paths) {
      const { path, directory } = shape(placed(index, written));
      const at = join(repository, path);
      mkdirSync(directory ? at : dirname(at), { recursive: true });
      if (!directory) writeFileSync(at, "x");
    }
  }
  objects = new GitObjects(join(repository, ".git"));
  files = committedFiles();
  ignore = gitIgnore({
    objects,
    files,
    commonDir: join(repository, ".git"),
  });
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The paths among `paths` that real git ignores. */
function gitIgnores(paths: readonly string[]): Set<string> {
  const ran = Bun.spawnSync(
    [GIT, "check-ignore", "--no-index", "-z", "--stdin"],
    {
      cwd: repository,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: repository,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdin: Buffer.from(`${paths.join("\0")}\0`),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect([0, 1]).toContain(ran.exitCode ?? -1);
  return new Set(ran.stdout.toString().split("\0").filter(Boolean));
}

describe.skipIf(
  skipsOnWindows("file-system", "the table makes names Windows refuses"),
)("what git ignores", () => {
  test.each(CASES.map((one, index) => [one.name, index] as const))(
    "%s is answered as git answers it",
    (_name, index) => {
      const one = CASES[index] as Case;
      const asked = one.paths.map((written) => {
        const { path, directory } = shape(placed(index, written));
        return { path, directory };
      });
      const real = gitIgnores(asked.map(({ path }) => path));
      const ours = asked
        .filter(({ path, directory }) => {
          const answer = ignore.check(path, directory);
          if (!answer.ok) throw new Error(answer.problem);
          return answer.ignored;
        })
        .map(({ path }) => path);
      expect(new Set(ours)).toEqual(real);
    },
  );

  test("the repository's info/exclude ranks below every .gitignore", () => {
    mkdirSync(join(repository, ".git", "info"), { recursive: true });
    writeFileSync(
      join(repository, ".git", "info", "exclude"),
      "# note\nex-*\n*.gitignored-by-exclude\n",
    );
    const paths = ["ex-a", "d/ex-b", "x.gitignored-by-exclude", "plain"];
    mkdirSync(join(repository, "d"), { recursive: true });
    for (const path of paths) writeFileSync(join(repository, path), "x");
    const fresh = gitIgnore({
      objects,
      files,
      commonDir: join(repository, ".git"),
    });
    const real = gitIgnores(paths);
    const ours = paths.filter((path) => {
      const answer = fresh.check(path, false);
      return answer.ok && answer.ignored;
    });
    expect(real.size).toBe(3);
    expect(new Set(ours)).toEqual(real);
  });

  test("a rule file the commit holds that cannot be read refuses with its reason", () => {
    const broken = gitIgnore({
      objects,
      files: new Map([[".gitignore", { mode: 0o100644, sha: "e".repeat(40) }]]),
      commonDir: join(repository, ".git"),
    });
    const answer = broken.check("a", false);
    expect(answer.ok).toBe(false);
    expect(answer.ok ? "" : answer.problem).toContain(
      "the ignore file .gitignore",
    );
  });

  test("a rule file that is a symbolic link in the commit is not read", () => {
    const sha = [...files.values()][0]?.sha as string;
    const linked = gitIgnore({
      objects,
      files: new Map([[".gitignore", { mode: 0o120000, sha }]]),
      commonDir: join(repository, ".git"),
    });
    expect(linked.check("a.log", false)).toEqual({ ok: true, ignored: false });
  });

  test("a hostile pattern takes no longer than a plain one", () => {
    const hostile = `${"a*".repeat(30)}b\n${"**/a".repeat(40)}/**/b\n`;
    const sha = Bun.spawnSync([GIT, "hash-object", "-w", "--stdin"], {
      cwd: repository,
      stdin: Buffer.from(hostile),
      stdout: "pipe",
    })
      .stdout.toString()
      .trim();
    const hostileRules = gitIgnore({
      objects,
      files: new Map([[".gitignore", { mode: 0o100644, sha }]]),
      commonDir: join(repository, ".git"),
    });
    const path = `${"a".repeat(200)}/${Array.from({ length: 80 }, () => "a").join("/")}/c`;
    const started = performance.now();
    const answer = hostileRules.check(path, false);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(answer).toEqual({ ok: true, ignored: false });
  });
});
