import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git, gitEnv, runChecked } from "../../../../tools/plugin/artifact.ts";
import { DAYS, LONGEST, newThings, readable, SHORTEST } from "./moving.ts";

const folders: string[] = [];
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

/** One commit a day; a file without a text is deleted. */
function repository(
  ...commits: [string, Record<string, string | null>][]
): string {
  const root = mkdtempSync(join(tmpdir(), "moving-"));
  folders.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  for (const [day, files] of commits) {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) {
        rmSync(join(root, path));
        continue;
      }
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
const SKILL_CODE = "packages/harness/src/skills/review/a.ts";
const LATER = "A person can sort the waiting changes by who asked for them.";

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
    expect(
      readable(note("A cap a team sets now holds across all of its hosts.")),
    ).toEqual([]);
    expect(readable(`### Fixed\n\n- ${PLAIN}\n`)).toEqual([]);
  });

  test("takes a whole sentence of a length the page can show", () => {
    const abbreviated =
      "A person can sort them by another column, e.g. by who asked first.";
    expect(readable(note(`${abbreviated} More.`))).toEqual([abbreviated]);
    const long = (length: number) => `${"A".padEnd(length - 1, "n")}.`;
    for (const [length, shown] of [
      [SHORTEST - 1, 0],
      [SHORTEST, 1],
      [LONGEST, 1],
      [LONGEST + 1, 0],
    ] as const)
      expect(readable(note(long(length))), `${length}`).toHaveLength(shown);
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
      [
        "2026-02-03",
        { "changes/c.md": note(jira), "packages/app/src/c.ts": "" },
      ],
      ["2026-02-04", { "changes/d.md": note(jira), [SKILL_CODE]: "" }],
    );
    expect(newThings(root)).toMatchObject([
      { date: "2026-02-04", part: "skills" },
      { date: "2026-02-02", part: "skills" },
    ]);
  });

  test("counts the code of the plugin's skills as the plugin's", () => {
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      [
        "2026-02-01",
        {
          "changes/a.md": note(PLAIN),
          [SKILL_CODE]: "",
          "packages/harness/src/shared/a.ts": "",
          "packages/harness/src/session.ts": "",
        },
      ],
      [
        "2026-02-02",
        {
          "changes/b.md": note(LATER),
          "packages/harness/src/session.ts": "b",
        },
      ],
    );
    expect(newThings(root).map((t) => t.part)).toEqual(["hub", "skills"]);
  });

  test("sorts what is the hub's by its words, and nothing else", () => {
    const codex = "A person can see how much a Codex account has left today.";
    const inbox = "A person can sort the questions in the Inbox by their age.";
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      ["2026-02-01", { "changes/a.md": note(codex), "plugin/a.ts": "" }],
      ["2026-02-02", { "changes/b.md": note(codex), "packages/hub/b.ts": "" }],
      ["2026-02-03", { "changes/c.md": note(inbox), "packages/hub/c.ts": "" }],
      ["2026-02-04", { "changes/d.md": note(inbox), "docs/d.md": "" }],
    );
    expect(newThings(root).map((t) => t.part)).toEqual([
      "guides",
      "dashboard",
      "tools",
      "skills",
    ]);
  });

  test("a document beside a file of code leaves the note with the code", () => {
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      [
        "2026-02-01",
        {
          "changes/a.md": note(PLAIN),
          "docs/a.md": "",
          "packages/hub/a.ts": "",
        },
      ],
      [
        "2026-02-02",
        { "changes/b.md": note(LATER), "docs/b.md": "", "plugin/b.ts": "" },
      ],
    );
    expect(newThings(root).map((t) => t.part)).toEqual(["skills", "hub"]);
  });

  test("shows a corrected note's newest text, on the day it came", () => {
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      ["2026-02-01", { "changes/a.md": note(PLAIN), "packages/hub/a.ts": "" }],
      ["2026-02-02", { "changes/a.md": note(LATER) }],
    );
    const [thing, ...more] = newThings(root);
    expect(thing).toMatchObject({ date: "2026-02-01", text: LATER });
    expect(more).toEqual([]);
    const [, commit = ""] = /blob\/(\w+)\//.exec(thing?.href ?? "") ?? [];
    expect(git(root, ["show", `${commit}:changes/a.md`])).toContain(LATER);
  });

  test("drops a withdrawn note, and shows a renamed one once", () => {
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      [
        "2026-02-01",
        {
          "changes/a.md": note(PLAIN),
          "changes/b.md": note(LATER),
          "packages/hub/a.ts": "",
        },
      ],
      ["2026-02-02", { "changes/a.md": null }],
      [
        "2026-02-03",
        {
          "changes/b.md": null,
          "changes/c.md": note(LATER),
          "packages/hub/a.ts": "c",
        },
      ],
    );
    expect(newThings(root).map((t) => t.text)).toEqual([LATER]);
  });

  test("keeps what a release took, but the plugin's stands in that release", () => {
    const root = repository(
      ["2026-01-01", { "a.txt": "a" }],
      ["2026-02-01", { "changes/a.md": note(PLAIN), "packages/hub/a.ts": "" }],
      ["2026-02-02", { "changes/b.md": note(LATER), "plugin/b.ts": "" }],
      [
        "2026-02-03",
        { "changes/a.md": null, "changes/b.md": null, "CHANGELOG.md": "1" },
      ],
    );
    expect(newThings(root)).toMatchObject([{ part: "hub", text: PLAIN }]);
  });

  test("reaches back as many days as changes/README.md tells authors", () => {
    const root = repository(
      ["2026-02-01", { "changes/a.md": note(PLAIN), "packages/hub/a.ts": "" }],
      ["2026-02-02", { "changes/b.md": note(LATER), "packages/hub/b.ts": "" }],
      ["2026-02-16", { "a.txt": "a" }],
    );
    expect(newThings(root).map((t) => t.date)).toEqual(["2026-02-02"]);
    const guide = readFileSync(
      join(import.meta.dir, "../../../../changes/README.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    expect(guide).toContain(`for ${DAYS} days`);
    expect(guide).toContain(`in ${SHORTEST} to ${LONGEST} characters`);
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
