import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { release } from "../../../../packages/harness/src/skills/changelog/release.ts";
import { loadResolved } from "../../../../plugin/shared/changelog/config.ts";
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

const NOTE =
  "---\nrelease: patch\n---\n\n### Fixed\n\n- A line that both notes hold.\n";

function commitAll(root: string, subject: string): string {
  git(root, "add", "--all");
  git(root, "commit", "-q", "-m", subject);
  return git(root, "rev-parse", "HEAD").trim();
}

function oldLandings(
  root: string,
  paths: string[],
): Map<string, string | null> {
  return new Map(
    paths.map((path) => [
      path,
      git(
        root,
        "log",
        "--first-parent",
        "--diff-filter=A",
        "-1",
        "--format=%H",
        "HEAD",
        "--",
        path,
      ).trim() || null,
    ]),
  );
}

describe("the commit that landed each note", () => {
  test("is the last one that added it, also in the commit that removed a similar note", () => {
    const root = repository({ "changes/first.md": NOTE });
    const first = git(root, "rev-parse", "HEAD").trim();
    // Git would read this as a rename of first.md, not as an addition.
    git(root, "mv", "changes/first.md", "changes/second.md");
    const second = commitAll(root, "swap");
    expect(landings(root, ["changes/second.md", "changes/other.md"])).toEqual(
      new Map([
        ["changes/second.md", second],
        ["changes/other.md", null],
      ]),
    );
    // A name used again after a release counts from its new commit.
    write(root, "changes/first.md", NOTE);
    const again = commitAll(root, "again");
    expect(again).not.toBe(first);
    expect(
      landings(root, ["changes/first.md", "changes/second.md"]).get(
        "changes/first.md",
      ),
    ).toBe(again);
  });

  test("is the merge on the first-parent line, not the branch's own commit", () => {
    const root = repository({ "README.md": "base\n" });
    git(root, "switch", "-q", "-c", "topic");
    write(root, "changes/a.md", NOTE);
    write(root, "notes/b.md", "Another folder.\n");
    const own = commitAll(root, "own");
    git(root, "switch", "-q", "-");
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "topic");
    const merge = git(root, "rev-parse", "HEAD").trim();
    expect(merge).not.toBe(own);
    write(root, "changes/uncommitted.md", NOTE);
    expect(
      landings(root, ["changes/a.md", "notes/b.md", "changes/uncommitted.md"]),
    ).toEqual(
      new Map([
        ["changes/a.md", merge],
        ["notes/b.md", merge],
        ["changes/uncommitted.md", null],
      ]),
    );
    // One path alone gets the same answer.
    expect(landings(root, ["changes/a.md"]).get("changes/a.md")).toBe(merge);
    expect(landings(root, [])).toEqual(new Map());
  });

  test("is found when the notes' root is a folder of the repository", () => {
    const top = repository({
      "app/changes/a.md": NOTE,
      "app/changes/b.md": NOTE,
      "changes/a.md": NOTE,
    });
    const commit = git(top, "rev-parse", "HEAD").trim();
    expect(
      landings(join(top, "app"), ["changes/a.md", "changes/b.md"]),
    ).toEqual(
      new Map([
        ["changes/a.md", commit],
        ["changes/b.md", commit],
      ]),
    );
  });

  test.skipIf(
    skipsOnWindows(
      "file-system",
      "Windows forbids line breaks in file and folder names",
    ),
  )(
    "keeps pull-request links for every note when notes_dir begins with a line break",
    async () => {
      const root = repository({
        "CHANGELOG.md": COMMON_CHANGELOG,
        "package.json": `{"version": "1.2.0"}\n`,
        ".config/jig.yaml": jigYaml(
          '  file: CHANGELOG.md\n  format: common-changelog\n  notes_dir: "\\nchanges"',
        ),
      });
      git(root, "remote", "add", "origin", "https://github.com/o/r.git");
      write(
        root,
        "\nchanges/a.md",
        "---\nrelease: patch\n---\n\n### Fixed\n\n- First note.\n",
      );
      write(
        root,
        "\nchanges/b.md",
        "---\nrelease: patch\n---\n\n### Fixed\n\n- Second note.\n",
      );
      commitAll(root, "two notes (#42)");
      const resolved = loadResolved(root);
      if (resolved === null) throw new Error("expected resolved config");
      await release({ ...resolved, date: "2026-02-03" });
      const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      expect(written).toContain(
        "- First note. ([#42](https://github.com/o/r/pull/42)) (Alex Author)",
      );
      expect(written).toContain(
        "- Second note. ([#42](https://github.com/o/r/pull/42)) (Alex Author)",
      );
    },
  );

  test.skipIf(
    skipsOnWindows(
      "file-system",
      "Windows forbids line breaks in file and folder names",
    ),
  )(
    "matches the per-path lookup for names with line breaks at the start, middle and end",
    () => {
      const root = repository({ "README.md": "base\n" });
      const firstBatch = [
        "\nchanges/a.md",
        "\nchanges/b.md",
        "\nchanges/\nstart.md",
        "\n\nchanges/double.md",
        "changes/\nlead.md",
      ];
      for (const path of firstBatch) write(root, path, NOTE);
      commitAll(root, "leading newlines (#10)");

      const secondBatch = [
        "changes/mid\nname.md",
        "mid\nchanges/x.md",
        "changes/end.md\n",
        "endchanges\n/y.md",
        "\nplain.md",
        "mid\nplain.md",
        "endplain.md\n",
      ];
      for (const path of secondBatch) write(root, path, NOTE);
      commitAll(root, "middle and trailing newlines (#11)");

      const uncommitted = "\nchanges/uncommitted.md";
      write(root, uncommitted, NOTE);

      const all = [...firstBatch, ...secondBatch, uncommitted];
      const expected = oldLandings(root, all);
      expect(landings(root, all)).toEqual(expected);
      for (const path of all) {
        expect(landings(root, [path])).toEqual(oldLandings(root, [path]));
      }
    },
  );

  function commitWithRawEntry(
    root: string,
    parent: string,
    name: Buffer,
    blob: string,
    subject: string,
  ): string {
    const mktree = (input: Buffer) => {
      const r = spawnSync("git", ["-C", root, "mktree", "-z"], {
        env: cleanEnv(),
        input,
      });
      expectSpawnExit({ ...r, exitCode: r.status }, 0);
      return r.stdout.trim();
    };
    const sub = mktree(
      Buffer.concat([
        Buffer.from(git(root, "ls-tree", "-z", `${parent}:changes`), "utf8"),
        Buffer.from(`100644 blob ${blob}\t`),
        name,
        Buffer.from("\0"),
      ]),
    );
    const oldSub = git(root, "rev-parse", `${parent}:changes`).trim();
    const top = mktree(
      Buffer.from(
        git(root, "ls-tree", "-z", parent).replace(oldSub, sub),
        "utf8",
      ),
    );
    return git(root, "commit-tree", top, "-p", parent, "-m", subject).trim();
  }

  for (const authors of [true, false]) {
    test(`keeps a U+FFFD note separate from a raw 0xff history path (authors: ${authors})`, async () => {
      const root = repository({
        "CHANGELOG.md": COMMON_CHANGELOG,
        "package.json": `{"version": "1.2.0"}\n`,
        ".config/jig.yaml": jigYaml(
          `  file: CHANGELOG.md\n  format: common-changelog\n  authors: ${authors}`,
        ),
      });
      git(root, "remote", "add", "origin", "https://github.com/o/r.git");
      write(
        root,
        "changes/utf8-\ufffd.md",
        "---\nrelease: patch\n---\n\n### Fixed\n\n- Replacement note.\n",
      );
      write(
        root,
        "changes/other.md",
        "---\nrelease: patch\n---\n\n### Fixed\n\n- Other note.\n",
      );
      const pr41 = commitAll(root, "תיקון (#41)");
      const blob = git(root, "rev-parse", `${pr41}:changes/other.md`).trim();
      const rawName = Buffer.concat([
        Buffer.from("utf8-"),
        Buffer.from([0xff]),
        Buffer.from(".md"),
      ]);
      const pr42 = commitWithRawEntry(
        root,
        pr41,
        rawName,
        blob,
        "raw byte (#42)",
      );
      const removed = git(
        root,
        "commit-tree",
        `${pr41}^{tree}`,
        "-p",
        pr42,
        "-m",
        "drop raw byte",
      ).trim();
      git(root, "reset", "--hard", "-q", removed);
      const resolved = loadResolved(root);
      if (resolved === null) throw new Error("expected resolved config");
      await release({ ...resolved, date: "2026-02-03" });
      const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      const credit = authors ? " (Alex Author)" : "";
      expect(written).toContain(
        `- Replacement note. ([#41](https://github.com/o/r/pull/41))${credit}`,
      );
      expect(written).toContain(
        `- Other note. ([#41](https://github.com/o/r/pull/41))${credit}`,
      );
      expect(written).not.toContain("pull/42");
    });
  }

  test("matches Hebrew names and keeps NFC and NFD accented names distinct", () => {
    const [hebrew, nfc, nfd] = [
      "changes/שלום.md",
      "changes/caf\u00e9.md",
      "changes/cafe\u0301.md",
    ];
    const root = repository({ [hebrew]: NOTE });
    git(root, "config", "core.precomposeUnicode", "false");
    const cHebrew = git(root, "rev-parse", "HEAD").trim();
    write(root, nfc, NOTE);
    const cNfc = commitAll(root, "nfc");
    const blob = git(root, "rev-parse", `${cNfc}:${nfc}`).trim();
    const cNfd = commitWithRawEntry(
      root,
      cNfc,
      Buffer.from("cafe\u0301.md", "utf8"),
      blob,
      "nfd",
    );
    const expected = new Map([
      [hebrew, cHebrew],
      [nfc, cNfc],
      [nfd, cNfd],
    ]);
    expect(landings(root, [hebrew, nfc, nfd], cNfd)).toEqual(expected);
    for (const [path, commit] of expected) {
      expect(landings(root, [path], cNfd)).toEqual(new Map([[path, commit]]));
    }
  });
});

