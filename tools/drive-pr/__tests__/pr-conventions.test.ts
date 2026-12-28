/**
 * The pull-request conventions (`scripts/lib/pr-conventions.ts`): the base an
 * item's labels choose, and the commit prefix, as
 * `pull_requests` declares them and the policy parser refuses them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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

const INITIAL_CHANGELOG =
  "# Changelog\n\nAll notable changes follow Keep a Changelog.\n\n## [Unreleased]\n";

const CHANGELOG_YAML = "changelog:\n  file: CHANGELOG.md\n";

function changelogWith(versions: string[]): string {
  const body = versions
    .map((v) => `## [${v}] - 2026-01-01\n\n### Fixed\n\n- Release ${v}.\n`)
    .join("\n");
  return `${INITIAL_CHANGELOG}\n${body}`;
}

describe("detectTitleFormat release verification", () => {
  const dirs: string[] = [];
  let savedOverlay: string | undefined;
  beforeEach(() => {
    savedOverlay = process.env.JIG_OVERLAY;
    delete process.env.JIG_OVERLAY;
  });
  afterEach(() => {
    if (savedOverlay === undefined) delete process.env.JIG_OVERLAY;
    else process.env.JIG_OVERLAY = savedOverlay;
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function makeRepo(
    commits: {
      subject: string;
      files?: Record<string, string | null>;
      tag?: { name: string; annotated?: boolean };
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
        if (content === null) rmSync(full, { force: true });
        else {
          mkdirSync(join(full, ".."), { recursive: true });
          writeFileSync(full, content);
        }
      }
      runGit("add", "-A");
      runGit("commit", "-q", "--allow-empty", "-m", c.subject);
      if (c.tag) {
        if (c.tag.annotated) runGit("tag", "-a", c.tag.name, "-m", c.tag.name);
        else runGit("tag", c.tag.name);
      }
    }
    return repo;
  }

  it("counts an ordinary commit with a release-shaped title when it has no release changes", async () => {
    const repo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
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

  it("counts an ordinary squash updating a dependency and Unreleased notes without bumping version", async () => {
    const repo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.2.3 (#6)",
        files: {
          "package.json":
            '{"version":"1.0.0","dependencies":{"foo":"1.0.1"}}\n',
          "CHANGELOG.md": `${INITIAL_CHANGELOG}\n### Changed\n\n- Bump foo.\n`,
        },
      },
    ]);
    expect(
      (await detectTitleFormat(repo, { titleFormat: null }, "main")).value,
    ).toBe("conventional");
  });

  it("counts an ordinary source edit with release-shaped title and an annotated version tag", async () => {
    const repo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.2.3 (#6)",
        files: { "src/e.ts": "5\n" },
        tag: { name: "v2.0.0", annotated: true },
      },
    ]);
    expect(
      (await detectTitleFormat(repo, { titleFormat: null }, "main")).value,
    ).toBe("conventional");
  });

  it("counts a malformed subject with embedded U+001E and annotated tag", async () => {
    const repo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.2.3\x1esuffix",
        files: { "src/e.ts": "5\n" },
        tag: { name: "v1.2.3", annotated: true },
      },
    ]);
    expect(
      (await detectTitleFormat(repo, { titleFormat: null }, "main")).value,
    ).toBe("conventional");
  });

  it("counts a release-titled commit that edits dependencies alongside a version bump or skips versions", async () => {
    const depRepo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.0.1",
        files: {
          "package.json":
            '{"version":"1.0.1","dependencies":{"evil":"1.0.0"}}\n',
          "CHANGELOG.md": changelogWith(["1.0.1"]),
        },
      },
    ]);
    expect(
      (await detectTitleFormat(depRepo, { titleFormat: null }, "main")).value,
    ).toBe("conventional");

    const skipRepo = makeRepo([
      {
        subject: "feat: add a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "fix: fix b", files: { "src/b.ts": "2\n" } },
      { subject: "docs: doc c", files: { "src/c.ts": "3\n" } },
      { subject: "chore: tidy d", files: { "src/d.ts": "4\n" } },
      {
        subject: "chore(release): 1.2.0",
        files: {
          "package.json": '{"version":"1.2.0"}\n',
          "CHANGELOG.md": changelogWith(["1.2.0"]),
        },
      },
    ]);
    expect(
      (await detectTitleFormat(skipRepo, { titleFormat: null }, "main")).value,
    ).toBe("conventional");
  });

  it("excludes exact release, Unreleased, and placeholder commits without inflating conventional fit", async () => {
    const released: string[] = [];
    const freeRepo = makeRepo([
      {
        subject: "Update readme",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "Fix login", files: { "src/login.ts": "1\n" } },
      { subject: "Add tests", files: { "src/test.ts": "1\n" } },
      { subject: "Trim output", files: { "src/out.ts": "1\n" } },
      { subject: "Drop old flag", files: { "src/flag.ts": "1\n" } },
      ...Array.from({ length: 20 }, (_, i) => {
        const version = `1.0.${i + 1}`;
        released.unshift(version);
        return {
          subject: `chore(release): ${version}`,
          files: {
            "package.json": `{"version":"${version}"}\n`,
            "CHANGELOG.md": changelogWith(released),
          },
        };
      }),
    ]);
    expect(
      (await detectTitleFormat(freeRepo, { titleFormat: null }, "main")).value,
    ).toBe("free");

    // A genuine release commit must not inflate 7/9 into 8/10.
    const inflateRepo = makeRepo([
      {
        subject: "feat: 1",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "feat: 2" },
      { subject: "feat: 3" },
      { subject: "feat: 4" },
      { subject: "feat: 5" },
      { subject: "feat: 6" },
      { subject: "feat: 7" },
      { subject: "Update docs" },
      { subject: "Fix typo" },
      {
        subject: "chore(release): 1.0.1",
        files: {
          "package.json": '{"version":"1.0.1"}\n',
          "CHANGELOG.md": changelogWith(["1.0.1"]),
        },
      },
    ]);
    expect(
      (await detectTitleFormat(inflateRepo, { titleFormat: null }, "main"))
        .value,
    ).toBe("free");

    // Exact Unreleased commit deleting 2 notes is excluded.
    const unreleasedRepo = makeRepo([
      {
        subject: "feat: a",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
          "changes/a.md": "### Added\n\n- A.\n",
        },
      },
      {
        subject: "fix: b",
        files: { "changes/b.md": "### Fixed\n\n- B.\n" },
      },
      { subject: "docs: c" },
      { subject: "chore: d" },
      {
        subject: "docs(changelog): write 2 change note(s) under Unreleased",
        files: {
          "CHANGELOG.md": `${INITIAL_CHANGELOG}\n### Added\n\n- A.\n`,
          "changes/a.md": null,
          "changes/b.md": null,
        },
      },
    ]);
    expect(
      (await detectTitleFormat(unreleasedRepo, { titleFormat: null }, "main"))
        .value,
    ).toBe("free");

    // Configured placeholder file stamped by the release step is excluded.
    const placeholderRepo = makeRepo([
      {
        subject: "feat: a",
        files: {
          ".config/jig.yaml": `${CHANGELOG_YAML}  placeholders:\n    - files: ["docs/schema.yaml"]\n      from: "since: next"\n      to: "since: {version}"\n`,
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
          "docs/schema.yaml": "since: next\n",
        },
      },
      { subject: "fix: b" },
      { subject: "docs: c" },
      { subject: "chore: d" },
      {
        subject: "chore(release): 1.0.1",
        files: {
          "package.json": '{"version":"1.0.1"}\n',
          "CHANGELOG.md": changelogWith(["1.0.1"]),
          "docs/schema.yaml": "since: 1.0.1\n",
        },
      },
    ]);
    expect(
      (await detectTitleFormat(placeholderRepo, { titleFormat: null }, "main"))
        .value,
    ).toBe("free");
  });

  it("honors JIG_OVERLAY for custom release settings just like audit", async () => {
    const repo = makeRepo([
      {
        subject: "feat: a",
        files: {
          "plugin/plugin.json": '{"version":"1.0.0"}\n',
          "docs/CHANGES.md": INITIAL_CHANGELOG,
        },
      },
      { subject: "fix: b" },
      { subject: "docs: c" },
      { subject: "chore: d" },
      {
        subject: "chore(release): 1.0.1",
        files: {
          "plugin/plugin.json": '{"version":"1.0.1"}\n',
          "docs/CHANGES.md": changelogWith(["1.0.1"]),
        },
      },
    ]);
    const overlayDir = mkdtempSync(join(tmpdir(), "jig-overlay-title-"));
    dirs.push(overlayDir);
    const overlayFile = join(overlayDir, "jig.yaml");
    writeFileSync(
      overlayFile,
      "changelog:\n  file: docs/CHANGES.md\n  version:\n    files:\n      - { path: plugin/plugin.json, key: version }\n",
    );
    const prev = process.env.JIG_OVERLAY;
    try {
      process.env.JIG_OVERLAY = overlayFile;
      expect(
        (await detectTitleFormat(repo, { titleFormat: null }, "main")).value,
      ).toBe("free");
    } finally {
      if (prev === undefined) delete process.env.JIG_OVERLAY;
      else process.env.JIG_OVERLAY = prev;
    }
  });

  it("counts a release commit at a shallow boundary as ordinary even when tagged and notes it in source", async () => {
    const upstream = makeRepo([
      {
        subject: "init",
        files: {
          ".config/jig.yaml": CHANGELOG_YAML,
          "package.json": '{"version":"0.9.0"}\n',
          "CHANGELOG.md": INITIAL_CHANGELOG,
        },
      },
      {
        subject: "chore(release): 1.0.0",
        files: {
          "package.json": '{"version":"1.0.0"}\n',
          "CHANGELOG.md": changelogWith(["1.0.0"]),
        },
        tag: { name: "v1.0.0", annotated: true },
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
