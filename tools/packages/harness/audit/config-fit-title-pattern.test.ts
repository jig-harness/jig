/**
 * The configuration fit judges `pull_requests.title_pattern` against the
 * integration branch's recent commit subjects: with squash merges they are
 * the pull request titles.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitFiles, git, runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CONFIG =
  "issue_tracker:\n  adapter: linear\n  team: ENG\npull_requests:\n  title_format: pattern\n  title_pattern: '{key}: {summary}'\n";

const CHANGELOG_CONFIG = `${CONFIG}changelog:\n  file: CHANGELOG.md\n`;

const INITIAL_CHANGELOG =
  "# Changelog\n\nAll notable changes follow Keep a Changelog.\n\n## [Unreleased]\n";

/** The fit's findings for a repository with this configuration and these commit subjects after the first. */
function findings(
  config: string,
  subjects: string[],
  { expectedCode = 0, withOrigin = true } = {},
): { id: string; severity: string; message: string }[] {
  const dir = scratchRepo({ ".config/jig.yaml": config });
  dirs.push(dir);
  for (const subject of subjects) commitFiles(dir, {}, subject);
  if (withOrigin) {
    git(dir, "remote", "add", "origin", "https://example.invalid/web.git");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(
      dir,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
  }
  const run = runScript("config-fit.ts", ["--offline", "--json"], dir);
  expect(run.code).toBe(expectedCode);
  return (
    JSON.parse(run.out) as {
      findings: { id: string; severity: string; message: string }[];
    }
  ).findings;
}

const CONTRADICTION = "contradiction:pull_requests.title_pattern";

test("subjects that follow the pattern raise nothing", () => {
  const found = findings(CONFIG, [
    "ENG-1: a",
    "ENG-2: b (#9)",
    "ENG-3: c",
    "ENG-4: d",
    "ENG-5: e",
  ]);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
  expect(found.map((f) => f.id)).not.toContain("unchecked:title-pattern");
  expect(found.filter((f) => f.severity === "error")).toEqual([]);
});

test("subjects that mostly do not follow the pattern are a warning", () => {
  const found = findings(CONFIG, [
    "feat: a",
    "fix: b",
    "ENG-3: c",
    "chore: d",
    "docs: e",
  ]);
  const finding = found.find((f) => f.id === CONTRADICTION);
  expect(finding?.message).toContain("1 of the last 6 commit subjects");
  expect(finding?.message).toContain('"{key}: {summary}"');
});

test("too little history is reported as unchecked", () => {
  const found = findings(CONFIG, ["ENG-1: a"]);
  expect(found.map((f) => f.id)).toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("another title format is not judged", () => {
  const found = findings("pull_requests:\n  title_format: free\n", [
    "feat: a",
    "fix: b",
    "chore: c",
    "docs: d",
    "test: e",
  ]);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("a title pattern without its format is refused", () => {
  const found = findings(
    "pull_requests:\n  title_pattern: '{key}: {summary}'\n",
    [],
    { expectedCode: 1 },
  );
  expect(found.some((f) => f.message.includes("title_pattern needs"))).toBe(
    true,
  );
});

test("a hash key ending the pattern is left unchecked on GitHub Issues", () => {
  const found = findings(
    "pull_requests:\n  title_format: pattern\n  title_pattern: '{summary} ({key})'\n",
    ["a (#1)", "b (#2)", "c (#3)", "d (#4)", "e (#5)"],
  );
  expect(found.map((f) => f.id)).toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("a pattern the skills refuse is not judged against the history", () => {
  const found = findings(
    "pull_requests:\n  title_format: pattern\n  title_pattern: '{summary}'\n",
    ["a", "b", "c", "d", "e"],
    { expectedCode: 1 },
  );
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
  expect(found.some((f) => f.message.includes("exactly once"))).toBe(true);
});

test("a history the clone cannot establish is left unchecked", () => {
  const found = findings(CONFIG, ["feat: a", "fix: b", "c", "d", "e"], {
    withOrigin: false,
  });
  expect(found.map((f) => f.id)).toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

interface SpecCommit {
  subject: string;
  files?: Record<string, string | null>;
  tag?: { name: string; annotated?: boolean };
}

function findingsFromCommits(
  config: string,
  commits: SpecCommit[],
  initialFiles: Record<string, string> = {
    "package.json": '{"name":"demo","version":"1.0.0"}\n',
    "CHANGELOG.md": INITIAL_CHANGELOG,
  },
): { id: string; severity: string; message: string }[] {
  const dir = scratchRepo({ ".config/jig.yaml": config, ...initialFiles });
  dirs.push(dir);
  for (const c of commits) {
    const writes: Record<string, string> = {};
    for (const [path, content] of Object.entries(c.files ?? {})) {
      if (content === null) rmSync(join(dir, path), { force: true });
      else writes[path] = content;
    }
    commitFiles(dir, writes, c.subject);
    if (c.tag) {
      if (c.tag.annotated) git(dir, "tag", "-a", c.tag.name, "-m", c.tag.name);
      else git(dir, "tag", c.tag.name);
    }
  }
  git(dir, "remote", "add", "origin", "https://example.invalid/web.git");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(
    dir,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  );
  const run = runScript("config-fit.ts", ["--offline", "--json"], dir);
  expect(run.code).toBe(0);
  return (
    JSON.parse(run.out) as {
      findings: { id: string; severity: string; message: string }[];
    }
  ).findings;
}

function changelogWithVersions(versions: string[]): string {
  const sections = versions
    .map((v) => `## [${v}] - 2026-01-01\n\n### Fixed\n\n- Release ${v}.\n`)
    .join("\n");
  return `${INITIAL_CHANGELOG}\n${sections}`;
}

test("20 pattern-following squash merges and 10 exact release commits raise no contradiction", () => {
  const commits: SpecCommit[] = [];
  const released: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const files: Record<string, string | null> = {
      [`src/f${i}.ts`]: `export const n = ${i};\n`,
    };
    if (i % 2 === 0)
      files[`changes/n${i / 2}.md`] =
        "---\nrelease: patch\n---\n\n### Fixed\n\n- Fix.\n";
    commits.push({
      subject: `ENG-${i}: change ${i} (#${i})`,
      files,
    });
    if (i % 2 === 0) {
      const n = i / 2;
      const version = `1.0.${n}`;
      released.unshift(version);
      commits.push({
        subject: `chore(release): ${version}`,
        files: {
          "package.json": `{"name":"demo","version":"${version}"}\n`,
          "CHANGELOG.md": changelogWithVersions(released),
          [`changes/n${n}.md`]: null,
        },
      });
    }
  }
  const found = findingsFromCommits(CHANGELOG_CONFIG, commits);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
  expect(found.map((f) => f.id)).not.toContain("unchecked:title-pattern");
});

test("pull-request release mode excludes squash-merged release PRs that match the release step", () => {
  const prConfig = `${CHANGELOG_CONFIG}  release:\n    push: pull-request\n`;
  const commits: SpecCommit[] = [];
  const released: string[] = [];
  for (let i = 1; i <= 6; i++) {
    commits.push({
      subject: `ENG-${i}: change ${i} (#${i})`,
      files: { [`src/f${i}.ts`]: `export const n = ${i};\n` },
    });
    if (i <= 3) {
      const version = `1.0.${i}`;
      released.unshift(version);
      commits.push({
        subject: `chore(release): ${version} (#${20 + i})`,
        files: {
          "package.json": `{"name":"demo","version":"${version}"}\n`,
          "CHANGELOG.md": changelogWithVersions(released),
        },
      });
    }
  }
  const found = findingsFromCommits(prConfig, commits);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
  expect(found.map((f) => f.id)).not.toContain("unchecked:title-pattern");
});

test("too few non-release subjects is reported as unchecked", () => {
  const released: string[] = [];
  const commits: SpecCommit[] = [
    { subject: "ENG-1: a (#1)" },
    { subject: "ENG-2: b (#2)" },
    { subject: "ENG-3: c (#3)" },
    ...Array.from({ length: 10 }, (_, i) => {
      const version = `1.0.${i + 1}`;
      released.unshift(version);
      return {
        subject: `chore(release): ${version}`,
        files: {
          "package.json": `{"name":"demo","version":"${version}"}\n`,
          "CHANGELOG.md": changelogWithVersions(released),
        },
      };
    }),
  ];
  const found = findingsFromCommits(CHANGELOG_CONFIG, commits);
  expect(found.map((f) => f.id)).toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("26 exact release commits ahead of 5 pattern-following commits still judge the pattern", () => {
  const released: string[] = [];
  const commits: SpecCommit[] = [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    ...Array.from({ length: 26 }, (_, i) => {
      const version = `1.0.${i + 1}`;
      released.unshift(version);
      return {
        subject: `chore(release): ${version}`,
        files: {
          "package.json": `{"name":"demo","version":"${version}"}\n`,
          "CHANGELOG.md": changelogWithVersions(released),
        },
      };
    }),
  ];
  const found = findingsFromCommits(CHANGELOG_CONFIG, commits);
  expect(found.map((f) => f.id)).not.toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("only the newest 30 eligible subjects are judged after skipping release commits", () => {
  const released: string[] = [];
  const commits: SpecCommit[] = [
    ...Array.from({ length: 10 }, (_, i) => ({ subject: `old off ${i + 1}` })),
    ...Array.from({ length: 30 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    ...Array.from({ length: 5 }, (_, i) => {
      const version = `1.0.${i + 1}`;
      released.unshift(version);
      return {
        subject: `chore(release): ${version}`,
        files: {
          "package.json": `{"name":"demo","version":"${version}"}\n`,
          "CHANGELOG.md": changelogWithVersions(released),
        },
      };
    }),
  ];
  const found = findingsFromCommits(CHANGELOG_CONFIG, commits);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("ordinary commit with release-shaped title and no release evidence still counts", () => {
  const found = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
      files: { [`src/f${i + 1}.ts`]: `export const x = ${i + 1};\n` },
    })),
    {
      subject: "chore(release): 1.2.3 (#6)",
      files: { "src/ordinary.ts": "export const ordinary = true;\n" },
    },
  ]);
  const finding = found.find((f) => f.id === CONTRADICTION);
  expect(finding?.message).toContain("5 of the last 7 commit subjects");
});

test("ordinary squash updating a dependency and Unreleased notes without bumping version still counts", () => {
  const found = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
      files: { [`src/f${i + 1}.ts`]: `export const x = ${i + 1};\n` },
    })),
    {
      subject: "chore(release): 1.2.3 (#6)",
      files: {
        "package.json":
          '{"name":"demo","version":"1.0.0","dependencies":{"foo":"1.0.1"}}\n',
        "CHANGELOG.md": `${INITIAL_CHANGELOG}\n### Changed\n\n- Bump foo.\n`,
      },
    },
  ]);
  const finding = found.find((f) => f.id === CONTRADICTION);
  expect(finding?.message).toContain("5 of the last 7 commit subjects");
});

test("ordinary source edit with release-shaped title and annotated version tag still counts", () => {
  const found = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
      files: { [`src/f${i + 1}.ts`]: `export const x = ${i + 1};\n` },
    })),
    {
      subject: "chore(release): 1.2.3 (#6)",
      files: { "src/ordinary.ts": "export const ordinary = true;\n" },
      tag: { name: "v2.0.0", annotated: true },
    },
  ]);
  const finding = found.find((f) => f.id === CONTRADICTION);
  expect(finding?.message).toContain("5 of the last 7 commit subjects");
});

test("malformed subject with embedded U+001E and annotated version tag still counts", () => {
  const found = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
      files: { [`src/f${i + 1}.ts`]: `export const x = ${i + 1};\n` },
    })),
    {
      subject: "chore(release): 1.2.3\x1eordinary suffix",
      files: { "src/ordinary.ts": "export const ordinary = true;\n" },
      tag: { name: "v1.2.3", annotated: true },
    },
  ]);
  const finding = found.find((f) => f.id === CONTRADICTION);
  expect(finding?.message).toContain("5 of the last 7 commit subjects");
});

