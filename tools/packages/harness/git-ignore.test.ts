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
import {
  type GitIgnore,
  gitIgnore,
  type IgnoreEntry,
} from "../../../packages/harness/src/git-ignore.ts";
import { GitObjects } from "../../../packages/harness/src/git-objects.ts";
import { refuse } from "../../../packages/harness/src/refusal.ts";
import { Stopped } from "../../../packages/harness/src/time.ts";
import { git } from "./git-fixture.ts";
import {
  committedFiles,
  compareWithGit,
  gitIgnores,
} from "./git-ignore-compare.ts";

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
    name: "a class that holds a colon-led bracket re-includes as git reads it",
    rules: { ".gitignore": "node_modules/\n![[:n]ode_module[[:lower:]]/\n" },
    paths: ["node_modules/", "node_modules/x", "d/node_modules/"],
  },
  {
    name: "a bracket expression holds a slash that does not split the pattern",
    rules: { ".gitignore": "node_modules/\n![/n]ode_modules/\n" },
    paths: ["node_modules/", "node_modules/x", "d/node_modules/"],
  },
  {
    name: "a re-including rule reads a line up to a NUL byte",
    rules: { ".gitignore": "node_modules/\n!node_modules/\0x\n*.nul\0.log\n" },
    paths: ["node_modules/", "node_modules/x", "a.nul", "a.nul.log"],
  },
  {
    name: "an escaped slash is a slash, but a double star before it takes a directory",
    rules: {
      ".gitignore": "a\\/b\n**\\/c\nd/**\\/e\n",
      "sub/.gitignore": "**\\/f\n",
    },
    paths: [
      "a/b",
      "c",
      "x/c",
      "x/y/c",
      "d/e",
      "d/x/e",
      "sub/f",
      "sub/x/f",
      "d/",
    ],
  },
  {
    name: "a class name git does not know ends the pattern, and a half-open one is a bracket",
    rules: { ".gitignore": "[[:nope:]]x\n[[:]y\n[[:a]z\n[[::]]w\n" },
    paths: ["ax", "[y", ":y", "az", "[z", "aw", ":w"],
  },
  {
    name: "a line that ends in a carriage return loses it before a zero byte cuts the line",
    rules: { ".gitignore": "cut\r\0rest\nwhole\0rest\r\nboth\r\0\r\n" },
    paths: ["cut", "cut\r", "whole", "both", "both\r"],
  },
  {
    name: "a bracket expression accepts every byte it names and no other",
    rules: { ".gitignore": "[a]1\n[!a]2\n[0-9]3\n[\\a-c]4\n[^[:alnum:]]5\n" },
    paths: [
      "a1",
      "b1",
      "i1",
      "a2",
      "b2",
      "03",
      "93",
      ":3",
      "b4",
      "d4",
      "-5",
      "z5",
    ],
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

/** The paths among `asked` the matcher ignores; a refusal fails the test. */
async function ignoredAmong(
  matcher: GitIgnore,
  asked: readonly { readonly path: string; readonly directory: boolean }[],
): Promise<Set<string>> {
  const ignored = new Set<string>();
  for (const { path, directory } of asked) {
    const answer = await matcher.check(path, directory);
    if (!answer.ok) throw new Error(answer.problem);
    if (answer.ignored) ignored.add(path);
  }
  return ignored;
}

const placed = (index: number, written: string): string =>
  `c${index}/${written}`;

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
  files = committedFiles(repository);
  ignore = gitIgnore({
    objects,
    files,
    commonDir: join(repository, ".git"),
  });
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(
  skipsOnWindows("file-system", "the table makes names Windows refuses"),
)("what git ignores", () => {
  test.each(CASES.map((one, index) => [one.name, index] as const))(
    "%s is answered as git answers it",
    async (_name, index) => {
      const one = CASES[index] as Case;
      const asked = one.paths.map((written) => {
        const { path, directory } = shape(placed(index, written));
        return { path, directory };
      });
      const real = gitIgnores(
        repository,
        asked.map(({ path }) => path),
      );
      expect(await ignoredAmong(ignore, asked)).toEqual(real);
    },
  );

  test("the repository's info/exclude ranks below every .gitignore", async () => {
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
    const real = gitIgnores(repository, paths);
    const asked = paths.map((path) => ({ path, directory: false }));
    expect(real.size).toBe(3);
    expect(await ignoredAmong(fresh, asked)).toEqual(real);
  });

  test("a seeded random comparison with git finds no difference", async () => {
    const compared = await compareWithGit(20_261_220, 30, 40);
    expect(compared.checks).toBeGreaterThan(1000);
    expect(compared.mismatches).toEqual([]);
  });
});

/** An ignore matcher over one root `.gitignore` of `text`, stored in the repository. */
function ignoreOf(
  text: string | Buffer,
  checkpoint?: () => ReturnType<typeof refuse> | undefined,
): GitIgnore {
  const sha = git(repository, ["hash-object", "-w", "--stdin"], text);
  return gitIgnore({
    objects,
    files: new Map([[".gitignore", { mode: 0o100644, sha }]]),
    commonDir: join(repository, ".git"),
    checkpoint,
  });
}

/** The reason a check is refused, or the failure of the test. */
async function problemOf(
  asked: ReturnType<GitIgnore["check"]>,
): Promise<string> {
  const answer = await asked;
  if (answer.ok) throw new Error("the check was answered");
  return answer.problem;
}

describe.skipIf(
  skipsOnWindows("file-system", "the repository is built with POSIX names"),
)("a rule file that cannot be trusted", () => {
  const sha = (type: string): string =>
    git(repository, ["rev-parse", type === "tree" ? "HEAD^{tree}" : "HEAD"]);

  test("an object that is missing is named as missing", async () => {
    const broken = gitIgnore({
      objects,
      files: new Map([[".gitignore", { mode: 0o100644, sha: "e".repeat(40) }]]),
      commonDir: join(repository, ".git"),
    });
    const reason = await problemOf(broken.check("a", false));
    expect(reason).toContain("the ignore file .gitignore");
    expect(reason).toContain(`the object ${"e".repeat(40)} is missing`);
  });

  test("an object that is not a file says what it is", async () => {
    const wrong = gitIgnore({
      objects,
      files: new Map([[".gitignore", { mode: 0o100644, sha: sha("tree") }]]),
      commonDir: join(repository, ".git"),
    });
    expect(await problemOf(wrong.check("a", false))).toContain(
      "it is a tree, not a file",
    );
  });

  test("a rule file that is a symbolic link in the commit is not read", async () => {
    const linked = gitIgnore({
      objects,
      files: new Map([
        [
          ".gitignore",
          { mode: 0o120000, sha: [...files.values()][0]?.sha as string },
        ],
      ]),
      commonDir: join(repository, ".git"),
    });
    expect(await linked.check("a.log", false)).toEqual({
      ok: true,
      ignored: false,
    });
  });

  test("a rule file over the size limit is refused with the file and the limit", async () => {
    const reason = await problemOf(
      ignoreOf("x\n".repeat(140_000)).check("a", false),
    );
    expect(reason).toContain("the ignore file .gitignore");
    expect(reason).toContain("larger than 262144 bytes");
  });

  test("a line over the line limit is refused with the file and the limit", async () => {
    const reason = await problemOf(
      ignoreOf(`ok\n${"a".repeat(4097)}\n`).check("a", false),
    );
    expect(reason).toContain("the ignore file .gitignore");
    expect(reason).toContain("a line longer than 4096 bytes");
    expect((await ignoreOf(`${"a".repeat(4096)}\n`).check("a", false)).ok).toBe(
      true,
    );
  });

  test("the repository's info/exclude has the same limits", async () => {
    const common = join(scratch, "common");
    mkdirSync(join(common, "info"), { recursive: true });
    const asked = (text: string): Promise<string> => {
      writeFileSync(join(common, "info", "exclude"), text);
      const found = gitIgnore({ objects, files: new Map(), commonDir: common });
      return problemOf(found.check("a", false));
    };
    expect(await asked("x\n".repeat(140_000))).toContain("info/exclude");
    expect(await asked(`${"a".repeat(4097)}\n`)).toContain(
      "info/exclude (it has a line longer than 4096 bytes)",
    );
  });
});

describe.skipIf(
  skipsOnWindows("file-system", "the repository is built with POSIX names"),
)("a rule file that is hostile", () => {
  test("a pattern of stars and slashes takes no longer than a plain one", async () => {
    const hostile = `${"a*".repeat(30)}b\n${"**/a".repeat(40)}/**/b\n`;
    const path = `${"a".repeat(200)}/${Array.from({ length: 80 }, () => "a").join("/")}/c`;
    const started = performance.now();
    const answer = await ignoreOf(hostile).check(path, false);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(answer).toEqual({ ok: true, ignored: false });
  });

  test("a file of half-open class names answers at once", async () => {
    const line = `[${":[".repeat(1_500)}]\n`;
    const text = line.repeat(Math.floor((250 * 1024) / line.length));
    const started = performance.now();
    const answer = await ignoreOf(text).check("a/b/c", false);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(answer).toEqual({ ok: true, ignored: false });
  });

  /** A checkpoint that begins to refuse once `arm` is told how many looks to allow. */
  function limited(): {
    checkpoint: () => ReturnType<typeof refuse> | undefined;
    arm: (looks: number) => void;
  } {
    const stop = refuse("deadline-passed", "the order's deadline passed");
    let left = Number.POSITIVE_INFINITY;
    return {
      checkpoint: () => (left-- <= 0 ? stop : undefined),
      arm: (looks) => {
        left = looks;
      },
    };
  }

  const rules = (last: string): string =>
    `${Array.from({ length: 4_000 }, (_, n) => `junk${n}`).join("\n")}\n${last}`;

  test("a checkpoint that refuses stops the reading of a long rule file", async () => {
    // The last rule matches at once, so only the reading takes long.
    const { checkpoint, arm } = limited();
    const ignore = ignoreOf(rules("*\n"), checkpoint);
    arm(20);
    await expect(ignore.check("x", false)).rejects.toBeInstanceOf(Stopped);
  });

  /** A matcher over one `.gitignore` in each directory of `texts`. */
  function ignoreOver(
    texts: Readonly<Record<string, string>>,
    checkpoint?: () => ReturnType<typeof refuse> | undefined,
  ): GitIgnore {
    return gitIgnore({
      objects,
      files: new Map(
        Object.entries(texts).map(([dir, text]) => [
          `${dir}/.gitignore`,
          {
            mode: 0o100644,
            sha: git(repository, ["hash-object", "-w", "--stdin"], text),
          },
        ]),
      ),
      commonDir: join(repository, ".git"),
      checkpoint,
    });
  }

  test("the same rule file in many directories is held once", async () => {
    const text = "[ab]x\n".repeat(40_000);
    const texts = Object.fromEntries(
      Array.from({ length: 40 }, (_, n) => [`p${n}`, text]),
    );
    const many = ignoreOver(texts);
    for (const dir of Object.keys(texts))
      expect(await many.check(`${dir}/ax`, false)).toEqual({
        ok: true,
        ignored: true,
      });
  });

  test("rule files that are together over the limit are refused with the file and the limit", async () => {
    const texts = Object.fromEntries(
      ["a", "b", "c"].map((dir) => [dir, `${dir}\n`.repeat(100_000)]),
    );
    const many = ignoreOver(texts);
    expect((await many.check("a/x", false)).ok).toBe(true);
    expect((await many.check("b/x", false)).ok).toBe(true);
    const reason = await problemOf(many.check("c/x", false));
    expect(reason).toContain("the ignore file c/.gitignore");
    expect(reason).toContain("together are larger than 524288 bytes");
  });

  test("a stop that arrives while the rules are weighed is seen", async () => {
    const stop = refuse("deadline-passed", "the order's deadline passed");
    let arrived = false;
    const ignore = ignoreOf(rules(""), () => (arrived ? stop : undefined));
    setImmediate(() => {
      arrived = true;
    });
    await expect(ignore.check("x", false)).rejects.toBeInstanceOf(Stopped);
  });

  test("a stop that arrives while no directory has rules is seen", async () => {
    const stop = refuse("deadline-passed", "the order's deadline passed");
    let arrived = false;
    const ignore = gitIgnore({
      objects,
      files: new Map(),
      commonDir: join(scratch, "no-such-repository"),
      checkpoint: () => (arrived ? stop : undefined),
    });
    setImmediate(() => {
      arrived = true;
    });
    const deep = Array.from({ length: 60 }, () => "a").join("/");
    await expect(ignore.check(deep, true)).rejects.toBeInstanceOf(Stopped);
  });

  test("a checkpoint that refuses stops the weighing of a long rule list", async () => {
    const { checkpoint, arm } = limited();
    const ignore = ignoreOf(rules(""), checkpoint);
    expect(await ignore.check("warm", false)).toEqual({
      ok: true,
      ignored: false,
    });
    arm(5);
    await expect(ignore.check("x", false)).rejects.toBeInstanceOf(Stopped);
  });
});
