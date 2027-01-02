/**
 * Multi-product changelog guard and review-regression tests (#5883):
 * credit-format branch checks, tag-versioned check-changelog, multi-product
 * after_version release PR tolerance, cross-product record collisions,
 * pre-release refusals, top-level tagPrefix null, Jig's bundled harness
 * release_paths and held hub, failed-check tag refusal, and planted-fault
 * guards.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkBranch } from "../../../../packages/harness/src/skills/changelog/check.ts";
import { isMultiTagPlan } from "../../../../packages/harness/src/skills/changelog/multi-tag.ts";
import { planTags } from "../../../../packages/harness/src/skills/changelog/tag.ts";
import { parseNote } from "../../../../plugin/shared/changelog/change-notes.ts";
import {
  loadChangelogConfig,
  parseChangelogSection,
  resolve as resolveConfig,
} from "../../../../plugin/shared/changelog/config.ts";
import { formatOf } from "../../../../plugin/shared/changelog/formats.ts";
import { workingTree } from "../../../../plugin/shared/changelog/notes-dir.ts";
import { matchesProductReleasePaths } from "../../../../plugin/shared/changelog/products.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import { checkChangelog } from "../../../../scripts/check-changelog.ts";
import {
  cleanEnv,
  commit,
  git,
  gitAt,
  repository,
  temporary,
} from "./scratch.ts";
import { fake, passed } from "./tag-fixture.ts";

const SCRIPTS = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/changelog",
);

const EMPTY_PRODUCT_CHANGELOG = `# Changelog

All notable changes to this product will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
`;

const PLUGIN_CHANGELOG = `# Changelog

All notable changes to the plugin will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.442.6] - 2026-12-21

### Fixed

- Prior release.

[Unreleased]: https://example.com/r/compare/v0.442.6...HEAD
[0.442.6]: https://example.com/r/releases/tag/v0.442.6
`;

const MULTI_CONFIG = (extraHub = "      held: true\n") => `changelog:
  format: keep-a-changelog
  consumer_actions: true
  products:
    plugin:
      file: CHANGELOG.md
      tag_prefix: v
      version: { tags: true }
      first_version: 0.500.0
      release_paths: [plugin/]
      exclude_paths: ["**/__tests__/**", "**/*.test.ts", "plugin/AGENTS.md"]
      consumer_actions_record: plugin/consumer-actions.json
    harness:
      file: packages/harness/CHANGELOG.md
      tag_prefix: harness-v
      version: { tags: true }
      first_version: 0.500.0
      release_paths: [packages/harness/, packages/dispatcher/]
      exclude_paths: ["**/*.md", "**/__tests__/**", "**/*.test.ts"]
    hub:
      file: packages/hub/CHANGELOG.md
      tag_prefix: hub-v
      version: { tags: true }
      first_version: 0.500.0
${extraHub}      release_paths: [packages/hub/]
      exclude_paths: ["**/*.md", "**/__tests__/**", "**/*.test.ts"]
