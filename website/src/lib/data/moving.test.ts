import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git, gitEnv, runChecked } from "../../../../tools/plugin/artifact.ts";
import { newThings, readable } from "./moving.ts";

const folders: string[] = [];
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

function repository(...commits: [string, Record<string, string>][]): string {
  const root = mkdtempSync(join(tmpdir(), "moving-"));
  folders.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  for (const [day, files] of commits) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git(root, ["add", "-A"]);
    runChecked(
      "git",
      [
        "-C",
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-qm",
        "x",
        "--allow-empty",
      ],
      {
        env: gitEnv({
          GIT_COMMITTER_DATE: `${day}T12:00:00Z`,
          GIT_AUTHOR_DATE: `${day}T12:00:00Z`,
        }),
      },
    );
  }
  return root;
}
const note = (text: string) => `### Added\n\n- ${text}\n`;
const PLAIN = "A person can sort the waiting changes by how long they wait.";

describe("what changed in each part", () => {
  test("reads the first sentence, and leaves out code and internal names", () => {
    expect(readable(note(`${PLAIN} More.`))).toEqual([PLAIN]);
    expect(
      readable(
        note("Set `sources.x` to read the issues of another tracker site."),
      ),
    ).toEqual([]);
    expect(
      readable(
        note("The dispatcher starts the waiting changes in another order."),
      ),
    ).toEqual([]);
    expect(readable(`### Fixed\n\n- ${PLAIN}\n`)).toEqual([]);
  });

  test("dates a note and takes its part from the files of its commit", () => {
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      [
        "2026-02-01",
        { "changes/a.md": note(PLAIN), "packages/app/src/a.ts": "" },
      ],
    );
    expect(newThings(root)).toMatchObject([
      { date: "2026-02-01", part: "dashboard", text: PLAIN },
    ]);
  });

  test("is empty when nothing came in the last days", () => {
    const root = repository(
      [
        "2026-01-01",
        { "changes/a.md": note(PLAIN), "packages/app/src/a.ts": "" },
      ],
      ["2026-02-01", { "a.txt": "a" }],
    );
    expect(newThings(root)).toEqual([]);
  });

  test("leaves out what is switched off on the hub, and keeps it in the plugin", () => {
    const jira = "A person can answer a question from the Jira issue itself.";
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      ["2026-02-01", { "changes/a.md": note(jira), "packages/hub/a.ts": "" }],
      ["2026-02-02", { "changes/b.md": note(jira), "plugin/b.ts": "" }],
    );
    expect(newThings(root).map((t) => t.date)).toEqual(["2026-02-02"]);
  });

  test("refuses a clone whose history is cut inside those days", () => {
    const from = repository(
      ["2026-02-01", { "a.txt": "a" }],
      ["2026-02-02", { "b.txt": "b" }],
    );
    const root = mkdtempSync(join(tmpdir(), "moving-"));
    folders.push(root);
    git(root, ["clone", "-q", "--depth", "1", `file://${from}`, "."]);
    expect(() => newThings(root)).toThrow(/unshallow/);
  });
});
