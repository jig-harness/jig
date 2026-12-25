import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { landings } from "../../../../plugin/shared/changelog/notes-dir.ts";
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { cleanEnv, git, repository, temporary, write } from "./scratch.ts";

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

  // The shim is a shell script.
  test.skipIf(process.platform === "win32")(
    "takes one git process for any number of notes",
    () => {
      const names = Array.from({ length: 12 }, (_, i) => `changes/n${i}.md`);
      const root = repository(
        Object.fromEntries(names.map((name) => [name, NOTE])),
      );
      const bin = temporary("git-shim-");
      const calls = join(bin, "calls");
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh\necho call >> '${calls}'\nexec '${unshimmedGit()}' "$@"\n`,
      );
      chmodSync(join(bin, "git"), 0o755);
      const module = resolve(
        import.meta.dir,
        "../../../../plugin/shared/changelog/notes-dir.ts",
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `const { landings } = await import(${JSON.stringify(module)});
           const found = landings(${JSON.stringify(root)}, ${JSON.stringify(names)});
           console.log([...found.values()].filter(Boolean).length);`,
        ],
        { env: cleanEnv({ PATH: `${bin}:${process.env.PATH}` }) },
      );
      expectSpawnExit(result, 0);
      expect(result.stdout.toString().trim()).toBe(String(names.length));
      expect(readFileSync(calls, "utf8")).toBe("call\n");
    },
  );
});
