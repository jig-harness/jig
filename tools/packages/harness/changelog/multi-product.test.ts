/**
 * Multi-product changelog tests (#5883):
 * - C1: independent release per product
 * - C3: missing note caught per product (tests/docs excluded)
 * - C4: held product gets no number/tag and keeps its notes (solo + mixed)
 * - C5: configured first_version for new products and plugin 0.442.6 -> 0.500.0
 * - C6: machine-readable output for consumerAction (required / advised / none)
 *       and breaksOlderReaders, plus multi-product tag/status/lint/release-PR
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkBranch } from "../../../../packages/harness/src/skills/changelog/check.ts";
import { isMultiTagPlan } from "../../../../packages/harness/src/skills/changelog/multi-tag.ts";
import { runReleaseCommand } from "../../../../packages/harness/src/skills/changelog/release.ts";
import { runStatus } from "../../../../packages/harness/src/skills/changelog/status.ts";
import { planTags } from "../../../../packages/harness/src/skills/changelog/tag.ts";
import { loadChangelogConfig } from "../../../../plugin/shared/changelog/config.ts";
import { matchesProductReleasePaths } from "../../../../plugin/shared/changelog/products.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import { cleanEnv, commit, git, repository, temporary } from "./scratch.ts";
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
      placeholders:
        - files: ["plugin/criteria/*.yaml"]
          from: "since: next"
          to: "since: {version}"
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
    "plugin/skill.md": "skill\n",
    "plugin/criteria/a.yaml": "since: next\n",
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
    env: cleanEnv({ JIG_HOME: temporary("mp-home-"), ...env }),
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

afterEach(() => {
  setSystemTime();
});

describe("multi-product changelog (#5883)", () => {
  test("C1 & C5: changing only harness releases harness at first_version and leaves plugin and hub untouched", () => {
    const root = multiRepo({
      "changes/harness-only.md":
        "---\nrelease:\n  harness: patch\n---\n\n### Added\n\n- Added `jig --version`.\n",
    });
    const res = runCli("release.ts", ["--json", "--date", "2027-01-03"], root);
    expect(res.code, res.err).toBe(0);
    const report = JSON.parse(res.out);
    expect(report.configured).toBe(true);
    expect(report.products.harness).toMatchObject({
      version: "0.500.0",
      previous: "0.0.0",
      tag: "harness-v0.500.0",
      tagPrefix: "harness-v",
      changelog: "packages/harness/CHANGELOG.md",
      held: false,
      notes: ["changes/harness-only.md"],
      consumerAction: false,
      breaksOlderReaders: false,
    });
    expect(report.products.plugin.version).toBeNull();
    expect(report.products.plugin.previous).toBe("0.442.6");
    expect(report.products.hub.version).toBeNull();
    expect(report.products.hub.held).toBe(true);
    expect(
      readFileSync(join(root, "packages/harness/CHANGELOG.md"), "utf8"),
    ).toContain("## [0.500.0] - 2027-01-03");
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(
      PLUGIN_CHANGELOG,
    );
    expect(readFileSync(join(root, "packages/hub/CHANGELOG.md"), "utf8")).toBe(
      EMPTY_PRODUCT_CHANGELOG,
    );
    expect(existsSync(join(root, "changes/harness-only.md"))).toBe(false);
  });

  test("C5: plugin jumps from 0.442.6 to first_version 0.500.0 then bumps normally to 0.500.1", () => {
    const root = multiRepo({
      "changes/p1.md":
        "---\nrelease: { plugin: minor }\n---\n\n### Added\n\n- First new plugin release.\n",
    });
    const first = runCli(
      "release.ts",
      ["--json", "--date", "2027-01-03"],
      root,
    );
    expect(first.code, first.err).toBe(0);
    const firstReport = JSON.parse(first.out);
    expect(firstReport.products.plugin.version).toBe("0.500.0");
    expect(firstReport.products.plugin.previous).toBe("0.442.6");
    expect(firstReport.products.plugin.stamped).toEqual([
      "plugin/criteria/a.yaml",
    ]);
    expect(readFileSync(join(root, "plugin/criteria/a.yaml"), "utf8")).toBe(
      "since: 0.500.0\n",
    );
    // Plugin manifest still holds dev version and broke nothing
    expect(
      readFileSync(join(root, "plugin/.claude-plugin/plugin.json"), "utf8"),
    ).toContain("0.0.0-dev");

    // Second release bumps normally from 0.500.0 -> 0.500.1
    commit(
      root,
      {
        "changes/p2.md":
          "---\nrelease:\n  plugin: patch\n---\n\n### Fixed\n\n- Follow-up fix.\n",
      },
      "fix: follow-up",
    );
    const second = runCli(
      "release.ts",
      ["--json", "--date", "2027-01-04"],
      root,
    );
    expect(second.code, second.err).toBe(0);
    expect(JSON.parse(second.out).products.plugin).toMatchObject({
      version: "0.500.1",
      previous: "0.500.0",
      tag: "v0.500.1",
    });
  });

  test("C3: missing note for a changed product fails check and names the product; tests and docs do not count", () => {
    const root = multiRepo();
    git(root, "checkout", "-qb", "feat/harness-change");
    // Docs and tests alone need no note
    commit(
      root,
      {
        "packages/harness/README.md": "docs\n",
        "packages/harness/src/main.test.ts": "test\n",
      },
      "docs: update readme and test",
    );
    const docsOnly = checkBranch(root, "main", { JIG_HOME: temporary("mp-") });
    expect(docsOnly.findings).toEqual([]);

    // Changing production code without a note for harness fails and names harness
    commit(
      root,
      { "packages/dispatcher/src/run.ts": "export const d = 2;\n" },
      "feat: change dispatcher",
    );
    const missing = checkBranch(root, "main", { JIG_HOME: temporary("mp-") });
    expect(missing.findings.length).toBeGreaterThan(0);
    expect(missing.findings.join("\n")).toContain("harness");

    // Adding a note for plugin alone still fails and names harness
    commit(
      root,
      {
        "changes/wrong.md":
          "---\nrelease: { plugin: patch }\n---\n\n### Fixed\n\n- Wrong product.\n",
      },
      "chore: wrong product note",
    );
    const wrongProd = checkBranch(root, "main", { JIG_HOME: temporary("mp-") });
    expect(wrongProd.findings.join("\n")).toContain("harness");

    // Adding harness to the note passes
    commit(
      root,
      {
        "changes/wrong.md":
          "---\nrelease: { plugin: patch, harness: patch }\n---\n\n### Fixed\n\n- Right product.\n",
      },
      "chore: add harness to note",
    );
    const fixed = checkBranch(root, "main", { JIG_HOME: temporary("mp-") });
    expect(fixed.findings).toEqual([]);
  });

  test("C4: held product gets no number and no tag; solo and mixed notes remain for the held product", () => {
    const root = multiRepo({
      "changes/hub-solo.md":
        "---\nrelease:\n  hub: minor\n---\n\n### Added\n\n- Hub solo change.\n",
      "changes/shared.md":
        "---\nrelease:\n  harness: patch\n  hub: minor\n---\n\n### Fixed\n\n- Shared protocol fix.\n",
    });
    const rel = runCli("release.ts", ["--json", "--date", "2027-01-03"], root);
    expect(rel.code, rel.err).toBe(0);
    const report = JSON.parse(rel.out);
    expect(report.products.harness.version).toBe("0.500.0");
    expect(report.products.hub.version).toBeNull();
    expect(report.products.hub.tag).toBeNull();
    expect(report.products.hub.held).toBe(true);
    expect(report.waiting).toEqual(["changes/hub-solo.md"]);
    expect(report.kept).toEqual(["changes/shared.md"]);
    expect(existsSync(join(root, "changes/hub-solo.md"))).toBe(true);
    expect(existsSync(join(root, "changes/shared.md"))).toBe(true);
    // Mixed note was rewritten to keep only hub so harness is not re-released
    const keptText = readFileSync(join(root, "changes/shared.md"), "utf8");
    expect(keptText).toContain("hub: minor");
    expect(keptText).not.toContain("harness");
    expect(readFileSync(join(root, "packages/hub/CHANGELOG.md"), "utf8")).toBe(
      EMPTY_PRODUCT_CHANGELOG,
    );

    // Running release again while hub is still held does nothing
    const again = runCli(
      "release.ts",
      ["--json", "--date", "2027-01-04"],
      root,
    );
    expect(again.code, again.err).toBe(0);
    const againReport = JSON.parse(again.out);
    expect(againReport.products.harness.version).toBeNull();
    expect(againReport.products.hub.version).toBeNull();

    // Commit the release and check tag plan: harness-v0.500.0 is ready, hub gets no tag
    git(root, "add", "-A");
    git(root, "commit", "-qm", "chore(release): harness-v0.500.0");
    const releaseSha = git(root, "rev-parse", "HEAD").trim();
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const plan = planTags(
      root,
      {
        hosting: fake({ [releaseSha]: [passed("test")] }),
        tags: () => new Set(["v0.442.6"]),
      },
      { JIG_HOME: temporary("mp-tag-") },
    );
    expect(plan).not.toBeNull();
    expect(plan?.ready).toEqual([
      {
        tag: "harness-v0.500.0",
        commit: releaseSha,
        message: "harness-v0.500.0",
      },
    ]);
  });

  test("C6: machine-readable output reports consumerAction (required vs advised vs none) and breaksOlderReaders", () => {
    const root = multiRepo(
      {
        "changes/req.md":
          "---\nrelease: { plugin: minor }\n---\n\n### Changed\n\n- **Breaking:** Renamed flag. **Consumer action:** required at configuration. Rename the key.\n",
        "changes/adv.md":
          "---\nrelease: { harness: patch }\n---\n\n### Changed\n\n- Better default. **Consumer action:** advised at machine. Reinstall when convenient.\n",
        "changes/hub-break.md":
          "---\nrelease: { hub: minor }\nbreaks_older_readers: true\n---\n\n### Changed\n\n- Writes new log format.\n",
      },
      "      held: false\n",
    );
    const res = runCli("release.ts", ["--json", "--date", "2027-01-03"], root);
    expect(res.code, res.err).toBe(0);
    const report = JSON.parse(res.out);
    expect(report.products.plugin).toMatchObject({
      version: "0.500.0",
      consumerAction: true,
      breaksOlderReaders: false,
    });
    expect(report.products.harness).toMatchObject({
      version: "0.500.0",
      consumerAction: false,
      breaksOlderReaders: false,
    });
    expect(report.products.hub).toMatchObject({
      version: "0.500.0",
      consumerAction: false,
      breaksOlderReaders: true,
    });
  });

  test("release step uses moved clock when --date is omitted", async () => {
    setSystemTime(new Date("2027-03-14T08:00:00Z"));
    const root = multiRepo({
      "changes/h.md":
        "---\nrelease: { harness: patch }\n---\n\n### Fixed\n\n- Clock check.\n",
    });
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      const code = await runReleaseCommand({
        root,
        dryRun: true,
        json: true,
        env: { JIG_HOME: temporary("mp-clk-") },
      });
      expect(code).toBe(0);
    } finally {
      console.log = orig;
    }
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.products.harness.version).toBe("0.500.0");
    // Now run for real under the moved clock and verify date in changelog
    await runReleaseCommand({
      root,
      dryRun: false,
      json: false,
      env: { JIG_HOME: temporary("mp-clk2-") },
    });
    expect(
      readFileSync(join(root, "packages/harness/CHANGELOG.md"), "utf8"),
    ).toContain("## [0.500.0] - 2027-03-14");
  });

  test("status reports all products including held state", () => {
    const root = multiRepo({
      "changes/h.md":
        "---\nrelease: { harness: patch }\n---\n\n### Fixed\n\n- Fix.\n",
    });
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      const code = runStatus(
        root,
        true,
        { JIG_HOME: temporary("mp-st-") },
        fake({}),
        () => new Set(["v0.442.6"]),
      );
      expect(code).toBe(0);
    } finally {
      console.log = orig;
    }
    const st = JSON.parse(out.join("\n"));
    expect(st.products.harness).toMatchObject({
      current: "0.0.0",
      next: "0.500.0",
      held: false,
    });
    expect(st.products.hub.held).toBe(true);
  });

  test("legacy scalar release note on base is a notice, on branch is a finding, and refused by release", () => {
    const root = multiRepo({
      "changes/old.md":
        "---\nrelease: minor\n---\n\n### Added\n\n- Old note.\n",
    });
    // On main (HEAD == base): notice, 0 findings
    const onBase = checkBranch(root, "main", {
      JIG_HOME: temporary("mp-leg-"),
    });
    expect(onBase.findings).toEqual([]);
    expect(onBase.notices.join("\n")).toContain("single-product");

    // release.ts refuses legacy scalar note
    const rel = runCli("release.ts", ["--dry-run"], root);
    expect(rel.code).toBe(1);
    expect(rel.err).toContain("without naming a product");

    // On a branch adding a scalar release note: finding
    git(root, "checkout", "-qb", "feat/scalar");
    commit(
      root,
      {
        "changes/new-scalar.md":
          "---\nrelease: patch\n---\n\n### Fixed\n\n- Scalar.\n",
      },
      "fix: scalar note",
    );
    const onBranch = checkBranch(root, "main", {
      JIG_HOME: temporary("mp-leg2-"),
    });
    expect(onBranch.findings.join("\n")).toContain("changes/new-scalar.md");
    expect(onBranch.findings.join("\n")).toContain("must map product names");
  });

  test("lint checks every product changelog in multi-product mode", () => {
    const root = multiRepo();
    const res = runCli("lint.ts", ["--json"], root);
    expect(res.code, res.err).toBe(0);
    const parsed = JSON.parse(res.out);
    expect(Object.keys(parsed.products)).toEqual(["plugin", "harness", "hub"]);
    expect(parsed.findings).toEqual([]);
  });

  test("multi-product release pull request passes when matching and fails on extra edit", () => {
    setSystemTime(new Date("2027-01-05T12:00:00Z"));
    const prConfig = MULTI_CONFIG().replace(
      "  consumer_actions: true\n",
      "  consumer_actions: true\n  release:\n    push: pull-request\n",
    );
    const root = repository({
      ".config/jig.yaml": prConfig,
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/hub/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/harness/src/main.ts": "export const h = 1;\n",
      "changes/h.md":
        "---\nrelease: { harness: minor }\n---\n\n### Added\n\n- Feature.\n",
    });
    git(root, "checkout", "-qb", "changelog-release");
    const rel = runCli("release.ts", ["--date", "2027-01-03"], root);
    expect(rel.code, rel.err).toBe(0);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "chore(release): harness-v0.500.0");

    const okCheck = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mp-pr-") },
      true,
      "changelog-release",
    );
    expect(okCheck.findings).toEqual([]);
    expect(okCheck.reproduced).toEqual({
      version: "harness=0.500.0",
      date: "2027-01-03",
    });

    commit(
      root,
      { "packages/harness/src/main.ts": "export const h = 2;\n" },
      "extra",
    );
    const badCheck = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mp-pr2-") },
      true,
      "changelog-release",
    );
    expect(badCheck.findings.join("\n")).toContain(
      "packages/harness/src/main.ts",
    );
  });

  test("notes with no release: stay untouched, are never written, and status names them", () => {
    const root = multiRepo({
      "changes/no-release.md": "### Changed\n\n- Internal guide tweak.\n",
      "changes/h.md":
        "---\nrelease: { harness: patch }\n---\n\n### Fixed\n\n- Harness fix.\n",
    });
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const statusOut: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => statusOut.push(a.join(" "));
    try {
      expect(
        runStatus(
          root,
          true,
          { JIG_HOME: temporary("mp-nr-st-") },
          fake({}),
          () => new Set(["v0.442.6"]),
        ),
      ).toBe(0);
    } finally {
      console.log = orig;
    }
    expect(JSON.parse(statusOut.join("\n")).waiting).toEqual([
      "changes/no-release.md",
    ]);

    const rel = runCli("release.ts", ["--json", "--date", "2027-01-03"], root);
    expect(rel.code, rel.err).toBe(0);
    const report = JSON.parse(rel.out);
    expect(report.waiting).toEqual(["changes/no-release.md"]);
    expect(existsSync(join(root, "changes/no-release.md"))).toBe(true);
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(
      PLUGIN_CHANGELOG,
    );
    expect(
      readFileSync(join(root, "packages/harness/CHANGELOG.md"), "utf8"),
    ).not.toContain("Internal guide tweak");
    expect(readFileSync(join(root, "packages/hub/CHANGELOG.md"), "utf8")).toBe(
      EMPTY_PRODUCT_CHANGELOG,
    );
  });

  test("Jig's configured release_paths catch bundled plugin files, bundled markdown, lockfile and mise.toml", () => {
    const jigRoot = join(import.meta.dir, "../../../..");
    const cfg = loadChangelogConfig(jigRoot, {
      JIG_HOME: temporary("mp-jig-"),
    });
    const products = cfg?.products ?? [];
    const byName = Object.fromEntries(products.map((p) => [p.name, p]));
    expect(Object.keys(byName)).toEqual(["plugin", "harness", "hub"]);
    const plugin = byName.plugin;
    const harness = byName.harness;
    const hub = byName.hub;
    expect(plugin).toBeDefined();
    expect(harness).toBeDefined();
    expect(hub).toBeDefined();
    if (!plugin || !harness || !hub) return;

    // plugin/shared code affects plugin, harness, and hub
    expect(matchesProductReleasePaths("plugin/shared/yaml.ts", plugin)).toBe(
      true,
    );
    expect(matchesProductReleasePaths("plugin/shared/yaml.ts", harness)).toBe(
      true,
    );
    expect(matchesProductReleasePaths("plugin/shared/yaml.ts", hub)).toBe(true);

    // Bundled markdown assets in plugin/ still trigger harness (not excluded by packages/**/*.md)
    expect(
      matchesProductReleasePaths(
        "plugin/shared/review-lenses/lenses/jig.swallowed-failure.md",
        harness,
      ),
    ).toBe(true);
    expect(
      matchesProductReleasePaths(
        "plugin/skills/red-team/references/personas.md",
        harness,
      ),
    ).toBe(true);

    // Lockfile, root package.json, and mise.toml trigger harness and hub
    for (const file of ["bun.lock", "package.json", "mise.toml"]) {
      expect(matchesProductReleasePaths(file, harness), file).toBe(true);
      expect(matchesProductReleasePaths(file, hub), file).toBe(true);
    }

    // Package docs and tests do NOT trigger harness or hub
    expect(
      matchesProductReleasePaths("packages/harness/README.md", harness),
    ).toBe(false);
    expect(
      matchesProductReleasePaths("packages/harness/src/main.test.ts", harness),
    ).toBe(false);
    expect(matchesProductReleasePaths("packages/hub/README.md", hub)).toBe(
      false,
    );
  });

  test("tag plan on untagged older plugin headings matches before/after and stays empty for new changelogs", () => {
    const withOldUntagged = `# Changelog

## [Unreleased]

## [0.442.6] - 2026-12-21

### Fixed

- Latest tagged.

## [0.442.4] - 2026-12-20

### Fixed

- Older untagged heading.
`;
    const single = repository({
      ".config/jig.yaml":
        "changelog:\n  file: CHANGELOG.md\n  format: keep-a-changelog\n  version: { tags: true }\nci:\n  required_checks: []\n",
      "CHANGELOG.md": withOldUntagged,
    });
    git(single, "update-ref", "refs/remotes/origin/main", "HEAD");
    const singlePlan = planTags(
      single,
      { hosting: fake({}), tags: () => new Set(["v0.442.6"]) },
      { JIG_HOME: temporary("mp-tp1-") },
    );

    const multi = repository({
      ".config/jig.yaml": `${MULTI_CONFIG()}ci:\n  required_checks: []\n`,
      "CHANGELOG.md": withOldUntagged,
      "packages/harness/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
      "packages/hub/CHANGELOG.md": EMPTY_PRODUCT_CHANGELOG,
    });
    git(multi, "update-ref", "refs/remotes/origin/main", "HEAD");
    const multiPlan = planTags(
      multi,
      { hosting: fake({}), tags: () => new Set(["v0.442.6"]) },
      { JIG_HOME: temporary("mp-tp2-") },
    );
    expect(singlePlan).not.toBeNull();
    expect(multiPlan).not.toBeNull();
    expect(multiPlan && isMultiTagPlan(multiPlan)).toBe(true);
    if (!singlePlan || !multiPlan || !isMultiTagPlan(multiPlan)) return;
    expect(singlePlan.ready).toEqual([]);
    expect(multiPlan.ready).toEqual([]);
    expect(
      multiPlan.products.plugin?.versions.map(({ version, tag, state }) => ({
        version,
        tag,
        state,
      })),
    ).toEqual(
      singlePlan.versions.map(({ version, tag, state }) => ({
        version,
        tag,
        state,
      })),
    );
    expect(multiPlan.products.harness?.versions).toEqual([]);
    expect(multiPlan.products.harness?.ready).toEqual([]);
    expect(multiPlan.products.hub?.held).toBe(true);
    expect(multiPlan.products.hub?.versions).toEqual([]);
    expect(multiPlan.products.hub?.ready).toEqual([]);
  });
});
