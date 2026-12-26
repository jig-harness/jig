/**
 * The pull-request conventions (`scripts/lib/pr-conventions.ts`): the base an
 * item's labels choose, and the commit prefix, as
 * `pull_requests` declares them and the policy parser refuses them.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baseSource,
  chooseBase,
  detectTitleFormat,
  parseBaseRules,
  renderCommitPrefix,
} from "../../../plugin/shared/drive/pr-conventions.ts";
import { parsePrPolicy } from "../../../plugin/shared/drive/pr-policy.ts";

const policy = (section: Record<string, unknown>) =>
  parsePrPolicy({ pull_requests: section });

const RULES = [
  {
    when: { labels: ["fixversion:2.4", "fixversion:2.4.1"] },
    base: "release/2.4",
  },
  { when: { labels: ["fixversion:2.3"] }, base: "release/2.3" },
];

describe("base rules", () => {
  it("refuses a dot-leading or .lock component anywhere in a base", () => {
    for (const base of ["release/.hidden", "release.lock/2.4", "a/b.lock"])
      expect(() =>
        parseBaseRules([{ when: { labels: ["x"] }, base }]),
      ).toThrow();
  });

  it("reads the rules in order", () => {
    expect(policy({ base_rules: RULES }).baseRules).toEqual([
      {
        when: { labels: ["fixversion:2.4", "fixversion:2.4.1"] },
        base: "release/2.4",
      },
      { when: { labels: ["fixversion:2.3"] }, base: "release/2.3" },
    ]);
    expect(policy({}).baseRules).toEqual([]);
  });

  it("chooses the first rule one of whose labels the item carries, in any case", () => {
    const rules = parseBaseRules([
      ...RULES,
      { when: { labels: ["HotFix"] }, base: "release/2.3" },
    ]);
    expect(chooseBase(rules, ["hotfix"], "main").rule).toEqual({
      index: 2,
      label: "hotfix",
    });
    const chosen = chooseBase(rules, ["bug", "FixVersion:2.4.1"], "main");
    expect(chosen).toEqual({
      base: "release/2.4",
      rule: { index: 0, label: "FixVersion:2.4.1" },
    });
    expect(baseSource(chosen)).toBe(
      "pull_requests.base_rules[0], for the item's label FixVersion:2.4.1",
    );
    expect(
      chooseBase(rules, ["hotfix", "fixversion:2.3"], "main").rule,
    ).toEqual({ index: 1, label: "fixversion:2.3" });
  });

  it("falls back to the integration branch", () => {
    const chosen = chooseBase(parseBaseRules(RULES), ["bug"], "main");
    expect(chosen).toEqual({ base: "main", rule: null });
    expect(baseSource(chosen)).toBe("the integration branch");
  });

  it.each([
    [{ when: { labels: ["x"] }, base: "release/2.4" }, /must be a list/],
    [[{ base: "release/2.4" }], /base_rules\[0\]\.when must be a mapping/],
    [
      [{ when: { labels: [] }, base: "r" }],
      /when\.labels must be a nonempty list/,
    ],
    [[{ when: { labels: ["x"], paths: ["a"] }, base: "r" }], /labels only/],
    [
      [{ when: { labels: ["x"] }, base: "r", else: "main" }],
      /else is not a known field/,
    ],
    [[{ when: { labels: ["x"] } }], /base must be a branch name/],
    [[{ when: { labels: ["x"] }, base: "-r" }], /base must be a branch name/],
    [
      [{ when: { labels: ["x"] }, base: "release/../x" }],
      /base must be a branch name/,
    ],
    [
      [{ when: { labels: ["x"] }, base: "release 2.4" }],
      /base must be a branch name/,
    ],
    [
      [{ when: { labels: ["x"] }, base: "release/" }],
      /base must be a branch name/,
    ],
  ])("refuses %j", (raw, message) => {
    expect(() => policy({ base_rules: raw })).toThrow(message);
  });
});

describe("commit prefix", () => {
  it("is none by default and read with {key}", () => {
    expect(policy({}).commitPrefix).toBeNull();
    expect(policy({ commit_prefix: "{key}: " }).commitPrefix).toBe("{key}: ");
    expect(renderCommitPrefix("{key}: ", "ENG-12")).toBe("ENG-12: ");
  });

  it.each([
    [{ commit_prefix: "ENG: " }, /must contain \{key\}/],
    [{ commit_prefix: "{slug}: " }, /unknown placeholder \{slug\}/],
    [{ commit_prefix: "{key}\n" }, /one line/],
    [{ commit_prefix: 12 }, /nonempty string/],
  ])("refuses %j", (section, message) => {
    expect(() => policy(section)).toThrow(message);
  });
});

describe("detectTitleFormat release evidence", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function makeRepo(
    commits: {
      subject: string;
      files?: Record<string, string>;
      tag?: string;
    }[],
  ): string {
    const repo = mkdtempSync(join(tmpdir(), "jig-detect-title-"));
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
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content);
      }
      runGit("add", "-A");
      runGit("commit", "-q", "--allow-empty", "-m", c.subject);
      if (c.tag) runGit("tag", c.tag);
    }
    return repo;
  }

  it("counts an ordinary commit with a release-shaped title when it has no release evidence", async () => {
    const repo = makeRepo([
      { subject: "feat: add a", files: { "src/a.ts": "1\n" } },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      { subject: "chore(release): 1.2.3 (#6)", files: { "src/e.ts": "5\n" } },
    ]);
    const detected = await detectTitleFormat(
      repo,
      { titleFormat: null },
      "main",
    );
    expect(detected.value).toBe("conventional");
  });

  it("counts a release-titled commit that touches substantive code alongside version and changelog", async () => {
    const repo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": "# Log\n",
        },
      },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.0.1",
        files: {
          "package.json": '{"version":"1.0.1"}\n',
          "CHANGELOG.md": "## 1.0.1\n",
          "src/extra.ts": "5\n",
        },
      },
    ]);
    const detected = await detectTitleFormat(
      repo,
      { titleFormat: null },
      "main",
    );
    expect(detected.value).toBe("conventional");
  });

  it("excludes release commits backed by a release tag or version-and-changelog diff", async () => {
    const freeRepo = makeRepo([
      { subject: "Update readme", files: { "README.md": "1\n" } },
      { subject: "Fix login", files: { "src/login.ts": "1\n" } },
      { subject: "Add tests", files: { "src/test.ts": "1\n" } },
      { subject: "Trim output", files: { "src/out.ts": "1\n" } },
      { subject: "Drop old flag", files: { "src/flag.ts": "1\n" } },
      ...Array.from({ length: 10 }, (_, i) => ({
        subject: `chore(release): 1.0.${i + 1}`,
        tag: `v1.0.${i + 1}`,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        subject: `chore(release): 1.1.${i + 1}`,
        files: {
          "package.json": `{"version":"1.1.${i + 1}"}\n`,
          "CHANGELOG.md": `## 1.1.${i + 1}\n`,
        },
      })),
    ]);
    expect(
      (await detectTitleFormat(freeRepo, { titleFormat: null }, "main")).value,
    ).toBe("free");

    const taggedDrop = makeRepo([
      { subject: "feat: a", files: { "src/a.ts": "1\n" } },
      { subject: "fix: b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: d", files: { "src/d.ts": "4\n" } },
      { subject: "chore(release): 1.0.0", tag: "v1.0.0" },
    ]);
    expect(
      (await detectTitleFormat(taggedDrop, { titleFormat: null }, "main"))
        .value,
    ).toBe("free");

    const diffDrop = makeRepo([
      {
        subject: "feat: a",
        files: {
          "package.json": '{"version":"0.9.0"}\n',
          "CHANGELOG.md": "# Log\n",
        },
      },
      { subject: "fix: b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.0.0",
        files: {
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": "## 1.0.0\n",
        },
      },
    ]);
    expect(
      (await detectTitleFormat(diffDrop, { titleFormat: null }, "main")).value,
    ).toBe("free");
  });

  it("counts an untagged release commit at a shallow boundary as ordinary and notes it in source", async () => {
    const upstream = makeRepo([
      {
        subject: "init",
        files: {
          "package.json": '{"version":"0.9.0"}\n',
          "CHANGELOG.md": "# Log\n",
        },
      },
      {
        subject: "chore(release): 1.0.0",
        files: {
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": "## 1.0.0\n",
        },
      },
      { subject: "feat: a", files: { "src/a.ts": "1\n" } },
      { subject: "fix: b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: d", files: { "src/d.ts": "4\n" } },
    ]);
    const shallow = mkdtempSync(join(tmpdir(), "jig-detect-shallow-"));
    dirs.push(shallow);
    const r = spawnSync(
      "git",
      ["clone", "-q", "--depth", "5", `file://${upstream}`, shallow],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
    const detected = await detectTitleFormat(
      shallow,
      { titleFormat: null },
      "main",
    );
    expect(detected.value).toBe("conventional");
    expect(detected.source).toContain("shallow history");
  });
});