test("release-titled commit changing a dependency alongside a version bump or skipping a version step still counts", () => {
  const withDepChange = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.0.1",
      files: {
        "package.json":
          '{"name":"demo","version":"1.0.1","dependencies":{"evil":"1.0.0"}}\n',
        "CHANGELOG.md": changelogWithVersions(["1.0.1"]),
      },
    },
  ]);
  expect(withDepChange.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );

  const multiStep = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.2.0",
      files: {
        "package.json": '{"name":"demo","version":"1.2.0"}\n',
        "CHANGELOG.md": changelogWithVersions(["1.2.0"]),
      },
    },
  ]);
  expect(multiStep.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );
});

test("release-titled commit changing substantive code or only one release file still counts", () => {
  const withCode = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.0.1",
      files: {
        "package.json": '{"name":"demo","version":"1.0.1"}\n',
        "CHANGELOG.md": changelogWithVersions(["1.0.1"]),
        "src/app.ts": "export const app = 1;\n",
      },
    },
  ]);
  expect(withCode.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );

  const changelogOnly = findingsFromCommits(CHANGELOG_CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.0.1",
      files: { "CHANGELOG.md": changelogWithVersions(["1.0.1"]) },
    },
  ]);
  expect(changelogOnly.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );
});

test("exact Unreleased changelog automation commit is excluded, while an unverified one stays", () => {
  const excluded = findingsFromCommits(CHANGELOG_CONFIG, [
    {
      subject: "ENG-1: a (#1)",
      files: { "changes/a.md": "### Fixed\n\n- A.\n" },
    },
    {
      subject: "ENG-2: b (#2)",
      files: { "changes/b.md": "### Fixed\n\n- B.\n" },
    },
    { subject: "ENG-3: c (#3)" },
    { subject: "ENG-4: d (#4)" },
    { subject: "ENG-5: e (#5)" },
    {
      subject: "docs(changelog): write 2 change note(s) under Unreleased",
      files: {
        "CHANGELOG.md": `${INITIAL_CHANGELOG}\n### Fixed\n\n- A.\n- B.\n`,
        "changes/a.md": null,
        "changes/b.md": null,
      },
    },
  ]);
  expect(excluded.map((f) => f.id)).not.toContain(CONTRADICTION);

  const wrongCount = findingsFromCommits(CHANGELOG_CONFIG, [
    {
      subject: "ENG-1: a (#1)",
      files: { "changes/a.md": "### Fixed\n\n- A.\n" },
    },
    { subject: "ENG-2: b (#2)" },
    { subject: "ENG-3: c (#3)" },
    { subject: "ENG-4: d (#4)" },
    { subject: "ENG-5: e (#5)" },
    {
      subject: "docs(changelog): write 2 change note(s) under Unreleased",
      files: {
        "CHANGELOG.md": `${INITIAL_CHANGELOG}\n### Fixed\n\n- A.\n`,
        "changes/a.md": null,
      },
    },
  ]);
  expect(wrongCount.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );
});

