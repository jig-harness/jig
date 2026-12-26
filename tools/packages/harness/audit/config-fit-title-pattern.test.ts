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
  files?: Record<string, string>;
  tag?: string;
}

function findingsFromCommits(
  config: string,
  commits: SpecCommit[],
  initialFiles: Record<string, string> = {},
): { id: string; severity: string; message: string }[] {
  const dir = scratchRepo({ ".config/jig.yaml": config, ...initialFiles });
  dirs.push(dir);
  for (const c of commits) {
    commitFiles(dir, c.files ?? {}, c.subject);
    if (c.tag) git(dir, "tag", c.tag);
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

test("20 pattern-following squash merges and 10 evidenced release commits raise no contradiction", () => {
  const commits: SpecCommit[] = [];
  for (let i = 1; i <= 20; i++) {
    commits.push({
      subject: `ENG-${i}: change ${i} (#${i})`,
      files: { [`src/f${i}.ts`]: `export const n = ${i};\n` },
    });
    if (i % 2 === 0) {
      const n = i / 2;
      // Mix release-tag evidence and version-file + changelog diff evidence.
      commits.push(
        n <= 5
          ? {
              subject: `chore(release): 1.0.${n}`,
              files: {
                "package.json": `{"version":"1.0.${n}"}\n`,
                "CHANGELOG.md": `## 1.0.${n}\n`,
                [`changes/n${n}.md`]: `note ${n}\n`,
              },
            }
          : {
              subject:
                n === 10
                  ? "chore(release): 1.0.10 (#29)"
                  : `chore(release): 1.0.${n}`,
              tag: `v1.0.${n}`,
            },
      );
    }
  }
  const found = findingsFromCommits(CONFIG, commits);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
  expect(found.map((f) => f.id)).not.toContain("unchecked:title-pattern");
});

test("too few non-release subjects is reported as unchecked", () => {
  const commits: SpecCommit[] = [
    { subject: "ENG-1: a (#1)" },
    { subject: "ENG-2: b (#2)" },
    { subject: "ENG-3: c (#3)" },
    ...Array.from({ length: 10 }, (_, i) => ({
      subject: `chore(release): 1.0.${i + 1}`,
      tag: `v1.0.${i + 1}`,
    })),
  ];
  const found = findingsFromCommits(CONFIG, commits);
  expect(found.map((f) => f.id)).toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("26 evidenced release commits ahead of 5 pattern-following commits still judge the pattern", () => {
  const commits: SpecCommit[] = [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    ...Array.from({ length: 26 }, (_, i) => ({
      subject: `chore(release): 1.0.${i + 1}`,
      files: {
        "package.json": `{"version":"1.0.${i + 1}"}\n`,
        "CHANGELOG.md": `## 1.0.${i + 1}\n`,
      },
    })),
  ];
  const found = findingsFromCommits(CONFIG, commits);
  expect(found.map((f) => f.id)).not.toContain("unchecked:title-pattern");
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("only the newest 30 eligible subjects are judged after skipping release commits", () => {
  const commits: SpecCommit[] = [
    ...Array.from({ length: 10 }, (_, i) => ({ subject: `old off ${i + 1}` })),
    ...Array.from({ length: 30 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `chore(release): 1.0.${i + 1}`,
      tag: `v1.0.${i + 1}`,
    })),
  ];
  const found = findingsFromCommits(CONFIG, commits);
  expect(found.map((f) => f.id)).not.toContain(CONTRADICTION);
});

test("an ordinary commit with a release-shaped title and no release evidence still counts", () => {
  const found = findingsFromCommits(CONFIG, [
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

test("a release-titled commit that also changes substantive code or only one release file still counts", () => {
  const withCode = findingsFromCommits(CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.2.3",
      files: {
        "package.json": '{"version":"1.2.3"}\n',
        "CHANGELOG.md": "## 1.2.3\n",
        "src/app.ts": "export const app = 1;\n",
      },
    },
  ]);
  expect(withCode.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );

  const changelogOnly = findingsFromCommits(CONFIG, [
    ...Array.from({ length: 5 }, (_, i) => ({
      subject: `ENG-${i + 1}: change ${i + 1} (#${i + 1})`,
    })),
    {
      subject: "chore(release): 1.2.4",
      files: { "CHANGELOG.md": "## 1.2.4\n" },
    },
  ]);
  expect(changelogOnly.find((f) => f.id === CONTRADICTION)?.message).toContain(
    "5 of the last 7 commit subjects",
  );
});

test("shallow history where release file evidence cannot be read counts the commit and reports once", () => {
  const upstream = scratchRepo({
    ".config/jig.yaml": CONFIG,
    "package.json": '{"version":"0.9.0"}\n',
    "CHANGELOG.md": "# Changelog\n",
  });
  dirs.push(upstream);
  git(upstream, "commit", "--amend", "-q", "-m", "ENG-0: init (#0)");
  const rel1 = commitFiles(
    upstream,
    { "package.json": '{"version":"1.0.0"}\n', "CHANGELOG.md": "## 1.0.0\n" },
    "chore(release): 1.0.0",
  );
  const rel2 = commitFiles(
    upstream,
    { "package.json": '{"version":"1.0.1"}\n', "CHANGELOG.md": "## 1.0.1\n" },
    "chore(release): 1.0.1",
  );
  commitFiles(upstream, { "src/off.ts": "export const o = 1;\n" }, "fix: off");
  for (let i = 1; i <= 3; i++)
    commitFiles(
      upstream,
      { [`src/f${i}.ts`]: `export const n = ${i};\n` },
      `ENG-${i}: change ${i} (#${i})`,
    );

  // Full clone: both release commits have readable version+changelog diffs, leaving 4/5 >= 80%.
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

  // Shallow clone stopping at rel2: rel2's diff cannot be read, so it counts (3/5 < 80%) and is noted once.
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
    { "package.json": '{"version":"1.0.2"}\n', "CHANGELOG.md": "## 1.0.2\n" },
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
