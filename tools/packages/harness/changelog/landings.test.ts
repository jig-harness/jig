import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { landings } from "../../../../plugin/shared/changelog/notes-dir.ts";
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import {
  cleanEnv,
  COMMON_CHANGELOG,
  git,
  jigYaml,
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
});

// The shim is a shell script.
describe.skipIf(process.platform === "win32")("the git processes", () => {
  /** Runs `bun ...args`; its output, and the arguments of each git process it started. */
  function gitCallsOf(args: string[]): { out: string; calls: string[] } {
    const bin = temporary("git-shim-");
    const calls = join(bin, "calls");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\necho "$*" >> '${calls}'\nexec '${unshimmedGit()}' "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const result = Bun.spawnSync([process.execPath, ...args], {
      env: cleanEnv({ PATH: `${bin}:${process.env.PATH}` }),
    });
    expectSpawnExit(result, 0);
    return {
      out: result.stdout.toString(),
      calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
    };
  }
  const repoFile = (path: string) =>
    resolve(import.meta.dir, "../../../..", path);
  const notesOf = (count: number) =>
    Array.from({ length: count }, (_, i) => `changes/n${i}.md`);

  test("are one for any number of notes", () => {
    const names = notesOf(12);
    const root = repository(
      Object.fromEntries(names.map((name) => [name, NOTE])),
    );
    const module = repoFile("plugin/shared/changelog/notes-dir.ts");
    const { out, calls } = gitCallsOf([
      "-e",
      `const { landings } = await import(${JSON.stringify(module)});
       const found = landings(${JSON.stringify(root)}, ${JSON.stringify(names)});
       console.log([...found.values()].filter(Boolean).length);`,
    ]);
    expect(out.trim()).toBe(String(names.length));
    expect(calls).toHaveLength(1);
  });

  test("that look up landings are as many for five credited notes as for two", () => {
    const lookups = (count: number) => {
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
      return calls.filter((call) => call.includes("--diff-filter=A")).length;
    };
    expect(lookups(5)).toBe(lookups(2));
  });
});