const GIT_FLAGS_WITH_VALUE = new Set([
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
    if (GIT_FLAGS_WITH_VALUE.has(arg)) i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

describe.skipIf(
  skipsOnWindows("git-bash", "the git-counting shim is a POSIX shell script"),
)("the git processes", () => {
  /** Runs `bun ...args`; its output, and the argv of each git process it started. */
  function gitCallsOf(args: string[]): { out: string; calls: string[][] } {
    const bin = temporary("git-shim-");
    const callsFile = join(bin, "calls");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf 'CALL\\0' >> '${callsFile}'\nfor a in "$@"; do printf 'A%s\\0' "$a" >> '${callsFile}'; done\nexec '${unshimmedGit()}' "$@"\n`,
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
    calls.filter((argv) => gitSubcommand(argv) === "log");
  const repoFile = (path: string) =>
    resolve(import.meta.dir, "../../../..", path);
  const notesOf = (count: number) =>
    Array.from({ length: count }, (_, i) => `changes/n${i}.md`);

  test("that run git log during the check command are one for any number of notes", () => {
    const root = repository({
      "CHANGELOG.md": KEEP_CHANGELOG,
      "package.json": `{"version": "1.2.0"}\n`,
      ".config/jig.yaml": jigYaml("  file: CHANGELOG.md"),
      ...Object.fromEntries(notesOf(12).map((name) => [name, NOTE])),
    });
    git(root, "switch", "-q", "-c", "topic");
    write(root, "README.md", "branch change\n");
    commitAll(root, "branch change");
    const { out, calls } = gitCallsOf([
      repoFile("packages/harness/src/skills/changelog/check.ts"),
      "--root",
      root,
      "--base",
      "main",
    ]);
    expect(out).toContain("change notes: OK");
    expect(out).not.toContain("skipped");
    expect(logCalls(calls)).toHaveLength(1);
  });

  test("that run git log during a credited release scan landings once and add only two per note", () => {
    const logCountFor = (count: number) => {
      const root = repository({
        "CHANGELOG.md": COMMON_CHANGELOG,
        "package.json": `{"version": "1.2.0"}\n`,
        ".config/jig.yaml": jigYaml(
          "  file: CHANGELOG.md\n  format: common-changelog",
        ),
      });
      git(root, "remote", "add", "origin", "https://github.com/o/r.git");
      for (const [i, name] of notesOf(count).entries()) {
        write(root, name, NOTE);
        commitAll(root, `note ${i} (#${i + 1})`);
      }
      const { out, calls } = gitCallsOf([
        repoFile("packages/harness/src/skills/changelog/release.ts"),
        "--root",
        root,
        "--date",
        "2026-02-03",
      ]);
      expect(out).toContain("1.2.1");
      const written = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      for (let i = 1; i <= count; i++) expect(written).toContain(`pull/${i})`);
      return logCalls(calls).length;
    };
    // One shared landings walk for ordering and crediting, plus authors and subject per note.
    expect(logCountFor(2)).toBe(5);
    expect(logCountFor(5)).toBe(11);
  });
});
