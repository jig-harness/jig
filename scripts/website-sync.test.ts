import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  LEAKY_GIT_ENV,
  spawnSync,
} from "../plugin/shared/guarded-git-spawn.ts";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import type { Catalog } from "./change-areas.ts";
import {
  NotAncestor,
  NotOnMain,
  RECORD,
  advance,
  formatPlan,
  kindOf,
  parseLog,
  plan,
} from "./website-sync.ts";

const safeEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !(LEAKY_GIT_ENV as readonly string[]).includes(key.toUpperCase()),
  ),
);
const temp = mkdtempSync(join(tmpdir(), "jig-website-sync-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

function area(paths: string[], category: string, impliedBy: string[] = []) {
  return {
    title: "An area",
    category,
    paths,
    workspace: [],
    impliedBy,
    deployTier: "none",
  };
}

const catalog: Catalog = {
  website: area(["site/**"], "docs", ["docs", "skills", "toolchain"]),
  docs: area(["*.md", "changes/**"], "docs"),
  skills: area(["skills/**"], "skill", ["notes"]),
  notes: area(["notes/**"], "docs"),
  toolchain: area(["package.json", "bun.lock", ".config/**"], "infra", [
    "shared",
  ]),
  shared: area(["lib/**"], "tooling"),
  gates: area(["scripts/**"], "tooling"),
};

const CATALOG_YAML = `areas:
${Object.entries(catalog)
  .map(
    ([id, a]) => `  ${id}:
    title: "${a.title}"
    category: ${a.category}
    paths: ${JSON.stringify(a.paths)}
    workspace: []
    impliedBy: ${JSON.stringify(a.impliedBy)}
    deployTier: none`,
  )
  .join("\n")}
`;

function scratch(name: string) {
  const root = join(temp, name);
  mkdirSync(root);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", root, ...args], {
      env: {
        ...safeEnv,
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    });
    if (result.status !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  const commit = (subject: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    git("add", "-A");
    git(
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--no-verify",
      "-m",
      subject,
    );
    // origin/main follows the local main, as a fetch would.
    git("update-ref", "refs/remotes/origin/main", "refs/heads/main");
    return git("rev-parse", "HEAD");
  };
  const base = commit("start", {
    ".config/change-areas.yaml": CATALOG_YAML,
    "README.md": "one\n",
  });
  // The record stays out of the scratch commits, so each counts only its own files.
  writeFileSync(join(root, ".git/info/exclude"), `${RECORD}\n`);
  mkdirSync(dirname(join(root, RECORD)), { recursive: true });
  writeFileSync(join(root, RECORD), `commit: ${base}\ndate: "2026-01-01"\n`);
  return { root, git, commit, base };
}

test("a commit's kind follows the areas the site is implied by", () => {
  expect(kindOf(["docs"], catalog)).toBe("content");
  expect(kindOf(["skills", "gates"], catalog)).toBe("content");
  // A content area outranks the site's own files in the same commit.
  expect(kindOf(["website", "docs"], catalog)).toBe("content");
  expect(kindOf(["toolchain"], catalog)).toBe("build");
  expect(kindOf(["website"], catalog)).toBe("site");
  expect(kindOf(["gates"], catalog)).toBe("outside");
  expect(kindOf([], catalog)).toBe("outside");
});

test("an area that reaches the site through another area counts, as resolveAreas follows it", () => {
  expect(kindOf(["shared"], catalog)).toBe("build");
  expect(kindOf(["notes"], catalog)).toBe("content");
});

const A = "a".repeat(40);
const B = "b".repeat(40);

test("lockfiles, fixtures, vendored and binary files are listed but not counted", () => {
  // git log -z: NUL after every field, one newline before the first stat.
  const log = [
    A,
    "2026-01-02",
    "docs: one\tsubject with a tab",
    "\n3\t1\tREADME.md",
    "900\t0\tbun.lock",
    "50\t0\tscripts/fixtures/big.json",
    "70\t0\tlib/vendor/x.mjs",
    "-\t-\tlogo.png",
    B,
    "2026-01-03",
    "chore: empty",
    "",
  ].join("\0");
  expect(parseLog(log)).toEqual([
    {
      sha: A,
      date: "2026-01-02",
      subject: "docs: one\tsubject with a tab",
      lines: 4,
      paths: [
        "README.md",
        "bun.lock",
        "scripts/fixtures/big.json",
        "lib/vendor/x.mjs",
        "logo.png",
      ],
    },
    {
      sha: B,
      date: "2026-01-03",
      subject: "chore: empty",
      lines: 0,
      paths: [],
    },
  ]);
});

test("a subject shaped like a stat and paths with tabs, newlines and quotes come through as written", () => {
  const log = [
    A,
    "2026-01-02",
    "1\t2\tnot-a-path",
    "\n1\t0\ta\tb.md",
    "2\t0\tline\nbreak.md",
    '1\t1\tq"uote\\.md',
    "",
  ].join("\0");
  const [commit] = parseLog(log);
  expect(commit?.subject).toBe("1\t2\tnot-a-path");
  expect(commit?.paths).toEqual(["a\tb.md", "line\nbreak.md", 'q"uote\\.md']);
  expect(commit?.lines).toBe(5);
});

test("malformed log output is an error, never a short list", () => {
  expect(() => parseLog(`${A}\0not-a-date\0s\0`)).toThrow("commit header");
  expect(() => parseLog(`${A}\x002026-01-02\0`)).toThrow("commit header");
  expect(() => parseLog(`${A}\x002026-01-02\0s\0\njunk\0`)).toThrow("stat");
});

test("the plan lists the commits after the record, oldest first, with kind and size", () => {
  const { root, commit } = scratch("plan");
  commit("docs: a new paragraph (#1)", { "README.md": "one\ntwo\n" });
  commit("chore: a gate", { "scripts/gate.ts": "x\n".repeat(30) });
  commit("feat(website): a page", { "site/page.astro": "p\n" });
  const tip = commit("chore: bump a dependency", { "package.json": "{}\n" });
  const p = plan(root, "main", 20);
  expect(p.toCommit).toBe(tip);
  expect(p.baseDate).toBe("2026-01-01");
  expect(
    p.commits.map((c) => [c.subject, c.kind, c.lines, c.oversized, c.areas]),
  ).toEqual([
    ["docs: a new paragraph (#1)", "content", 1, false, ["docs"]],
    ["chore: a gate", "outside", 30, true, ["gates"]],
    ["feat(website): a page", "site", 1, false, ["website"]],
    ["chore: bump a dependency", "build", 1, false, ["toolchain"]],
  ]);
  const text = formatPlan(p);
  expect(text).toContain("4 commit(s) after");
  expect(text).toContain("(checked 2026-01-01)");
  expect(text).toContain("[OVERSIZED]");
  expect(text).toContain("1 commit(s) over 20 counted lines");
});

test("a path with a tab keeps its area in a real repository", () => {
  const { root, git } = scratch("odd-paths");
  // Staged straight into the index: Windows allows neither a tab nor a
  // double quote in a file name, while git stores and quotes both, once
  // core.protectNTFS lets it take a name Windows could not check out.
  writeFileSync(join(root, "content"), "x\n");
  const blob = git("hash-object", "-w", "content");
  rmSync(join(root, "content"));
  for (const path of ["a\tb.md", 'q"uote.md'])
    git(
      "-c",
      "core.protectNTFS=false",
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${path}`,
    );
  git(
    "-c",
    "core.protectNTFS=false",
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--no-verify",
    "-m",
    "docs: odd names",
  );
  git("update-ref", "refs/remotes/origin/main", "refs/heads/main");
  const [c] = plan(root, "main").commits;
  expect(c?.areas).toEqual(["docs"]);
  expect(c?.kind).toBe("content");
  expect(c?.lines).toBe(2);
});

test("nothing new is an empty plan", () => {
  const { root } = scratch("empty");
  expect(plan(root, "main").commits).toEqual([]);
});

test("advance records a descendant and refuses anything else", () => {
  const { root, git, commit, base } = scratch("advance");
  const next = commit("docs: more (#2)", { "README.md": "three\n" });
  expect(advance(root, "main", "2026-02-02")).toBe(next);
  expect(plan(root, "main")).toMatchObject({
    base: next,
    baseDate: "2026-02-02",
  });
  expect(readFileSync(join(root, RECORD), "utf8")).toStartWith("# ");
  expect(plan(root, "main").commits).toEqual([]);
  // Back to a commit before the record: not a descendant.
  expect(() => advance(root, base, "2026-02-03")).toThrow(NotAncestor);
  // A commit of main before the record: not a descendant.
  expect(() => plan(root, base)).toThrow(NotAncestor);
  // A branch descending from the record is not main: neither planned nor recorded.
  git("checkout", "-q", "-b", "side", next);
  const side = commit("docs: elsewhere", { "README.md": "side\n" });
  expect(() => plan(root, "side")).toThrow(NotOnMain);
  expect(() => advance(root, side, "2026-02-03")).toThrow(NotOnMain);
  expect(plan(root, "main").base).toBe(next);
});

test("the record rejects collection keys before coercing them", () => {
  const { root, base } = scratch("collection-key");
  assertCliRefuses(
    root,
    base,
    `? [commit]\n: ${base}\ndate: "2026-01-01"\n`,
    2,
    /non-scalar mapping keys/,
  );
});

test("planning uses a controlled UTC date and rejects a future target", () => {
  const { root, commit } = scratch("utc-and-future");
  const next = commit("docs: later", { "README.md": "two\n" });
  expect(plan(root, "main", 5000, "2026-01-02").toCommit).toBe(next);
  expect(() => plan(root, "main", 5000, "2025-12-31")).toThrow(
    /later than today/,
  );
});

test("a record naming a commit off main is refused", () => {
  const { root, git, commit, base } = scratch("off-main");
  git("checkout", "-q", "-b", "side", base);
  const side = commit("docs: elsewhere", { "README.md": "side\n" });
  git("checkout", "-q", "main");
  commit("docs: on main", { "README.md": "main\n" });
  assertCliRefuses(
    root,
    "main",
    `commit: ${side}\ndate: "2026-01-01"\n`,
    1,
    /commit.*first-parent/,
  );
});

test("a record merged into main as a second parent is refused when advancing too", () => {
  const { root, git, commit, base } = scratch("second-parent");
  git("checkout", "-q", "-b", "side", base);
  const side = commit("docs: elsewhere", { "SIDE.md": "side\n" });
  git("checkout", "-q", "main");
  commit("docs: on main", { "README.md": "main\n" });
  git(
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "merge",
    "-q",
    "--no-ff",
    "--no-edit",
    "side",
  );
  git("update-ref", "refs/remotes/origin/main", "refs/heads/main");
  writeFileSync(join(root, RECORD), `commit: ${side}\ndate: "2026-01-01"\n`);
  expect(() => advance(root, "main", "2026-02-02")).toThrow(NotOnMain);
  expect(readFileSync(join(root, RECORD), "utf8")).toContain(side);
});

test("a commit that changed the record and the site is an earlier update", () => {
  const { root, git, commit } = scratch("update");
  writeFileSync(join(root, ".git/info/exclude"), "");
  const record = readFileSync(join(root, RECORD), "utf8");
  commit("chore(website): site checked", {
    [RECORD]: record,
    "site/page.astro": "p\n",
  });
  git("update-ref", "refs/remotes/origin/main", "refs/heads/main");
  expect(plan(root, "main").commits.map((c) => c.kind)).toEqual(["update"]);
});

test("a record change bundled with content stays content", () => {
  const { root, git, commit } = scratch("update-mixed");
  writeFileSync(join(root, ".git/info/exclude"), "");
  const record = readFileSync(join(root, RECORD), "utf8");
  commit("chore(website): record and a module", {
    [RECORD]: record,
    "README.md": "a changed fact\n",
  });
  git("update-ref", "refs/remotes/origin/main", "refs/heads/main");
  expect(plan(root, "main").commits.map((c) => c.kind)).toEqual(["content"]);
});

test("a catalog without the site area is an error, never an empty review", () => {
  const { root, commit } = scratch("no-site-area");
  commit("chore: drop the site area", {
    ".config/change-areas.yaml": CATALOG_YAML.replace(
      /^ {2}website:[\s\S]*?(?=^ {2}docs:)/m,
      "",
    ),
  });
  expect(() => plan(root, "main")).toThrow("no `website` area");
});

test("planning reads a commit range whose git log exceeds the default 1 MiB spawnSync buffer", () => {
  const { root, git } = scratch("large-log");
  // 16 commits with an 80 KiB subject each push git log past the 1 MiB default
  // spawnSync maxBuffer without creating thousands of files or exceeding OS argv limits.
  const msgPath = join(root, ".git", "large-subject.txt");
  const subject = `docs: ${"x".repeat(80 * 1024)}`;
  writeFileSync(msgPath, `${subject}\n`);
  const count = 16;
  for (let i = 0; i < count; i++) {
    writeFileSync(join(root, "README.md"), `rev ${i}\n`);
    git("add", "README.md");
    git(
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--no-verify",
      "-F",
      msgPath,
    );
  }
  git("update-ref", "refs/remotes/origin/main", "refs/heads/main");
  const result = plan(root, "main");
  expect(result.commits).toHaveLength(count);
  expect(result.commits.every((c) => c.kind === "content")).toBe(true);
});

test.each([
  {
    name: "buffer error despite a successful exit",
    command: "log",
    result: { status: 0, error: "spawnSync git ENOBUFS" },
    detail: "spawnSync git ENOBUFS",
  },
  {
    name: "buffer error alongside an ancestry result",
    command: "merge-base",
    result: {
      status: 1,
      error: "spawnSync git ENOBUFS",
      stderr: " diagnostic\n",
    },
    detail: "spawnSync git ENOBUFS; diagnostic",
  },
  {
    name: "signal without stderr",
    command: "log",
    result: { status: null, signal: "SIGTERM" },
    detail: "SIGTERM",
  },
  {
    name: "nonzero exit without stderr",
    command: "merge-base",
    result: { status: 42, stderr: " \n" },
    detail: "exit 42",
  },
])("listing reports a Git $name", ({ name, command, result, detail }) => {
  const { root } = scratch(name);
  // Keep the mock in a subprocess so other tests retain the real Git runner.
  const source = `
    import { mock } from "bun:test";
    import { cli } from ${JSON.stringify(join(import.meta.dir, "../lib/cli.ts"))};
    import * as git from ${JSON.stringify(join(import.meta.dir, "../plugin/shared/guarded-git-spawn.ts"))};
    const { spawnSync } = git;
    const { error, ...result } = ${JSON.stringify(result)};
    mock.module(${JSON.stringify(join(import.meta.dir, "../plugin/shared/guarded-git-spawn.ts"))}, () => ({
      ...git,
      spawnSync: (program, args, options) => args[2] === ${JSON.stringify(command)}
        ? { stdout: "", stderr: "", signal: null, ...result, error: error && new Error(error) }
        : spawnSync(program, args, options),
    }));
    const { main } = await import(${JSON.stringify(join(import.meta.dir, "website-sync.ts"))});
    cli(() => main(${JSON.stringify(root)}, []));
  `;
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", source],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(child, 2);
  const stderr = child.stderr.toString().trimEnd();
  expect(stderr).toStartWith(`git ${command} `);
  expect(stderr).toEndWith(` failed: ${detail}`);
  expect(child.stdout.toString()).toBe("");
});

test("a missing or malformed record is an error, never an empty plan", () => {
  const { root } = scratch("malformed");
  writeFileSync(join(root, RECORD), 'date: "2026-01-01"\n');
  expect(() => plan(root, "main")).toThrow("commit is required");
  assertCliRefuses(root, "main", "commit: abc123\n", 2, /commit.*40-character/);
  rmSync(join(root, RECORD));
  expect(() => plan(root, "main")).toThrow();
});

test.each([
  ["missing date", "", /date.*required/, 2],
  ["malformed date", 'date: "2026-1-01"\n', /date.*YYYY-MM-DD/, 2],
  ["impossible date", 'date: "2026-02-30"\n', /date.*YYYY-MM-DD/, 2],
  ["extra key", 'date: "2026-01-01"\nextra: true\n', /unexpected.*extra/, 2],
  ["future date", 'date: "9999-01-01"\n', /date.*later than today/, 1],
  [
    "date before commit",
    'date: "2025-12-31"\n',
    /date.*earlier than.*commit/,
    1,
  ],
] as const)(
  "listing and advancing refuse a record with %s",
  (name, fields, rule, code) => {
    const { root, base } = scratch(name);
    assertCliRefuses(root, base, `commit: ${base}\n${fields}`, code, rule);
  },
);

function assertCliRefuses(
  root: string,
  target: string,
  bytes: string,
  code: number,
  rule: RegExp,
): void {
  const path = join(root, RECORD);
  writeFileSync(path, bytes);
  for (const args of [[], ["--advance", target]]) {
    const source = `
      import { cli } from ${JSON.stringify(join(import.meta.dir, "../lib/cli.ts"))};
      import { main } from ${JSON.stringify(join(import.meta.dir, "website-sync.ts"))};
      cli(() => main(${JSON.stringify(root)}, ${JSON.stringify(args)}));
    `;
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", source],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, code);
    const stderr = result.stderr.toString();
    expect(stderr).toContain(RECORD);
    expect(stderr).toMatch(rule);
    expect(result.stdout.toString()).toBe("");
    expect(readFileSync(path, "utf8")).toBe(bytes);
  }
}