test("configured placeholder files stamped by the release step are excluded, while extra edits count", () => {
  const withPlaceholder = `${CHANGELOG_CONFIG}  placeholders:\n    - files: ["docs/schema.yaml"]\n      from: "since: next"\n      to: "since: {version}"\n`;
  const initial = {
    "package.json": '{"name":"demo","version":"1.0.0"}\n',
    "CHANGELOG.md": INITIAL_CHANGELOG,
    "docs/schema.yaml": "field: a\nsince: next\n",
  };
  const clean = findingsFromCommits(
    withPlaceholder,
    [
      ...Array.from({ length: 5 }, (_, i) => ({
        subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
      })),
      {
        subject: "chore(release): 1.0.1",
        files: {
          "package.json": '{"name":"demo","version":"1.0.1"}\n',
          "CHANGELOG.md": changelogWithVersions(["1.0.1"]),
          "docs/schema.yaml": "field: a\nsince: 1.0.1\n",
        },
      },
    ],
    initial,
  );
  expect(clean.map((f) => f.id)).not.toContain(CONTRADICTION);

  const extraEdit = findingsFromCommits(
    withPlaceholder,
    [
      ...Array.from({ length: 5 }, (_, i) => ({
        subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
      })),
      {
        subject: "chore(release): 1.0.1",
        files: {
          "package.json": '{"name":"demo","version":"1.0.1"}\n',
          "CHANGELOG.md": changelogWithVersions(["1.0.1"]),
          "docs/schema.yaml": "field: tampered\nsince: 1.0.1\n",
        },
      },
    ],
    initial,
  );
  expect(extraEdit.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );
});