`;

function multiRepo(
  extraFiles: Record<string, string> = {},
  extraHub = "      held: true\n",
): string {
  return repository({
    ".config/jig.yaml": MULTI_CONFIG(extraHub),
    "CHANGELOG.md": PLUGIN_CHANGELOG,
    "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    "packages/hub/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    "plugin/.claude-plugin/plugin.json":
      '{"name":"jig","version":"0.0.0-dev"}\n',
    "packages/harness/src/main.ts": "export const h = 1;\n",
    "packages/dispatcher/src/run.ts": "export const d = 1;\n",
    "packages/hub/src/server.ts": "export const s = 1;\n",
    ...extraFiles,
  });
}

function runCli(
  script: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  const result = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd,
    env: cleanEnv({ JIG_HOME: temporary("mpg-home-"), ...env }),
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

afterEach(() => {
  setSystemTime();
});

describe("multi-product changelog guards (#5883)", () => {
  test("credit-format products in multi-product check enforce breaking bump, single notice, and bot authors", () => {
    const ccChangelog = (name: string, ver: string) =>
      `# Changelog\n\nAll notable changes to ${name} will be documented in this file.\n\nThe format is based on [Common Changelog](https://common-changelog.org).\n\n## [${ver}] - 2026-01-01\n\n### Added\n\n- Initial release.\n`;
    const root = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  products:",
        "    cli:",
        "      file: CHANGELOG.md",
        "      format: common-changelog",
        "      tag_prefix: v",
        "      version: { tags: true }",
        "      authors: true",
        "      release_paths: [src/cli/]",
        "    sdk:",
        "      file: packages/sdk/CHANGELOG.md",
        "      format: common-changelog",
        "      tag_prefix: sdk-v",
        "      version: { tags: true }",
        "      authors: true",
        "      release_paths: [src/sdk/]",
      ].join("\n"),
      "CHANGELOG.md": ccChangelog("cli", "1.0.0"),
      "packages/sdk/CHANGELOG.md": ccChangelog("sdk", "1.0.0"),
      "changes/existing-notice.md": [
        "---",
        "release:",
        "  cli: minor",
        "---",
        "",
        "Existing release summary.",
        "",
        "### Added",
        "",
        "- Existing feature.",
        "",
      ].join("\n"),
    });
    git(root, "remote", "add", "origin", "https://github.com/example/repo.git");
    git(root, "checkout", "-qb", "feat/cc-check");
    commit(
      root,
      {
        "src/cli/index.ts": "export const x = 1;\n",
        "changes/breaking-and-notice.md": [
          "---",
          "release:",
          "  cli: patch",
          "---",
          "",
          "Second release summary.",
          "",
          "### Changed",
          "",
          "- **Breaking:** removed old flag.",
          "",
        ].join("\n"),
      },
      "feat: breaking change on patch with second summary",
    );
    writeFileSync(
      join(root, "changes/bot-note.md"),
      "---\nrelease:\n  sdk: patch\n---\n\n### Fixed\n\n- Bot fix.\n",
    );
    git(root, "add", "changes/bot-note.md");
    gitAt(
      root,
      {
        GIT_AUTHOR_NAME: "dependabot[bot]",
        GIT_AUTHOR_EMAIL: "dependabot[bot]@users.noreply.github.com",
        GIT_COMMITTER_NAME: "dependabot[bot]",
        GIT_COMMITTER_EMAIL: "dependabot[bot]@users.noreply.github.com",
      },
      "commit",
      "-qm",
      "chore: bot fix",
    );
    const res = checkBranch(root, "main", { JIG_HOME: temporary("mp-cc-") });
    expect(res.findings.some((f) => f.includes("**Breaking:**"))).toBe(true);
    expect(res.findings.some((f) => f.includes("one notice"))).toBe(true);
    expect(res.findings.some((f) => f.includes("authors:"))).toBe(true);
  });

  test("scripts/check-changelog.ts verifies tag-versioned products' newest git tag has a changelog section", () => {
    const root = repository({
      ".config/jig.yaml": MULTI_CONFIG(),
      "CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/hub/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    });
    git(root, "tag", "v0.442.6");
    const code = checkChangelog(root, {
      JIG_HOME: temporary("mp-chk-"),
      JIG_CHANGE_NOTES_BASE: "main",
    });
    expect(code).toBe(1);
  });

  test("multi-product release PR after_version tolerance covers every released product's version", () => {
    setSystemTime(new Date("2027-01-05T12:00:00Z"));
    const cfg = [
      "changelog:",
      "  after_version: 'true'",
      "  release:",
      "    push: pull-request",
      "  products:",
      "    plugin:",
      "      file: CHANGELOG.md",
      "      format: keep-a-changelog",
      "      tag_prefix: v",
      "      version: { tags: true }",
      "    harness:",
      "      file: packages/harness/CHANGELOG.md",
      "      format: keep-a-changelog",
      "      tag_prefix: harness-v",
      "      version: { tags: true }",
    ].join("\n");
    const root = repository({
      ".config/jig.yaml": cfg,
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/harness/CHANGELOG.md": [
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "## [1.0.0] - 2026-12-20",
        "",
        "### Added",
        "",
        "- Initial harness.",
        "",
      ].join("\n"),
      "generated-lock.txt": "plugin=0.442.6\nharness=1.0.0\n",
      "changes/both.md":
        "---\nrelease:\n  plugin: patch\n  harness: minor\n---\n\n### Added\n\n- Both updated.\n",
    });
    git(root, "checkout", "-qb", "changelog-release");
    const out = runCli("release.ts", ["--date", "2027-01-03", "--json"], root, {
      JIG_HOME: temporary("mp-av-"),
    });
    expect(out.code).toBe(0);
    commit(
      root,
      { "generated-lock.txt": "plugin=0.442.7\nharness=1.1.0\n" },
      "chore(release): release both",
    );
    const prCheck = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mp-av2-") },
      true,
      "changelog-release",
    );
    expect(prCheck.findings).toEqual([]);
  });

  test("resolveConfig refuses cross-product consumer_actions_record collision with another product's files", () => {
    const root = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  products:",
        "    a:",
        "      file: CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: v",
        "      version: { tags: true }",
        "    b:",
        "      file: packages/b/CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: b-v",
        "      version: { tags: true }",
        "      consumer_actions_record: CHANGELOG.md",
      ].join("\n"),
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/b/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    });
    const cfg = loadChangelogConfig(root, { JIG_HOME: temporary("mp-col-") });
    expect(cfg).not.toBeNull();
    expect(() =>
      resolveConfig(root, cfg as NonNullable<typeof cfg>, workingTree(root)),
    ).toThrow(/collides/);
  });

  test("multi-product release fails loudly on pre-release version instead of omitting the product from JSON", () => {
    const root = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  products:",
        "    alpha:",
        "      file: CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: v",
        "      version: { tags: true }",
      ].join("\n"),
      "CHANGELOG.md": [
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "## [1.0.0-rc.1] - 2026-12-20",
        "",
        "### Added",
        "",
        "- Pre-release.",
        "",
      ].join("\n"),
      "changes/n.md":
        "---\nrelease:\n  alpha: patch\n---\n\n### Fixed\n\n- Pre-release fix.\n",
    });
    const out = runCli("release.ts", ["--date", "2027-01-03", "--json"], root, {
      JIG_HOME: temporary("mp-pre-"),
    });
    expect(out.code).toBe(1);
    expect(out.err).toContain("cannot bump `1.0.0-rc.1`");
  });

  test("multi-product tag plan sets top-level tagPrefix to null instead of the first product's prefix", () => {
    const root = repository({
      ".config/jig.yaml": `${MULTI_CONFIG()}ci:\n  required_checks: []\n`,
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/hub/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    });
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const plan = planTags(
      root,
      { hosting: fake({}), tags: () => new Set(["v0.442.6"]) },
      { JIG_HOME: temporary("mp-tp3-") },
    );
    expect(plan).not.toBeNull();
    expect(plan?.tagPrefix).toBeNull();
  });

  test("Jig's new harness and hub changelogs include initial Unreleased links so lint passes after first 0.500.0 release", () => {
    const repoRoot = join(import.meta.dir, "../../../..");
    const harnessCh = readFileSync(
      join(repoRoot, "packages/harness/CHANGELOG.md"),
      "utf8",
    );
    const hubCh = readFileSync(
      join(repoRoot, "packages/hub/CHANGELOG.md"),
      "utf8",
    );
    const root = repository({
      ".config/jig.yaml": MULTI_CONFIG(""),
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/harness/CHANGELOG.md": harnessCh,
      "packages/hub/CHANGELOG.md": hubCh,
      "changes/first.md":
        "---\nrelease:\n  harness: minor\n  hub: minor\n---\n\n### Added\n\n- Initial release.\n",
    });
    const rel = runCli("release.ts", ["--date", "2027-01-03", "--json"], root);
    expect(rel.code, rel.err).toBe(0);
    const lint = runCli("lint.ts", ["--json"], root);
    expect(lint.code, lint.err).toBe(0);
    const parsed = JSON.parse(lint.out);
    expect(parsed.products.harness.findings).toEqual([]);
    expect(parsed.products.hub.findings).toEqual([]);
  });

  test("Jig's own .config/jig.yaml holds hub back and covers all bundled harness inputs including lib/retry, eligibility, source-bindings, dispatcher, and plugin manifest", () => {
    const repoRoot = join(import.meta.dir, "../../../..");
    const cfg = loadChangelogConfig(repoRoot, {
      JIG_HOME: temporary("mp-own-"),
    });
    expect(cfg?.products).toBeDefined();
    const byName = new Map(cfg?.products?.map((p) => [p.name, p]));
    const hub = byName.get("hub");
    const harness = byName.get("harness");
    expect(hub?.held).toBe(true);
    expect(harness?.held).toBe(false);
    if (!harness) throw new Error("harness product missing");
    for (const file of [
      "lib/retry/retry.ts",
      "packages/dispatcher/src/main.ts",
      "packages/hub/src/core/eligibility/glob.ts",
      "packages/hub/src/core/source-bindings/read.ts",
      "packages/hub/src/adapters/source-bindings/github.ts",
      "plugin/.claude-plugin/plugin.json",
    ]) {
      expect(
        matchesProductReleasePaths(file, harness),
        `harness must cover ${file}`,
      ).toBe(true);
    }
  });

  test("multi-product tag plan refuses to tag a product whose releasing commit failed checks", () => {
    const root = multiRepo({
      "changes/h.md":
        "---\nrelease:\n  harness: minor\n---\n\n### Added\n\n- Harness change.\n",
    });
    const rel = runCli("release.ts", ["--date", "2027-01-03", "--json"], root);
    expect(rel.code, rel.err).toBe(0);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "chore(release): harness 0.500.0");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const head = git(root, "rev-parse", "HEAD").trim();
    const plan = planTags(
      root,
      {
        hosting: fake(
          {
            [head]: [
              passed("gates", { outcome: "failed", conclusion: "failure" }),
            ],
          },
          [{ name: "gates", apps: [] }],
        ),
        tags: () => new Set(["v0.442.6"]),
      },
      { JIG_HOME: temporary("mp-failtag-") },
    );
    expect(plan && isMultiTagPlan(plan)).toBe(true);
    if (!plan || !isMultiTagPlan(plan)) return;
    expect(plan.ready).toEqual([]);
    expect(plan.products.harness?.ready).toEqual([]);
    expect(plan.products.harness?.versions[0]?.state).toBe("failed");
  });

  test("multi-product guards: preserves breaks_older_readers on kept mixed notes and catches hand edits, unknown products, duplicate tag prefixes, missing consumer actions, and bad release PRs", () => {
    const keptRoot = multiRepo({
      "changes/mixed.md": [
        "---",
        "release:",
        "  harness: minor",
        "  hub: minor",
        "breaks_older_readers: true",
        "---",
        "",
        "### Changed",
        "",
        "- **Breaking:** new storage format. **Consumer action:** required at configuration. Migrate before upgrading.",
        "",
      ].join("\n"),
    });
    const rel = runCli(
      "release.ts",
      ["--date", "2027-01-03", "--json"],
      keptRoot,
    );
    expect(rel.code, rel.err).toBe(0);
    const keptText = readFileSync(join(keptRoot, "changes/mixed.md"), "utf8");
    expect(keptText).toContain("breaks_older_readers: true");
    expect(keptText).toContain("hub: minor");
    expect(keptText).not.toContain("harness:");

    const dupRoot = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  products:",
        "    a:",
        "      file: CHANGELOG.md",
        "      tag_prefix: v",
        "      version: { tags: true }",
        "    b:",
        "      file: packages/b/CHANGELOG.md",
        "      tag_prefix: v",
        "      version: { tags: true }",
      ].join("\n"),
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/b/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    });
    expect(() =>
      loadChangelogConfig(dupRoot, { JIG_HOME: temporary("mp-dup-") }),
    ).toThrow(/tag_prefix/);

    const branchRoot = multiRepo();
    git(branchRoot, "checkout", "-qb", "feat/bad-edits");
    commit(
      branchRoot,
      {
        "packages/harness/CHANGELOG.md": `${EMPTY_PRODUCT_CHANGELOG}\n### Added\n\n- Sneaky unreleased.\n\n## [0.500.0] - 2027-01-03\n\n### Added\n\n- Hand heading.\n`,
        "changes/bad-prod.md":
          "---\nrelease:\n  ghost: minor\n---\n\n### Added\n\n- Unknown product.\n",
        "changes/no-action.md":
          "---\nrelease:\n  harness: minor\n---\n\n### Changed\n\n- **Breaking:** removed flag without consumer action.\n",
      },
      "bad branch",
    );
    const bad = checkBranch(branchRoot, "main", {
      JIG_HOME: temporary("mp-bad-"),
    });
    expect(bad.findings.some((f) => f.includes("Unreleased"))).toBe(true);
    expect(bad.findings.some((f) => f.includes("release section"))).toBe(true);
    expect(bad.findings.some((f) => f.includes("ghost"))).toBe(true);
    expect(bad.findings.some((f) => f.includes("Consumer action"))).toBe(true);

    const fvRoot = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  products:",
        "    app:",
        "      file: CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: v",
        "      version:",
        "        files:",
        "          - { path: package.json, key: version }",
      ].join("\n"),
      "package.json": '{"name":"app","version":"1.0.0"}\n',
      "CHANGELOG.md": PLUGIN_CHANGELOG,
    });
    git(fvRoot, "checkout", "-qb", "feat/bump");
    commit(
      fvRoot,
      { "package.json": '{"name":"app","version":"1.1.0"}\n' },
      "chore: hand bump",
    );
    const fv = checkBranch(fvRoot, "main", { JIG_HOME: temporary("mp-fv-") });
    expect(fv.findings.some((f) => f.includes("moves the version"))).toBe(true);

    setSystemTime(new Date("2027-01-05T12:00:00Z"));
    const prRoot = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  release:",
        "    push: pull-request",
        "  products:",
        "    harness:",
        "      file: packages/harness/CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: harness-v",
        "      version: { tags: true }",
        "      first_version: 0.500.0",
      ].join("\n"),
      "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "changes/n.md":
        "---\nrelease:\n  harness: minor\n---\n\n### Added\n\n- Feature.\n",
    });
    git(prRoot, "checkout", "-qb", "changelog-release");
    commit(
      prRoot,
      {
        "packages/harness/CHANGELOG.md": `${EMPTY_PRODUCT_CHANGELOG}\n## [0.999.0] - 2027-01-03\n\n### Added\n\n- Wrong version.\n`,
      },
      "chore(release): wrong version",
    );
    const wrongPr = checkBranch(
      prRoot,
      "main",
      { JIG_HOME: temporary("mp-wpr-") },
      true,
      "changelog-release",
    );
    expect(wrongPr.findings.some((f) => f.includes("0.500.0"))).toBe(true);
  });

  test("every file bundled into harness/dispatcher and hub/front/integration is covered by Jig's configured release_paths", async () => {
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const cfg = loadChangelogConfig(repoRoot, {
      JIG_HOME: temporary("mp-bundle-"),
    });
    const byName = new Map(cfg?.products?.map((p) => [p.name, p]));
    const checkBundled = async (
      productName: string,
      entrypoints: string[],
    ): Promise<string[]> => {
      const product = byName.get(productName);
      if (!product) throw new Error(`missing product ${productName}`);
      const built = await Bun.build({
        entrypoints: entrypoints.map((e) => resolve(repoRoot, e)),
        target: "bun",
        metafile: true,
      });
      expect(built.success).toBe(true);
      const missed: string[] = [];
      for (const inp of Object.keys(built.metafile?.inputs ?? {})) {
        const rel = relative(repoRoot, resolve(repoRoot, inp)).replaceAll(
          "\\",
          "/",
        );
        if (rel.startsWith("..") || rel.includes("node_modules/")) continue;
        if (!matchesProductReleasePaths(rel, product)) missed.push(rel);
      }
      return missed;
    };
    expect(
      await checkBundled("harness", [
        "packages/harness/src/main.ts",
        "packages/dispatcher/src/main.ts",
      ]),
    ).toEqual([]);
    expect(
      await checkBundled("hub", [
        "packages/hub/src/main.ts",
        "packages/front/src/main.ts",
        "packages/integration/src/main.ts",
      ]),
    ).toEqual([]);
  });

  test("single-product repositories keep exact field-error list and refuse first_version and breaks_older_readers", () => {
    expect(() =>
      parseChangelogSection({ file: "CHANGELOG.md", bogus: true }),
    ).toThrow(
      "changelog.bogus is not a changelog field (file, format, notes_dir, version, release_paths, note_paths, placeholders, after_version, unreleased, authors, tag_prefix, release.push, release.branch, release.rerun_failed_gates, release.tagged_by, consumer_actions, consumer_actions_record)",
    );
    expect(() =>
      parseChangelogSection({ file: "CHANGELOG.md", first_version: "0.500.0" }),
    ).toThrow("changelog.first_version is not a changelog field");
    const parsed = parseNote(
      "changes/n.md",
      "---\nrelease: minor\nbreaks_older_readers: true\n---\n\n### Added\n\n- Item.\n",
      formatOf("keep-a-changelog"),
    );
    expect(parsed.errors).toEqual([
      "changes/n.md: front matter takes only `release`, found `breaks_older_readers: true`",
    ]);
    // End-to-end single-product checkBranch refusal of breaks_older_readers (fault 36).
    const spRoot = repository({
      ".config/jig.yaml":
        "changelog:\n  file: CHANGELOG.md\n  version: { files: [{ path: package.json, key: version }] }\n",
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "package.json": '{"name":"app","version":"0.442.6"}\n',
    });
    git(spRoot, "checkout", "-qb", "feat/breaks");
    commit(
      spRoot,
      {
        "changes/b.md":
          "---\nrelease: minor\nbreaks_older_readers: true\n---\n\n### Added\n\n- Item.\n",
      },
      "feat: add note",
    );
    const spCheck = checkBranch(spRoot, "main", {
      JIG_HOME: temporary("mp-sp-br-"),
    });
    expect(
      spCheck.findings.some((f) => f.includes("breaks_older_readers")),
    ).toBe(true);
  });

  test("scripts/check-changelog.ts ignores unmerged tags on main so older branches stay green", () => {
    const root = repository({
      ".config/jig.yaml": MULTI_CONFIG(),
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/hub/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    });
    git(root, "tag", "v0.442.6");
    // Branch started BEFORE a release lands on main.
    git(root, "checkout", "-qb", "feat/older-branch");
    commit(
      root,
      {
        "plugin/skills/foo.md": "branch change\n",
        "changes/feat-older.md":
          "---\nrelease:\n  plugin: patch\n---\n\n### Fixed\n\n- Branch fix.\n",
      },
      "feat: branch work",
    );
    // Main advances with a new release and tag v0.500.0 (unmerged into feat/older-branch).
    git(root, "checkout", "-q", "main");
    commit(
      root,
      {
        "CHANGELOG.md": PLUGIN_CHANGELOG.replace(
          "## [Unreleased]\n",
          "## [Unreleased]\n\n## [0.500.0] - 2027-01-02\n\n### Added\n\n- Released on main.\n",
        ),
      },
      "chore(release): plugin 0.500.0",
    );
    git(root, "tag", "v0.500.0");
    // Back on the older branch: v0.500.0 is NOT in its history, so check-changelog MUST stay green.
    git(root, "checkout", "-q", "feat/older-branch");
    expect(
      checkChangelog(root, {
        JIG_HOME: temporary("mp-older-branch-"),
        JIG_CHANGE_NOTES_BASE: "main",
      }),
    ).toBe(0);
    // A tag IN the branch's own history missing its changelog section MUST still fail.
    git(root, "tag", "harness-v0.500.0");
    expect(
      checkChangelog(root, {
        JIG_HOME: temporary("mp-merged-tag-"),
        JIG_CHANGE_NOTES_BASE: "main",
      }),
    ).toBe(1);
  });

  test("Common Changelog credit edges: pre-1.0 vs post-1.0 breaking, cross-product summaries, and squash-merge bot author", () => {
    const ccConfig = [
      "changelog:",
      "  format: common-changelog",
      "  authors: true",
      "  products:",
      "    alpha:",
      "      file: alpha/CHANGELOG.md",
      "      tag_prefix: alpha-v",
      "      version: { files: [{ path: alpha/package.json, key: version }] }",
      "    beta:",
      "      file: beta/CHANGELOG.md",
      "      tag_prefix: beta-v",
      "      version: { files: [{ path: beta/package.json, key: version }] }",
    ].join("\n");
    const ccChangelog = (ver: string) =>
      `# Changelog\n\n## [${ver}] - 2026-12-21\n\n### Fixed\n\n- Prior.\n`;

    // Fault 26: post-1.0 breaking entry refuses minor.
    const post1 = repository({
      ".config/jig.yaml": ccConfig,
      "alpha/CHANGELOG.md": ccChangelog("1.2.0"),
      "beta/CHANGELOG.md": ccChangelog("0.4.0"),
      "alpha/package.json": '{"version":"1.2.0"}\n',
      "beta/package.json": '{"version":"0.4.0"}\n',
    });
    git(post1, "checkout", "-qb", "feat/post1-break");
    commit(
      post1,
      {
        "changes/b.md":
          "---\nrelease:\n  alpha: minor\n---\n\n### Changed\n\n- **Breaking:** Drop old API.\n",
      },
      "feat: post-1 breaking",
    );
    const post1Res = checkBranch(post1, "main", {
      JIG_HOME: temporary("mp-cc-post1-"),
    });
    expect(
      post1Res.findings.some(
        (f) => f.includes("Breaking") && f.includes("alpha: major"),
      ),
    ).toBe(true);

    // Fault 27: pre-1.0 breaking entry accepts minor.
    git(post1, "checkout", "-q", "main");
    git(post1, "checkout", "-qb", "feat/pre1-break");
    commit(
      post1,
      {
        "changes/b2.md":
          "---\nrelease:\n  beta: minor\n---\n\n### Changed\n\n- **Breaking:** Pre-1.0 shift.\n",
      },
      "feat: pre-1 breaking",
    );
    const pre1Res = checkBranch(post1, "main", {
      JIG_HOME: temporary("mp-cc-pre1-"),
    });
    expect(pre1Res.findings).toEqual([]);

    // Fault 29: a waiting summary for beta does not block a summary for alpha.
    git(post1, "checkout", "-q", "main");
    commit(
      post1,
      {
        "changes/beta-summary.md":
          "---\nrelease:\n  beta: minor\n---\n\nBeta summary line.\n\n### Added\n\n- Beta feature.\n",
      },
      "feat: beta summary on base",
    );
    git(post1, "checkout", "-qb", "feat/alpha-summary");
    commit(
      post1,
      {
        "changes/alpha-summary.md":
          "---\nrelease:\n  alpha: minor\n---\n\nAlpha summary line.\n\n### Added\n\n- Alpha feature.\n",
      },
      "feat: alpha summary",
    );
    const crossSum = checkBranch(post1, "main", {
      JIG_HOME: temporary("mp-cc-xsum-"),
    });
    expect(crossSum.findings).toEqual([]);

    // Fault 31: squash-merge author who is a bot is refused even when commit author is human.
    git(post1, "checkout", "-q", "main");
    git(post1, "checkout", "-qb", "feat/bot-squash");
    commit(
      post1,
      {
        "changes/bot-sq.md":
          "---\nrelease:\n  alpha: patch\n---\n\n### Fixed\n\n- Automated fix.\n",
      },
      "fix: human commit squashed by bot",
    );
    const sqRes = checkBranch(
      post1,
      "main",
      { JIG_HOME: temporary("mp-cc-sq-") },
      true,
      null,
      "dependabot[bot]",
    );
    expect(sqRes.findings.some((f) => f.includes("by a bot"))).toBe(true);
  });

  test("multi-product release PR refuses unrelated edits and handles sequential after_version versions without chaining", () => {
    setSystemTime(new Date("2027-01-05T12:00:00Z"));
    const baseCfg = [
      "changelog:",
      "  release:",
      "    push: pull-request",
      '  after_version: "true"',
      "  products:",
      "    alpha:",
      "      file: alpha/CHANGELOG.md",
      "      format: keep-a-changelog",
      "      tag_prefix: alpha-v",
      "      version: { files: [{ path: alpha/package.json, key: version }] }",
      "    beta:",
      "      file: beta/CHANGELOG.md",
      "      format: keep-a-changelog",
      "      tag_prefix: beta-v",
      "      version: { files: [{ path: beta/package.json, key: version }] }",
    ].join("\n");
    const cl = (ver: string) =>
      `${EMPTY_PRODUCT_CHANGELOG}\n## [${ver}] - 2026-12-21\n\n### Fixed\n\n- Prior.\n`;
    const root = repository({
      ".config/jig.yaml": baseCfg,
      "alpha/CHANGELOG.md": cl("0.499.0"),
      "beta/CHANGELOG.md": cl("0.500.0"),
      "alpha/package.json": '{"name":"alpha","version":"0.499.0"}\n',
      "beta/package.json": '{"name":"beta","version":"0.500.0"}\n',
      "versions.lock": "alpha=0.499.0 beta=0.500.0\n",
      "unrelated.txt": "keep me\n",
      "changes/both.md":
        "---\nrelease:\n  alpha: minor\n  beta: minor\n---\n\n### Added\n\n- Both updated.\n",
    });

    // Build exact release PR via scripts/release.ts on the release branch.
    git(root, "checkout", "-qb", "changelog-release");
    const rel = spawnSync(
      process.execPath,
      [join(SCRIPTS, "release.ts"), "--root", root, "--date", "2027-01-05"],
      { env: cleanEnv({ JIG_HOME: temporary("mp-relpr-run-") }) },
    );
    expect(rel.status, rel.stderr).toBe(0);

    // 1) Sequential after_version update: alpha 0.499.0->0.500.0 and beta 0.500.0->0.501.0 MUST pass.
    writeFileSync(join(root, "versions.lock"), "alpha=0.500.0 beta=0.501.0\n");
    git(root, "add", "-A");
    git(
      root,
      "commit",
      "-q",
      "-m",
      "chore(release): alpha 0.500.0, beta 0.501.0",
    );
    const validPr = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mp-relpr-ok-") },
      true,
      "changelog-release",
    );
    expect(validPr.findings).toEqual([]);

    // 2) Chained jump (alpha 0.499.0 -> 0.501.0) MUST be refused.
    writeFileSync(join(root, "versions.lock"), "alpha=0.501.0 beta=0.501.0\n");
    const chainedPr = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mp-relpr-chain-") },
      true,
      "changelog-release",
    );
    expect(chainedPr.findings.some((f) => f.includes("versions.lock"))).toBe(
      true,
    );

    // 3) Fault 32: unrelated file edit in multi-product release PR MUST be refused.
    writeFileSync(join(root, "versions.lock"), "alpha=0.500.0 beta=0.501.0\n");
    writeFileSync(join(root, "unrelated.txt"), "smuggled change\n");
    const strayPr = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mp-relpr-stray-") },
      true,
      "changelog-release",
    );
    expect(strayPr.findings.some((f) => f.includes("unrelated.txt"))).toBe(
      true,
    );
  });

  test("consumer_actions_record colliding with another product's version file is refused (fault 34)", () => {
    const root = repository({
      "a/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "b/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "a/package.json": '{"version":"1.0.0"}\n',
    });
    const cfg = parseChangelogSection({
      products: {
        a: {
          file: "a/CHANGELOG.md",
          tag_prefix: "a-v",
          version: { files: [{ path: "a/package.json", key: "version" }] },
        },
        b: {
          file: "b/CHANGELOG.md",
          tag_prefix: "b-v",
          version: { tags: true },
          consumer_actions_record: "a/package.json",
        },
      },
    });
    if (!cfg) throw new Error("expected parsed multi-product config");
    expect(() => resolveConfig(root, cfg, workingTree(root))).toThrow(
      "collides with",
    );
  });
});
