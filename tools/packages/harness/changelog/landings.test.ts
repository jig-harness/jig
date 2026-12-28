import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { landings } from "../../../../plugin/shared/changelog/notes-dir.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import {
  cleanEnv,
  COMMON_CHANGELOG,
  git,
  jigYaml,
  KEEP_CHANGELOG,
  repository,
  temporary,
  write,
} from "./scratch.ts";

const NOTE = "---\nrelease: patch\n---\n\n### Fixed\n\n- A shared note.\n";
const noteWith = (s: string) =>
  `---\nrelease: patch\n---\n\n### Fixed\n\n- ${s}\n`;
const credit = (s: string, pr: number) =>
  `- ${s} ([#${pr}](https://github.com/o/r/pull/${pr})) (Alex Author)`;
const commitAll = (root: string, msg: string) => {
  git(root, "add", "--all");
  git(root, "commit", "-q", "-m", msg);
  return git(root, "rev-parse", "HEAD").trim();
};

function commitRaw(
  root: string,
  parent: string,
  name: Buffer,
  blob: string,
  msg: string,
) {
  const mk = (input: Buffer) => {
    const r = spawnSync("git", ["-C", root, "mktree", "-z"], {
      env: cleanEnv(),
      input,
    });
    expectSpawnExit({ ...r, exitCode: r.status }, 0);
    return r.stdout.trim();
  };
  const sub = mk(
    Buffer.concat([
      Buffer.from(git(root, "ls-tree", "-z", `${parent}:changes`), "utf8"),
      Buffer.from(`100644 blob ${blob}\t`),
      name,
      Buffer.from("\0"),
    ]),
  );
  const old = git(root, "rev-parse", `${parent}:changes`).trim();
  const top = mk(
    Buffer.from(git(root, "ls-tree", "-z", parent).replace(old, sub), "utf8"),
  );
  return git(root, "commit-tree", top, "-p", parent, "-m", msg).trim();
}

describe("the commit that landed each note", () => {
  test("tracks renames, re-additions, first-parent merges, subfolders and empty lists", () => {
    const root = repository({ "changes/first.md": NOTE });
    const first = git(root, "rev-parse", "HEAD").trim();
    git(root, "mv", "changes/first.md", "changes/second.md");
    const second = commitAll(root, "swap");
    expect(landings(root, ["changes/second.md", "changes/other.md"])).toEqual(
      new Map([
        ["changes/second.md", second],
        ["changes/other.md", null],
      ]),
    );
    expect(landings(root, ["changes/second.md"])).toEqual(
      new Map([["changes/second.md", second]]),
    );
    write(root, "changes/first.md", NOTE);
    const again = commitAll(root, "again");
    expect(again).not.toBe(first);
    expect(
      landings(root, ["changes/first.md", "changes/second.md"]).get(
        "changes/first.md",
      ),
    ).toBe(again);

    git(root, "switch", "-q", "-c", "topic");
    write(root, "app/changes/a.md", NOTE);
    write(root, "app/notes/b.md", "Another folder.\n");
    const own = commitAll(root, "own");
    git(root, "switch", "-q", "-");
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "topic");
    const merge = git(root, "rev-parse", "HEAD").trim();
    expect(merge).not.toBe(own);
    write(root, "app/changes/uncommitted.md", NOTE);
    expect(
      landings(join(root, "app"), [
        "changes/a.md",
        "notes/b.md",
        "changes/uncommitted.md",
      ]),
    ).toEqual(
      new Map([
        ["changes/a.md", merge],
        ["notes/b.md", merge],
        ["changes/uncommitted.md", null],
      ]),
    );
    expect(landings(root, [])).toEqual(new Map());
  });

  test.skipIf(
    skipsOnWindows("file-system", "Windows forbids line breaks in file names"),
  )(
    "skips odd log entries without disturbing plain names before or after them",
    () => {
      const root = repository({ "changes/older.md": NOTE });
      const older = git(root, "rev-parse", "HEAD").trim();
      write(root, "changes/bad\nname.md", NOTE);
      write(root, "changes/same.md", NOTE);
      const same = commitAll(root, "odd and plain");
      const blob = git(root, "rev-parse", `${same}:changes/same.md`).trim();
      const raw = commitRaw(
        root,
        same,
        Buffer.from("raw-\xff.md", "latin1"),
        blob,
        "raw",
      );
      git(root, "reset", "--hard", "-q", raw);
      write(root, "changes/\nlead.md", NOTE);
      write(root, "changes/newer.md", NOTE);
      const newer = commitAll(root, "leading newline and plain");
      expect(
        landings(root, [
          "changes/older.md",
          "changes/same.md",
          "changes/newer.md",
        ]),
      ).toEqual(
        new Map([
          ["changes/older.md", older],
          ["changes/same.md", same],
          ["changes/newer.md", newer],
        ]),
      );
    },
  );
});

const VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

function gitSubcommand(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

describe.skipIf(
  skipsOnWindows("git-bash", "the git-counting shim is a POSIX shell script"),
)("the git processes", () => {
  function gitCallsOf(
    args: string[],
    options: { precompose?: boolean; failBulk?: "exit" | "signal" } = {},
  ) {
    const bin = temporary("git-shim-");
    const callsFile = join(bin, "calls");
    const realGit = unshimmedGit();
    const bulkFail =
      options.failBulk === "exit"
        ? "exit 128"
        : options.failBulk === "signal"
          ? "kill -TERM $$"
          : "";
    const onBulk = bulkFail
      ? `bulk=0\nfor a in "$@"; do [ "$a" = "--name-only" ] && bulk=$((bulk + 1)); [ "$a" = "--diff-filter=A" ] && bulk=$((bulk + 1)); done\n[ "$bulk" -eq 2 ] && ${bulkFail}\n`
      : "";
    const runGit = options.precompose
      ? `exec '${process.execPath}' -e 'process.exit(Bun.spawnSync([${JSON.stringify(realGit)}, ...process.argv.slice(1).map((a) => a.normalize("NFC"))], { stdio: ["inherit", "inherit", "inherit"] }).exitCode);' -- "$@"`
      : `exec '${realGit}' "$@"`;
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf 'CALL\\0' >> '${callsFile}'\nfor a in "$@"; do printf 'A%s\\0' "$a" >> '${callsFile}'; done\n${onBulk}${runGit}\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const result = Bun.spawnSync([process.execPath, ...args], {
      env: cleanEnv({ PATH: `${bin}:${process.env.PATH}` }),
    });
    expectSpawnExit(result, 0);
    const calls: string[][] = [];
    for (const token of readFileSync(callsFile, "utf8").split("\0")) {
      if (token === "CALL") calls.push([]);
      else if (token.startsWith("A")) calls.at(-1)?.push(token.slice(1));
    }
    return { out: result.stdout.toString(), calls };
  }
  const logCalls = (calls: string[][]) =>
    calls.filter((a) => gitSubcommand(a) === "log");
  const repoFile = (p: string) => resolve(import.meta.dir, "../../../..", p);
  const notesOf = (n: number) =>
    Array.from({ length: n }, (_, i) => `changes/n${i}.md`);
  const creditedRepo = (extra = "") => {
    const root = repository({
      "CHANGELOG.md": COMMON_CHANGELOG,
      "package.json": `{"version": "1.2.0"}\n`,
      ".config/jig.yaml": jigYaml(
        `  file: CHANGELOG.md\n  format: common-changelog${extra}`,
      ),
    });
    git(root, "remote", "add", "origin", "https://github.com/o/r.git");
    return root;
  };
  const runRelease = (
    root: string,
    options: { precompose?: boolean; failBulk?: "exit" | "signal" } = {},
  ) =>
    gitCallsOf(
      [
        repoFile("packages/harness/src/skills/changelog/release.ts"),
        "--root",
        root,
        "--date",
        "2026-02-03",
      ],
      options,
    );

  type OddCase = {
    name: string;
    oddPath: string;
    commitPath?: string;
    notesDir?: string;
    precompose?: boolean;
    forbid?: string;
    afterCommit?: (root: string, pr41: string) => void;
    afterPlain?: (root: string) => void;
  };

  const ODD_CASES: OddCase[] = [
    {
      name: "folder line break",
      notesDir: "\\nchanges",
      oddPath: "\nchanges/a.md",
      afterCommit: (r) => {
        write(r, "\nchanges/b.md", noteWith("Second odd note."));
        commitAll(r, "second folder newline (#41)");
      },
    },
    { name: "file line break", oddPath: "changes/line\nbreak.md" },
    {
      name: "raw byte beside U+FFFD",
      oddPath: "changes/utf8-\ufffd.md",
      forbid: "pull/42",
      afterCommit: (r, pr41) => {
        const blob = git(r, "rev-parse", `${pr41}:changes/p1.md`).trim();
        const pr42 = commitRaw(
          r,
          pr41,
          Buffer.from("utf8-\xff.md", "latin1"),
          blob,
          "raw (#42)",
        );
        const drop = git(
          r,
          "commit-tree",
          `${pr41}^{tree}`,
          "-p",
          pr42,
          "-m",
          "drop",
        ).trim();
        git(r, "reset", "--hard", "-q", drop);
      },
    },
    {
      name: "NFC accent (precomposeunicode)",
      oddPath: "changes/caf\u00e9.md",
      precompose: true,
    },
    {
      name: "NFD accent on disk (precomposeunicode)",
      oddPath: "changes/cafe\u0301.md",
      commitPath: "changes/caf\u00e9.md",
      precompose: true,
      afterPlain: (r) => {
        rmSync(join(r, "changes/caf\u00e9.md"));
        write(r, "changes/cafe\u0301.md", noteWith("Odd note."));
      },
    },
    { name: "colon", oddPath: "changes/a:b.md" },
    { name: "star", oddPath: "changes/a*b.md" },
    { name: "space", oddPath: "changes/a b.md" },
  ];

  test.each(ODD_CASES)(
    "uses per-path git log for odd name ($name) and one shared call for plain names",
    (row) => {
      const root = creditedRepo(
        row.notesDir ? `\n  notes_dir: "${row.notesDir}"` : "",
      );
      if (row.precompose) git(root, "config", "core.precomposeunicode", "true");
      const hasPlain = !row.notesDir;
      if (hasPlain) {
        write(root, "changes/p1.md", noteWith("Plain one."));
        commitAll(root, "plain one (#10)");
      }
      write(root, row.commitPath ?? row.oddPath, noteWith("Odd note."));
      const pr41 = commitAll(root, "odd note (#41)");
      row.afterCommit?.(root, pr41);
      if (hasPlain) {
        write(root, "changes/p2.md", noteWith("Plain two."));
        commitAll(root, "plain two (#11)");
      }
      row.afterPlain?.(root);
      const { calls } = runRelease(
        root,
        row.precompose ? { precompose: true } : {},
      );
      const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      expect(written).toContain(credit("Odd note.", 41));
      if (row.notesDir)
        expect(written).toContain(credit("Second odd note.", 41));
      if (hasPlain) {
        expect(written).toContain(credit("Plain one.", 10));
        expect(written).toContain(credit("Plain two.", 11));
      }
      if (row.forbid) expect(written).not.toContain(row.forbid);
      const lookups = logCalls(calls).filter((a) =>
        a.includes("--diff-filter=A"),
      );
      const perPath = lookups.filter(
        (a) => a.includes("-1") && !a.includes("--name-only"),
      );
      const bulk = lookups.filter((a) => a.includes("--name-only"));
      expect(perPath.map((a) => a.at(-1)).sort()).toEqual(
        (row.notesDir
          ? ["\nchanges/a.md", "\nchanges/b.md"]
          : [row.oddPath]
        ).sort(),
      );
      expect(bulk).toHaveLength(hasPlain ? 1 : 0);
    },
  );

  test("run git log once for check and once plus two per note for a credited release", () => {
    const checkRoot = repository({
      "CHANGELOG.md": KEEP_CHANGELOG,
      "package.json": `{"version": "1.2.0"}\n`,
      ".config/jig.yaml": jigYaml("  file: CHANGELOG.md"),
      ...Object.fromEntries(notesOf(12).map((name) => [name, NOTE])),
    });
    git(checkRoot, "switch", "-q", "-c", "topic");
    write(checkRoot, "README.md", "branch change\n");
    commitAll(checkRoot, "branch change");
    const checkRun = gitCallsOf([
      repoFile("packages/harness/src/skills/changelog/check.ts"),
      "--root",
      checkRoot,
      "--base",
      "main",
    ]);
    expect(checkRun.out).toContain("change notes: OK");
    expect(checkRun.out).not.toContain("skipped");
    expect(logCalls(checkRun.calls)).toHaveLength(1);

    const releaseLogs = (count: number) => {
      const root = creditedRepo();
      for (const [i, name] of notesOf(count).entries()) {
        write(root, name, NOTE);
        commitAll(root, `note ${i} (#${i + 1})`);
      }
      const run = runRelease(root);
      expect(run.out).toContain("1.2.1");
      const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      for (let i = 1; i <= count; i++) expect(written).toContain(`pull/${i})`);
      return logCalls(run.calls).length;
    };
    expect(releaseLogs(2)).toBe(5);
    expect(releaseLogs(5)).toBe(11);
  });

  test("falls back per path for a plain note whose path once named a folder", () => {
    const root = creditedRepo();
    write(root, "changes/alpha.md", noteWith("Alpha note."));
    commitAll(root, "alpha (#10)");
    write(root, "changes/beta.md/odd\nname.md", noteWith("Historical odd."));
    commitAll(root, "folder (#50)");
    rmSync(join(root, "changes/beta.md"), { recursive: true });
    commitAll(root, "drop folder");
    write(root, "changes/beta.md", noteWith("Beta note."));

    const { calls } = runRelease(root);
    const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(written).toContain(credit("Alpha note.", 10));
    expect(written).toContain(credit("Beta note.", 50));

    const lookups = logCalls(calls).filter((a) =>
      a.includes("--diff-filter=A"),
    );
    const perPath = lookups.filter(
      (a) => a.includes("-1") && !a.includes("--name-only"),
    );
    const bulk = lookups.filter((a) => a.includes("--name-only"));
    expect(bulk).toHaveLength(1);
    expect(perPath.map((a) => a.at(-1))).toEqual(["changes/beta.md"]);
  });

  test.each(["exit", "signal"] as const)(
    "falls back per path for every plain note when the batched git log fails (%s)",
    (failBulk) => {
      const root = creditedRepo();
      write(root, "changes/first.md", noteWith("First note."));
      commitAll(root, "first (#70)");
      write(root, "changes/second.md", noteWith("Second note."));
      commitAll(root, "second (#71)");

      const { calls } = runRelease(root, { failBulk });
      const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      expect(written).toContain(credit("First note.", 70));
      expect(written).toContain(credit("Second note.", 71));

      const lookups = logCalls(calls).filter((a) =>
        a.includes("--diff-filter=A"),
      );
      const perPath = lookups.filter(
        (a) => a.includes("-1") && !a.includes("--name-only"),
      );
      const bulk = lookups.filter((a) => a.includes("--name-only"));
      expect(bulk).toHaveLength(1);
      expect(perPath.map((a) => a.at(-1)).sort()).toEqual([
        "changes/first.md",
        "changes/second.md",
      ]);
    },
  );

  test("adds only one per-path git log for an uncommitted note among many", () => {
    const root = repository({
      "CHANGELOG.md": KEEP_CHANGELOG,
      "package.json": `{"version": "1.2.0"}\n`,
      ".config/jig.yaml": jigYaml("  file: CHANGELOG.md"),
      ...Object.fromEntries(notesOf(12).map((name) => [name, NOTE])),
    });
    git(root, "switch", "-q", "-c", "topic");
    write(root, "README.md", "branch change\n");
    commitAll(root, "branch change");
    const checkArgs = [
      repoFile("packages/harness/src/skills/changelog/check.ts"),
      "--root",
      root,
      "--base",
      "main",
    ];
    const committedOnly = gitCallsOf(checkArgs);
    expect(logCalls(committedOnly.calls)).toHaveLength(1);

    write(root, "changes/uncommitted.md", NOTE);
    const withUncommitted = gitCallsOf(checkArgs);
    expect(withUncommitted.out).toContain("change notes: OK");
    expect(withUncommitted.out).not.toContain("skipped");
    const logs = logCalls(withUncommitted.calls);
    expect(logs).toHaveLength(2);
    expect(logs.filter((a) => a.includes("--name-only"))).toHaveLength(1);
    expect(
      logs
        .filter((a) => a.includes("-1") && !a.includes("--name-only"))
        .map((a) => a.at(-1)),
    ).toEqual(["changes/uncommitted.md"]);
    expect(logs.length - logCalls(committedOnly.calls).length).toBe(1);
  });
});