test("without changelog.file configured, release-shaped commits stay in the share", () => {
  const found = findingsFromCommits(CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.0.1",
      files: {
        "package.json": '{"name":"demo","version":"1.0.1"}\n',
        "CHANGELOG.md": changelogWithVersions(["1.0.1"]),
      },
    },
  ]);
  expect(found.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );
});

test("shallow history where release file evidence cannot be read counts the commit and reports once", () => {
  const upstream = scratchRepo({
    ".config/jig.yaml": CHANGELOG_CONFIG,
    "package.json": '{"name":"demo","version":"0.9.0"}\n',
    "CHANGELOG.md": INITIAL_CHANGELOG,
  });
  dirs.push(upstream);
  git(upstream, "commit", "--amend", "-q", "-m", "ENG-0: init (#0)");
  const rel1 = commitFiles(
    upstream,
    {
      "package.json": '{"name":"demo","version":"1.0.0"}\n',
      "CHANGELOG.md": changelogWithVersions(["1.0.0"]),
    },
    "chore(release): 1.0.0",
  );
  const rel2 = commitFiles(
    upstream,
    {
      "package.json": '{"name":"demo","version":"1.0.1"}\n',
      "CHANGELOG.md": changelogWithVersions(["1.0.1", "1.0.0"]),
    },
    "chore(release): 1.0.1",
  );
  git(upstream, "tag", "-a", "v1.0.1", "-m", "v1.0.1");
  commitFiles(upstream, { "src/off.ts": "export const o = 1;\n" }, "fix: off");
  for (let i = 1; i <= 3; i++)
    commitFiles(
      upstream,
      { [`src/f${i}.ts`]: `export const n = ${i};\n` },
      `ENG-${i}: change ${i} (#${i})`,
    );

  // Full clone: both release commits verify cleanly, leaving 4/5 >= 80%.
  const full = mkdtempSync(join(tmpdir(), "jig-audit-full-"));
  dirs.push(full);
  git(full, "clone", "-q", `file://${upstream}`, full);
  const fullRun = runScript("config-fit.ts", ["--offline", "--json"], full);
  expect(fullRun.code).toBe(0);
  const fullFindings = (
    JSON.parse(fullRun.out) as {
      findings: { id: string; severity: string; message: string }[];
    }
  ).findings;
  expect(fullFindings.map((f) => f.id)).not.toContain(CONTRADICTION);
  expect(fullFindings.map((f) => f.id)).not.toContain(
    "unchecked:title-pattern-release-evidence",
  );

  // Shallow clone stopping at rel2 (even though tagged v1.0.1): diff cannot be read, so it counts (3/5 < 80%) and is noted once.
  const shallow = mkdtempSync(join(tmpdir(), "jig-audit-shallow-"));
  dirs.push(shallow);
  git(shallow, "clone", "-q", "--depth", "5", `file://${upstream}`, shallow);
  const shallowRun = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    shallow,
  );
  expect(shallowRun.code).toBe(0);
  const shallowFindings = (
    JSON.parse(shallowRun.out) as {
      findings: { id: string; severity: string; message: string }[];
    }
  ).findings;
  expect(
    shallowFindings.find((f) => f.id === CONTRADICTION)?.message,
  ).toContain("3 of the last 5 commit subjects");
  expect(
    shallowFindings.filter(
      (f) => f.id === "unchecked:title-pattern-release-evidence",
    ),
  ).toHaveLength(1);

  // Even when two release commits sit at shallow boundaries (two parents of a merge), the report still notes it once.
  const multi = mkdtempSync(join(tmpdir(), "jig-audit-shallow-multi-"));
  dirs.push(multi);
  git(multi, "clone", "-q", `file://${upstream}`, multi);
  git(multi, "checkout", "-q", "-b", "side", rel1);
  const relSide = commitFiles(
    multi,
    {
      "package.json": '{"name":"demo","version":"1.0.2"}\n',
      "CHANGELOG.md": changelogWithVersions(["1.0.2", "1.0.0"]),
    },
    "chore(release): 1.0.2",
  );
  git(multi, "checkout", "-q", "main");
  git(
    multi,
    "merge",
    "-q",
    "--no-ff",
    "-s",
    "ours",
    "-m",
    "merge side",
    "side",
  );
  git(multi, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(multi, ".git", "shallow"), `${rel2}\n${relSide}\n`);
  const multiRun = runScript("config-fit.ts", ["--offline", "--json"], multi);
  expect(multiRun.code).toBe(0);
  const multiFindings = (
    JSON.parse(multiRun.out) as {
      findings: { id: string; severity: string; message: string }[];
    }
  ).findings;
  expect(multiFindings.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "3 of the last 6 commit subjects",
  );
  expect(
    multiFindings.filter(
      (f) => f.id === "unchecked:title-pattern-release-evidence",
    ),
  ).toHaveLength(1);
});
