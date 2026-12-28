/**
 * The pull-request title pattern: validation, rendering, matching, and the
 * shared recent-subject reader.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  keyIsAmbiguous,
  matchesTitlePattern,
  parseTitlePattern,
  readRecentSubjects,
  renderTitle,
  titlePatternShare,
  validateTitlePattern,
} from "../title-pattern.ts";

describe("validateTitlePattern", () => {
  it("rejects a line break", () => {
    expect(() => validateTitlePattern("{key}:\n{summary}")).toThrow();
  });

  it("accepts a pattern with the key and the summary once each", () => {
    expect(() => validateTitlePattern("{key}: {summary}")).not.toThrow();
    expect(() => validateTitlePattern("[{key}] {summary}")).not.toThrow();
  });

  it.each([
    ["{summary}", /must contain \{key\} exactly once/],
    ["{key}", /must contain \{summary\} exactly once/],
    ["{key}: {summary} {summary}", /\{summary\} exactly once/],
    ["{key}: {title}", /unknown placeholder \{title\}/],
    ["{key}: {summary} {", /unbalanced brace/],
    ["{key}: {summary} }", /unbalanced brace/],
  ])("refuses %p", (pattern, message) => {
    expect(() => validateTitlePattern(pattern)).toThrow(message);
  });
});

describe("parseTitlePattern", () => {
  it("is null without the pattern format", () => {
    expect(parseTitlePattern({}, null)).toBeNull();
    expect(parseTitlePattern({}, "free")).toBeNull();
  });

  it("returns the pattern under the pattern format", () => {
    expect(
      parseTitlePattern({ title_pattern: "{key}: {summary}" }, "pattern"),
    ).toBe("{key}: {summary}");
  });

  it("refuses the pattern format without a pattern, and a pattern without the format", () => {
    expect(() => parseTitlePattern({}, "pattern")).toThrow(
      /needs pull_requests\.title_pattern/,
    );
    expect(() =>
      parseTitlePattern({ title_pattern: "{key}: {summary}" }, "free"),
    ).toThrow(/needs pull_requests\.title_format set to pattern/);
    expect(() => parseTitlePattern({ title_pattern: 3 }, "pattern")).toThrow(
      /nonempty string/,
    );
  });
});

describe("renderTitle", () => {
  it("fills the key and the summary", () => {
    expect(renderTitle("{key}: {summary}", "ENG-12", "<summary>")).toBe(
      "ENG-12: <summary>",
    );
    expect(renderTitle("[{key}] {summary}", "#7", "Add a thing")).toBe(
      "[#7] Add a thing",
    );
  });

  it("leaves placeholder-like text in the summary alone", () => {
    expect(renderTitle("{key}: {summary}", "ENG-1", "use {key} here")).toBe(
      "ENG-1: use {key} here",
    );
  });
});

describe("matchesTitlePattern", () => {
  const pattern = "{key}: {summary}";

  it("matches a title the pattern renders", () => {
    expect(
      matchesTitlePattern(pattern, "ENG-12: Add a thing", "prefixed"),
    ).toBe(true);
    expect(matchesTitlePattern(pattern, "#12: Add a thing", "hash")).toBe(true);
  });

  it("allows the suffix a squash merge appends", () => {
    expect(
      matchesTitlePattern(pattern, "ENG-12: Add a thing (#345)", "prefixed"),
    ).toBe(true);
    expect(
      matchesTitlePattern(pattern, "#12: Add a thing (#345)", "hash"),
    ).toBe(true);
  });

  it.each([
    "Add a thing",
    "feat: add a thing",
    "ENG-12 Add a thing",
    "ENG-12: ",
    "eng: Add a thing",
    "#12: Add a thing",
  ])("does not match %p", (subject) => {
    expect(matchesTitlePattern(pattern, subject, "prefixed")).toBe(false);
  });

  it("reads the key as the tracker writes it", () => {
    expect(matchesTitlePattern(pattern, "ENG-12: Add a thing", "hash")).toBe(
      false,
    );
    expect(matchesTitlePattern("{key} {summary}", "covid-19 fix", "hash")).toBe(
      false,
    );
  });

  it("flags a hash key at the end of the pattern as ambiguous", () => {
    expect(keyIsAmbiguous("{summary} ({key})", "hash")).toBe(true);
    expect(keyIsAmbiguous("{summary} ({key})", "prefixed")).toBe(false);
    expect(keyIsAmbiguous("{key}: {summary}", "hash")).toBe(false);
    expect(keyIsAmbiguous("{summary} [{key}]", "hash")).toBe(false);
    expect(keyIsAmbiguous("{summary} {key}", "hash")).toBe(false);
    expect(keyIsAmbiguous("{summary}({key})", "hash")).toBe(true);
    expect(keyIsAmbiguous("{summary}-({key})", "hash")).toBe(false);
    expect(keyIsAmbiguous("{summary} [({key})", "hash")).toBe(false);
  });

  it("refuses hash keys that are not positive canonical numbers", () => {
    expect(matchesTitlePattern("{key}: {summary}", "#0: x", "hash")).toBe(
      false,
    );
    expect(matchesTitlePattern("{key}: {summary}", "#012: x", "hash")).toBe(
      false,
    );
    expect(matchesTitlePattern("{key}: {summary}", "#12: x", "hash")).toBe(
      true,
    );
  });

  it("escapes the literal parts of the pattern", () => {
    expect(
      matchesTitlePattern("[{key}] {summary}", "[ENG-1] x", "prefixed"),
    ).toBe(true);
    expect(
      matchesTitlePattern("[{key}] {summary}", "ENG-1 x", "prefixed"),
    ).toBe(false);
    expect(
      matchesTitlePattern("{key}. {summary}", "ENG-1x x", "prefixed"),
    ).toBe(false);
  });
});

describe("titlePatternShare", () => {
  const pattern = "{key}: {summary}";

  it("counts matching subjects", () => {
    expect(
      titlePatternShare(
        pattern,
        ["ENG-1: a", "ENG-2: b (#3)", "fix: c", "ENG-5: d", "ENG-6: e"],
        "prefixed",
      ),
    ).toEqual({ matching: 4, total: 5 });
  });

  it("keeps subjects that begin like a merge", () => {
    expect(
      titlePatternShare(
        "Merge branch {key}: {summary}",
        Array.from({ length: 5 }, (_, i) => `Merge branch ENG-${i}: x`),
        "prefixed",
      ),
    ).toEqual({ matching: 5, total: 5 });
  });

  it("counts bare release-shaped subjects when no git verification ran", () => {
    expect(
      titlePatternShare(
        pattern,
        [
          "ENG-1: a (#1)",
          "ENG-2: b (#2)",
          "ENG-3: c (#3)",
          "ENG-4: d (#4)",
          "chore(release): 1.2.3 (#6)",
        ],
        "prefixed",
      ),
    ).toEqual({ matching: 4, total: 5 });
  });

  it("is null when too little history remains to judge", () => {
    expect(
      titlePatternShare(pattern, ["ENG-1: a", "fix: b"], "prefixed"),
    ).toBeNull();
  });
});

describe("readRecentSubjects", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function makeRepo(
    commits: { subject: string; files?: Record<string, string | null> }[],
  ): string {
    const repo = mkdtempSync(join(tmpdir(), "jig-recent-subjects-"));
    dirs.push(repo);
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const runGit = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    runGit("init", "-q", "-b", "main");
    for (const c of commits) {
      for (const [path, content] of Object.entries(c.files ?? {})) {
        const full = join(repo, path);
        if (content === null) rmSync(full, { force: true });
        else {
          mkdirSync(join(full, ".."), { recursive: true });
          writeFileSync(full, content);
        }
      }
      runGit("add", "-A");
      runGit("commit", "-q", "--allow-empty", "-m", c.subject);
    }
    return repo;
  }

  const LOG =
    "# Changelog\n\nAll notable changes follow Keep a Changelog.\n\n## [Unreleased]\n";

  it("supports custom version files, notes dir, consumer actions record, and tags-only version mode", () => {
    const customRepo = makeRepo([
      {
        subject: "ENG-1: init (#1)",
        files: {
          "docs/CHANGES.md": LOG,
          "plugin/plugin.json": '{"version":"1.0.0"}\n',
          "notes/fix.md": "---\nrelease: minor\n---\n\n### Added\n\n- A.\n",
        },
      },
      {
        subject: "chore(release): 1.1.0",
        files: {
          "docs/CHANGES.md": `${LOG}\n## [1.1.0] - 2026-01-01\n\n### Added\n\n- A.\n`,
          "plugin/plugin.json": '{"version":"1.1.0"}\n',
          "notes/fix.md": null,
          "plugin/consumer-actions.json": '{"actions":[]}\n',
        },
      },
      {
        subject: "chore(release): 1.1.1",
        files: {
          "docs/CHANGES.md": `${LOG}\n## [1.1.1] - 2026-01-02\n\n### Fixed\n\n- B.\n\n## [1.1.0] - 2026-01-01\n\n### Added\n\n- A.\n`,
          "package.json": '{"version":"1.1.1"}\n',
        },
      },
    ]);
    const custom = readRecentSubjects(customRepo, "main", {
      config: {
        changelog: {
          file: "docs/CHANGES.md",
          notes_dir: "notes",
          consumer_actions_record: "plugin/consumer-actions.json",
          version: { files: [{ path: "plugin/plugin.json", key: "version" }] },
        },
      },
    });
    // 1.1.0 matches configured files and minor bump; 1.1.1 touched unconfigured package.json so stays.
    expect(custom).toEqual({
      subjects: ["chore(release): 1.1.1", "ENG-1: init (#1)"],
      unreadable: false,
    });

    const tagsRepo = makeRepo([
      {
        subject: "ENG-1: init (#1)",
        files: { "CHANGELOG.md": LOG },
      },
      {
        subject: "chore(release): 0.1.0",
        files: {
          "CHANGELOG.md": `${LOG}\n## [0.1.0] - 2026-01-01\n\n### Added\n\n- A.\n`,
        },
      },
      {
        subject: "chore(release): 0.3.0",
        files: {
          "CHANGELOG.md": `${LOG}\n## [0.3.0] - 2026-01-02\n\n### Added\n\n- B.\n\n## [0.1.0] - 2026-01-01\n\n### Added\n\n- A.\n`,
        },
      },
    ]);
    const tags = readRecentSubjects(tagsRepo, "main", {
      config: {
        changelog: { file: "CHANGELOG.md", version: { tags: true } },
      },
    });
    // 0.1.0 is one step from 0.0.0 so excluded; 0.3.0 skips 0.2.0 so stays.
    expect(tags).toEqual({
      subjects: ["chore(release): 0.3.0", "ENG-1: init (#1)"],
      unreadable: false,
    });
  });

  it("keeps malformed semver and non-exact subjects even with valid release files", () => {
    const repo = makeRepo([
      {
        subject: "ENG-1: init (#1)",
        files: { "CHANGELOG.md": LOG, "package.json": '{"version":"1.0.0"}\n' },
      },
      {
        subject: "chore(release): v1.0.1",
        files: {
          "CHANGELOG.md": `${LOG}\n## [1.0.1] - 2026-01-01\n\n### Fixed\n\n- A.\n`,
          "package.json": '{"version":"1.0.1"}\n',
        },
      },
      {
        subject: "chore(release): 01.0.2",
        files: {
          "CHANGELOG.md": `${LOG}\n## [1.0.2] - 2026-01-02\n\n### Fixed\n\n- B.\n`,
          "package.json": '{"version":"1.0.2"}\n',
        },
      },
      {
        subject: "chore(release): 1.0.3 [skip ci]",
        files: {
          "CHANGELOG.md": `${LOG}\n## [1.0.3] - 2026-01-03\n\n### Fixed\n\n- C.\n`,
          "package.json": '{"version":"1.0.3"}\n',
        },
      },
    ]);
    const res = readRecentSubjects(repo, "main", {
      config: { changelog: { file: "CHANGELOG.md" } },
    });
    expect(res?.subjects).toHaveLength(4);
    expect(res?.unreadable).toBe(false);
  });
});
