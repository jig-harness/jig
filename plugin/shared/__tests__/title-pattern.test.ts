/**
 * The pull-request title pattern: validation, rendering, and matching against
 * recent trunk subjects.
 */
import { describe, expect, it } from "bun:test";
import {
  filterReleaseCommits,
  type HistoryCommit,
  keyIsAmbiguous,
  matchesTitlePattern,
  parseHistoryLog,
  parseTitlePattern,
  releaseEvidenceConfig,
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

  it("counts bare release-shaped subjects when no release evidence is given", () => {
    const subjects = [
      "ENG-1: a (#1)",
      "ENG-2: b (#2)",
      "ENG-3: c (#3)",
      "ENG-4: d (#4)",
      "chore(release): 1.2.3 (#6)",
    ];
    expect(titlePatternShare(pattern, subjects, "prefixed")).toEqual({
      matching: 4,
      total: 5,
    });
  });

  it("is null when too little history remains to judge", () => {
    expect(
      titlePatternShare(pattern, ["ENG-1: a", "fix: b"], "prefixed"),
    ).toBeNull();
  });
});

describe("filterReleaseCommits", () => {
  const pattern = "{key}: {summary}";

  it("excludes release-titled commits backed by a release tag or version-and-changelog diff", () => {
    const commits: HistoryCommit[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
        tags: [],
        files: [`src/f${i + 1}.ts`],
      })),
      { subject: "chore(release): 1.2.0", tags: ["v1.2.0"], files: [] },
      { subject: "chore(release): v1.2.1", tags: ["1.2.1"], files: [] },
      {
        subject: "chore(release): v1.2.3-rc.1+build.2 [skip ci] (#42)",
        tags: ["v1.2.3-rc.1+build.2"],
        files: [],
      },
      {
        subject: "chore(release): 1.2.4 (#43)",
        tags: [],
        files: ["CHANGELOG.md", "package.json", "changes/a.md", "bun.lock"],
      },
    ];
    const filtered = filterReleaseCommits(commits);
    expect(filtered.unreadable).toBe(false);
    expect(titlePatternShare(pattern, filtered.subjects, "prefixed")).toEqual({
      matching: 5,
      total: 5,
    });
  });

  it("respects configured changelog file, version files, tag prefix, notes dir, and consumer actions record", () => {
    const evidence = releaseEvidenceConfig({
      changelog: {
        file: "docs/CHANGES.md",
        tag_prefix: "rel-",
        notes_dir: "notes/",
        consumer_actions_record: "plugin/consumer-actions.json",
        version: {
          files: [{ path: "plugin/plugin.json", key: "version" }],
        },
      },
    });
    const commits: HistoryCommit[] = [
      {
        subject: "chore(release): 1.0.0",
        tags: ["rel-1.0.0"],
        files: [],
      },
      {
        subject: "chore(release): 1.0.1",
        tags: [],
        files: [
          "docs/CHANGES.md",
          "plugin/plugin.json",
          "notes/fix.md",
          "plugin/consumer-actions.json",
        ],
      },
      // Wrong tag prefix and default package.json instead of configured version file: must stay.
      {
        subject: "chore(release): 1.0.2",
        tags: ["v1.0.2"],
        files: ["docs/CHANGES.md", "package.json"],
      },
    ];
    expect(filterReleaseCommits(commits, evidence)).toEqual({
      subjects: ["chore(release): 1.0.2"],
      unreadable: false,
    });
  });

  it("counts release-titled commits without evidence or with substantive files as ordinary", () => {
    const commits: HistoryCommit[] = [
      { subject: "chore(release): 1.2.0", tags: [], files: [] },
      { subject: "chore(release): 1.2.1 (#6)", tags: [], files: ["src/a.ts"] },
      { subject: "chore(release): 1.2.2", tags: ["latest"], files: [] },
      { subject: "chore(release): 1.2.3", tags: [], files: ["CHANGELOG.md"] },
      { subject: "chore(release): 1.2.4", tags: [], files: ["package.json"] },
      {
        subject: "chore(release): 1.2.5",
        tags: [],
        files: ["CHANGELOG.md", "package.json", "src/feature.ts"],
      },
      {
        subject: "docs(changelog): write 2 change note(s) under Unreleased",
        tags: [],
        files: ["CHANGELOG.md", "changes/a.md"],
      },
      {
        subject: "ENG-1: feature (#1)",
        tags: ["v1.2.6"],
        files: ["src/feature.ts"],
      },
      {
        subject: "chore(release): 01.2.3-..+.",
        tags: ["v1.2.7"],
        files: ["CHANGELOG.md", "package.json"],
      },
      {
        subject: "chore(release): revert release",
        tags: ["v1.2.8"],
        files: ["CHANGELOG.md", "package.json"],
      },
    ];
    const filtered = filterReleaseCommits(commits);
    expect(filtered.unreadable).toBe(false);
    expect(filtered.subjects).toHaveLength(commits.length);
  });

  it("keeps subjects that match the pattern even with release evidence", () => {
    const commits: HistoryCommit[] = Array.from({ length: 5 }, (_, i) => ({
      subject: `chore(release): 1.2.3-ENG-${i + 1} (#${i + 1})`,
      tags: [`v1.2.3-ENG-${i + 1}`],
      files: ["CHANGELOG.md", "package.json"],
    }));
    const filtered = filterReleaseCommits(commits, undefined, {
      keep: (s) =>
        matchesTitlePattern("chore(release): {summary}-{key}", s, "prefixed"),
    });
    expect(
      titlePatternShare(
        "chore(release): {summary}-{key}",
        filtered.subjects,
        "prefixed",
      ),
    ).toEqual({ matching: 5, total: 5 });
  });

  it("counts unreadable shallow-boundary release commits as ordinary and marks unreadable once", () => {
    const raw = [
      "\x1eaaa\x1fHEAD -> refs/heads/main, tag: refs/tags/v1.0.2\x1fchore(release): 1.0.2",
      "\x1ebbb\x1frefs/heads/v1.0.1\x1fchore(release): 1.0.1",
      "\x1eccc\x1f\x1fENG-1: a (#1)\n\nsrc/a.ts",
    ].join("\n");
    const parsed = parseHistoryLog(raw, new Set(["aaa", "bbb"]));
    expect(parsed).toEqual([
      { subject: "chore(release): 1.0.2", tags: ["v1.0.2"], files: null },
      { subject: "chore(release): 1.0.1", tags: [], files: null },
      { subject: "ENG-1: a (#1)", tags: [], files: ["src/a.ts"] },
    ]);
    // aaa is tagged so excluded; bbb has no tag and files:null so counted + unreadable.
    expect(filterReleaseCommits(parsed)).toEqual({
      subjects: ["chore(release): 1.0.1", "ENG-1: a (#1)"],
      unreadable: true,
    });
  });
});
