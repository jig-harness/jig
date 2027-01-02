/**
 * Multi-product waiting notes (`unreleased: <reason>`) and first-release
 * product summaries (`changes/summaries/<product>.md`) tests (#5886):
 * - C1: Every waiting note names a product or sets `unreleased: <reason>`;
 *       a check fails on any note that sets neither.
 * - C2 & C6: Summaries under `changes/summaries/` are never read as notes,
 *       are picked up by the release step on a product's first release only
 *       (keeping held products' summaries untouched until their release),
 *       and fail the release step while an unfilled placeholder such as
 *       `[[install command]]` remains.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { checkBranch } from "../../../../packages/harness/src/skills/changelog/check.ts";
import { runReleaseCommand } from "../../../../packages/harness/src/skills/changelog/release.ts";
import { runStatus } from "../../../../packages/harness/src/skills/changelog/status.ts";
import { parseNote } from "../../../../plugin/shared/changelog/change-notes.ts";
import { loadResolved } from "../../../../plugin/shared/changelog/config.ts";
import { KEEP_A_CHANGELOG } from "../../../../plugin/shared/changelog/formats.ts";
import {
  isNoteFile,
  readNotes,
} from "../../../../plugin/shared/changelog/notes-dir.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import {
  cleanEnv,
  commit,
  git,
  repository,
  temporary,
  write,
} from "./scratch.ts";
import { fake } from "./tag-fixture.ts";

const SCRIPTS = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/changelog",
);

const emptyProductChangelog = (prefix: string) => `# Changelog

All notable changes to this product will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

[Unreleased]: https://example.com/r/compare/${prefix}0.0.0...HEAD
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

const MULTI_CONFIG = (extra = "", hubHeld = true) => `changelog:
  format: keep-a-changelog
  consumer_actions: true
${extra}  products:
    plugin:
      file: CHANGELOG.md
      tag_prefix: v
      version: { tags: true }
      first_version: 0.500.0
      release_paths: [plugin/]
      exclude_paths: ["**/__tests__/**", "**/*.test.ts"]
      consumer_actions_record: plugin/consumer-actions.json
    harness:
      file: packages/harness/CHANGELOG.md
      tag_prefix: harness-v
      version: { tags: true }
      first_version: 0.500.0
      release_paths: [packages/harness/]
      exclude_paths: ["**/*.md", "**/__tests__/**", "**/*.test.ts"]
    hub:
      file: packages/hub/CHANGELOG.md
      tag_prefix: hub-v
      version: { tags: true }
      first_version: 0.500.0
      held: ${hubHeld ? "true" : "false"}
      release_paths: [packages/hub/]
      exclude_paths: ["**/*.md", "**/__tests__/**", "**/*.test.ts"]
`;

const SUMMARY_PLUGIN = `Release \`0.500.0\` separates the Jig plugin from the \`jig\` program.

#### New

- **Smaller plugin updates**. Skill scripts now live in \`jig\`.

#### What breaks, and what to do

- **If you upgrade from \`0.442.6\`**, install \`jig\` with \`curl -fsSL https://example.test/install.sh | sh\` and run \`jig doctor\`.
`;

const SUMMARY_HARNESS = `Release \`0.500.0\` is the first release of \`jig\`.

#### New

- **Run skill scripts from one program**. \`jig\` runs skill scripts and machine tools.

#### What breaks, and what to do

- **If you upgrade from \`0.442.6\`**, install \`jig\` with \`curl -fsSL https://example.test/install.sh | sh\`.
`;

const SUMMARY_HUB = `Release \`0.500.0\` is the first public release of the Jig hub.

#### New

- **Coordinate repositories from one server**. The hub leases work to enrolled machines.

#### What breaks, and what to do

- **If you are installing a new hub**, provision a new database first.
`;

function multiRepo(
  extraFiles: Record<string, string> = {},
  extraConfig = "",
  hubHeld = true,
): string {
  return repository({
    ".config/jig.yaml": MULTI_CONFIG(extraConfig, hubHeld),
    "CHANGELOG.md": PLUGIN_CHANGELOG,
    "packages/harness/CHANGELOG.md": emptyProductChangelog("harness-v"),
    "packages/hub/CHANGELOG.md": emptyProductChangelog("hub-v"),
    "plugin/skill.md": "skill\n",
    "packages/harness/src/main.ts": "export const h = 1;\n",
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
    env: cleanEnv({ JIG_HOME: temporary("mns-home-"), ...env }),
  });
  return {
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

afterEach(() => {
  setSystemTime();
});

describe("unreleased: <reason> front matter and check (#5886)", () => {
  test("parseNote accepts unreleased: <reason> in multi-product mode and rejects invalid combinations", () => {
    const products = ["plugin", "harness", "hub"];

    const valid = parseNote(
      "changes/test-only.md",
      "---\nunreleased: tests-only, no user-facing change\n---\n\n### Fixed\n\n- Stabilized clock test.\n",
      KEEP_A_CHANGELOG,
      { products },
    );
    expect(valid.errors).toEqual([]);
    expect(valid.note?.unreleased).toBe("tests-only, no user-facing change");
    expect(valid.note?.release).toBeNull();
    expect(valid.note?.products).toBeUndefined();

    const empty = parseNote(
      "changes/empty.md",
      '---\nunreleased: "   "\n---\n\n### Fixed\n\n- Empty reason.\n',
      KEEP_A_CHANGELOG,
      { products },
    );
    expect(empty.errors.join("\n")).toContain("unreleased");

    const nonString = parseNote(
      "changes/bool.md",
      "---\nunreleased: true\n---\n\n### Fixed\n\n- Bool reason.\n",
      KEEP_A_CHANGELOG,
      { products },
    );
    expect(nonString.errors.join("\n")).toContain("unreleased");

    const both = parseNote(
      "changes/both.md",
      "---\nrelease:\n  harness: patch\nunreleased: tests-only\n---\n\n### Fixed\n\n- Both.\n",
      KEEP_A_CHANGELOG,
      { products },
    );
    expect(both.errors.join("\n")).toContain("unreleased");
    expect(both.errors.join("\n")).toContain("release");

    const breaks = parseNote(
      "changes/breaks.md",
      "---\nunreleased: tests-only\nbreaks_older_readers: true\n---\n\n### Fixed\n\n- Breaks.\n",
      KEEP_A_CHANGELOG,
      { products },
    );
    expect(breaks.errors.join("\n")).toContain("breaks_older_readers");

    const withLead = parseNote(
      "changes/lead.md",
      "---\nunreleased: tests-only\n---\n\nA lead paragraph.\n\n### Fixed\n\n- Item.\n",
      KEEP_A_CHANGELOG,
      { products },
    );
    expect(withLead.errors.join("\n")).toContain("lead");

    // Single-product mode stays unchanged and refuses `unreleased:`
    const single = parseNote(
      "changes/single.md",
      "---\nunreleased: tests-only\n---\n\n### Fixed\n\n- Item.\n",
      KEEP_A_CHANGELOG,
    );
    expect(single.errors.join("\n")).toContain("front matter takes only");
  });

  test("check fails on a note with neither release: nor unreleased:, passes with unreleased:, and still requires release: for changed product paths", () => {
    const rootWithNeither = multiRepo({
      "changes/neither.md": "### Fixed\n\n- Unclassified note.\n",
    });
    const baseNeither = checkBranch(rootWithNeither, "main", {
      JIG_HOME: temporary("mns-chk-"),
    });
    expect(baseNeither.findings.join("\n")).toContain("changes/neither.md");
    expect(baseNeither.findings.join("\n")).toContain("unreleased");

    const root = multiRepo({
      "changes/internal.md":
        "---\nunreleased: tests-only\n---\n\n### Fixed\n\n- Stabilized test.\n",
    });
    const cleanBase = checkBranch(root, "main", {
      JIG_HOME: temporary("mns-chk2-"),
    });
    expect(cleanBase.findings).toEqual([]);

    // Branch adding a note with neither fails
    git(root, "checkout", "-qb", "feat/unclassified");
    commit(
      root,
      { "changes/missing-fm.md": "### Fixed\n\n- Missing front matter.\n" },
      "chore: missing fm",
    );
    const missingFm = checkBranch(root, "main", {
      JIG_HOME: temporary("mns-chk3-"),
    });
    expect(missingFm.findings.join("\n")).toContain("changes/missing-fm.md");
    expect(missingFm.findings.join("\n")).toContain("unreleased");

    // Giving it `unreleased: <reason>` passes when no product release_paths changed
    commit(
      root,
      {
        "changes/missing-fm.md":
          "---\nunreleased: repo docs only\n---\n\n### Fixed\n\n- Docs tweak.\n",
      },
      "docs: classify note as unreleased",
    );
    const withReason = checkBranch(root, "main", {
      JIG_HOME: temporary("mns-chk4-"),
    });
    expect(withReason.findings).toEqual([]);

    // Touching a product's release_paths still requires naming that product in `release:`
    commit(
      root,
      { "packages/harness/src/main.ts": "export const h = 2;\n" },
      "feat: change harness",
    );
    const missingProd = checkBranch(root, "main", {
      JIG_HOME: temporary("mns-chk5-"),
    });
    expect(missingProd.findings.join("\n")).toContain("harness");
  });

  test("unreleased: <reason> notes stay untouched in changes/ and appear in waiting of status and release", () => {
    const root = multiRepo({
      "changes/test-only.md":
        "---\nunreleased: tests-only\n---\n\n### Fixed\n\n- Test fix.\n",
      "changes/h.md":
        "---\nrelease:\n  harness: patch\n---\n\n### Fixed\n\n- Harness fix.\n",
    });
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");

    const statusOut: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => statusOut.push(a.join(" "));
    try {
      expect(
        runStatus(
          root,
          true,
          { JIG_HOME: temporary("mns-st-") },
          fake({}),
          () => new Set(["v0.442.6"]),
        ),
      ).toBe(0);
    } finally {
      console.log = origLog;
    }
    const statusJson = JSON.parse(statusOut.join("\n"));
    expect(statusJson.waiting).toEqual(["changes/test-only.md"]);

    const rel = runCli("release.ts", ["--json", "--date", "2027-01-10"], root);
    expectSpawnExit(rel, 0, "release with unreleased note");
    const report = JSON.parse(rel.stdout);
    expect(report.waiting).toEqual(["changes/test-only.md"]);
    expect(existsSync(join(root, "changes/test-only.md"))).toBe(true);
    expect(
      readFileSync(join(root, "packages/harness/CHANGELOG.md"), "utf8"),
    ).not.toContain("Test fix");
  });
});

describe("first-release summaries in changes/summaries/ (#5886)", () => {
  test("no file under changes/summaries/ is read as a change note", () => {
    const root = multiRepo({
      "changes/summaries/plugin.md": SUMMARY_PLUGIN,
      "changes/summaries/harness.md": SUMMARY_HARNESS,
      "changes/summaries/hub.md": SUMMARY_HUB,
      "changes/p.md":
        "---\nrelease:\n  plugin: minor\n---\n\n### Added\n\n- Feature.\n",
    });
    expect(isNoteFile("changes", "changes/summaries/plugin.md")).toBe(false);
    expect(isNoteFile("changes", "changes/summaries/harness.md")).toBe(false);
    expect(isNoteFile("changes", "changes/summaries/hub.md")).toBe(false);

    const resolved = loadResolved(root, { JIG_HOME: temporary("mns-cfg-") });
    expect(resolved).not.toBeNull();
    if (!resolved) return;
    const read = readNotes(resolved, {
      products: (resolved.products ?? []).map((p) => p.name),
    });
    expect(read.errors).toEqual([]);
    expect(read.notes.map((n) => n.file)).toEqual(["changes/p.md"]);

    const chk = checkBranch(root, "main", {
      JIG_HOME: temporary("mns-s-chk-"),
    });
    expect(chk.findings).toEqual([]);

    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const statusOut: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => statusOut.push(a.join(" "));
    try {
      expect(
        runStatus(
          root,
          true,
          { JIG_HOME: temporary("mns-s-st-") },
          fake({}),
          () => new Set(["v0.442.6"]),
        ),
      ).toBe(0);
    } finally {
      console.log = origLog;
    }
    const st = JSON.parse(statusOut.join("\n"));
    expect(st.waiting).toEqual([]);
    expect(st.errors).toEqual([]);
  });

  test("release step picks up each product's summary on its first release only and holds hub's summary back", async () => {
    setSystemTime(new Date("2027-01-10T12:00:00Z"));
    const root = multiRepo({
      "changes/summaries/plugin.md": SUMMARY_PLUGIN,
      "changes/summaries/harness.md": SUMMARY_HARNESS,
      "changes/summaries/hub.md": SUMMARY_HUB,
      "changes/p1.md":
        "---\nrelease:\n  plugin: minor\n---\n\nAd-hoc note lead that first-release summary replaces.\n\n### Added\n\n- Plugin item.\n",
      "changes/h1.md":
        "---\nrelease:\n  harness: minor\n---\n\n### Added\n\n- Harness item.\n",
      "changes/hub1.md":
        "---\nrelease:\n  hub: minor\n---\n\n### Added\n\n- Hub item.\n",
    });

    // First release: plugin and harness release 0.500.0 with their summaries; hub stays held
    const out1: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => out1.push(a.join(" "));
    try {
      const code = await runReleaseCommand({
        root,
        dryRun: false,
        json: true,
        env: { JIG_HOME: temporary("mns-r1-") },
      });
      expect(code).toBe(0);
    } finally {
      console.log = origLog;
    }
    const rep1 = JSON.parse(out1.join("\n"));
    expect(rep1.products.plugin.version).toBe("0.500.0");
    expect(rep1.products.harness.version).toBe("0.500.0");
    expect(rep1.products.hub.version).toBeNull();

    const pluginCl = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(pluginCl).toContain(
      `## [0.500.0] - 2027-01-10\n\n${SUMMARY_PLUGIN.trim()}\n\n### Added\n\n- Plugin item.`,
    );
    expect(pluginCl).not.toContain("Ad-hoc note lead");
    expect(existsSync(join(root, "changes/summaries/plugin.md"))).toBe(false);

    const harnessCl = readFileSync(
      join(root, "packages/harness/CHANGELOG.md"),
      "utf8",
    );
    expect(harnessCl).toContain(
      `## [0.500.0] - 2027-01-10\n\n${SUMMARY_HARNESS.trim()}\n\n### Added\n\n- Harness item.`,
    );
    expect(existsSync(join(root, "changes/summaries/harness.md"))).toBe(false);

    // Hub stayed held: changelog untouched, summary and note still waiting
    expect(readFileSync(join(root, "packages/hub/CHANGELOG.md"), "utf8")).toBe(
      emptyProductChangelog("hub-v"),
    );
    expect(existsSync(join(root, "changes/summaries/hub.md"))).toBe(true);
    expect(existsSync(join(root, "changes/hub1.md"))).toBe(true);

    // All three changelogs lint cleanly
    const lintRes = runCli("lint.ts", ["--json"], root);
    expectSpawnExit(lintRes, 0, "lint after first release");
    expect(JSON.parse(lintRes.stdout).findings).toEqual([]);

    // Second release (0.500.1): even if a summary file exists again, it is NOT picked up
    setSystemTime(new Date("2027-01-11T12:00:00Z"));
    commit(
      root,
      {
        "changes/summaries/plugin.md":
          "Should NEVER be picked up on second release.\n",
        "changes/p2.md":
          "---\nrelease:\n  plugin: patch\n---\n\nNormal second-release lead.\n\n### Fixed\n\n- Patch fix.\n",
      },
      "fix: second plugin release",
    );
    const out2: string[] = [];
    console.log = (...a: unknown[]) => out2.push(a.join(" "));
    try {
      const code = await runReleaseCommand({
        root,
        dryRun: false,
        json: true,
        env: { JIG_HOME: temporary("mns-r2-") },
      });
      expect(code).toBe(0);
    } finally {
      console.log = origLog;
    }
    expect(JSON.parse(out2.join("\n")).products.plugin.version).toBe("0.500.1");
    const pluginCl2 = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(pluginCl2).toContain(
      "## [0.500.1] - 2027-01-11\n\nNormal second-release lead.\n\n### Fixed\n\n- Patch fix.",
    );
    expect(pluginCl2).not.toContain(
      "Should NEVER be picked up on second release.",
    );
    expect(existsSync(join(root, "changes/summaries/plugin.md"))).toBe(true);

    // Later unholding hub releases hub 0.500.0 opening with changes/summaries/hub.md
    setSystemTime(new Date("2027-01-12T12:00:00Z"));
    commit(
      root,
      { ".config/jig.yaml": MULTI_CONFIG("", false) },
      "chore: unhold hub",
    );
    const out3: string[] = [];
    console.log = (...a: unknown[]) => out3.push(a.join(" "));
    try {
      const code = await runReleaseCommand({
        root,
        dryRun: false,
        json: true,
        env: { JIG_HOME: temporary("mns-r3-") },
      });
      expect(code).toBe(0);
    } finally {
      console.log = origLog;
    }
    expect(JSON.parse(out3.join("\n")).products.hub.version).toBe("0.500.0");
    const hubCl = readFileSync(join(root, "packages/hub/CHANGELOG.md"), "utf8");
    expect(hubCl).toContain(
      `## [0.500.0] - 2027-01-12\n\n${SUMMARY_HUB.trim()}\n\n### Added\n\n- Hub item.`,
    );
    expect(existsSync(join(root, "changes/summaries/hub.md"))).toBe(false);
  });

  test("product without first_version picks up summary on its very first release only", () => {
    const noFirstCfg = `changelog:
  format: keep-a-changelog
  products:
    tool:
      file: CHANGELOG.md
      tag_prefix: tool-v
      version: { tags: true }
      release_paths: [src/]
`;
    const root = repository({
      ".config/jig.yaml": noFirstCfg,
      "CHANGELOG.md": emptyProductChangelog("tool-v"),
      "changes/summaries/tool.md": "First release summary of tool.\n",
      "changes/t1.md":
        "---\nrelease:\n  tool: minor\n---\n\n### Added\n\n- Initial feature.\n",
    });

    const first = runCli(
      "release.ts",
      ["--json", "--date", "2027-01-10"],
      root,
    );
    expectSpawnExit(first, 0, "first release without first_version");
    expect(JSON.parse(first.stdout).products.tool.version).toBe("0.1.0");
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toContain(
      "## [0.1.0] - 2027-01-10\n\nFirst release summary of tool.\n\n### Added",
    );
    expect(existsSync(join(root, "changes/summaries/tool.md"))).toBe(false);

    commit(
      root,
      {
        "changes/summaries/tool.md": "Must not appear on 0.1.1.\n",
        "changes/t2.md":
          "---\nrelease:\n  tool: patch\n---\n\n### Fixed\n\n- Follow-up.\n",
      },
      "fix: second release",
    );
    const second = runCli(
      "release.ts",
      ["--json", "--date", "2027-01-11"],
      root,
    );
    expectSpawnExit(second, 0, "second release without first_version");
    expect(JSON.parse(second.stdout).products.tool.version).toBe("0.1.1");
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).not.toContain(
      "Must not appear on 0.1.1.",
    );
  });

  test("release step fails while [[install command]] still stands in a picked-up summary, but check passes", () => {
    const withPlaceholder = SUMMARY_PLUGIN.replace(
      "curl -fsSL https://example.test/install.sh | sh",
      "[[install command]]",
    );
    const root = multiRepo({
      "changes/summaries/plugin.md": withPlaceholder,
      "changes/summaries/hub.md": "Held summary with [[later placeholder]].\n",
      "changes/p1.md":
        "---\nrelease:\n  plugin: minor\n---\n\n### Added\n\n- Plugin item.\n",
      "changes/h1.md":
        "---\nrelease:\n  harness: minor\n---\n\n### Added\n\n- Harness item.\n",
    });

    // Branch check stays green while [[install command]] waits for the installer PR
    const chk = checkBranch(root, "main", { JIG_HOME: temporary("mns-ph-c-") });
    expect(chk.findings).toEqual([]);

    // Both dry-run and real release refuse to publish while [[install command]] stands
    const dry = runCli(
      "release.ts",
      ["--dry-run", "--date", "2027-01-10"],
      root,
    );
    expectSpawnExit(dry, 1, "dry-run must refuse [[install command]]");
    expect(dry.stderr).toContain("changes/summaries/plugin.md");
    expect(dry.stderr).toContain("[[install command]]");

    const real = runCli("release.ts", ["--date", "2027-01-10"], root);
    expectSpawnExit(real, 1, "release must refuse [[install command]]");
    expect(real.stderr).toContain("[[install command]]");
    // Nothing was written or deleted
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(
      PLUGIN_CHANGELOG,
    );
    expect(existsSync(join(root, "changes/p1.md"))).toBe(true);
    expect(existsSync(join(root, "changes/summaries/plugin.md"))).toBe(true);

    // Once replaced, release succeeds even though held hub still has a placeholder
    write(root, "changes/summaries/plugin.md", SUMMARY_PLUGIN);
    const okRel = runCli(
      "release.ts",
      ["--json", "--date", "2027-01-10"],
      root,
    );
    expectSpawnExit(okRel, 0, "release succeeds once placeholder is replaced");
    const rep = JSON.parse(okRel.stdout);
    expect(rep.products.plugin.version).toBe("0.500.0");
    expect(rep.products.harness.version).toBe("0.500.0");
    expect(rep.products.hub.version).toBeNull();
  });

  test("pull-request release reproduction accepts consumption of first-release summary", () => {
    setSystemTime(new Date("2027-01-10T12:00:00Z"));
    const root = multiRepo(
      {
        "changes/summaries/harness.md": SUMMARY_HARNESS,
        "changes/summaries/hub.md": "Hub release replaces 0.442.6.\n",
        "changes/h1.md":
          "---\nrelease:\n  harness: minor\n---\n\n### Added\n\n- Harness feature.\n",
        "changes/p1.md":
          "---\nrelease:\n  plugin: minor\n---\n\n### Added\n\n- Plugin feature.\n",
      },
      '  after_version: "true"\n  release:\n    push: pull-request\n',
    );
    git(root, "checkout", "-qb", "changelog-release");
    const rel = runCli("release.ts", ["--date", "2027-01-10"], root);
    expectSpawnExit(rel, 0, "release in pull-request mode with summary");
    expect(existsSync(join(root, "changes/summaries/harness.md"))).toBe(false);
    expect(existsSync(join(root, "changes/summaries/hub.md"))).toBe(true);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "chore(release): 0.500.0");

    const prCheck = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mns-pr-") },
      true,
      "changelog-release",
    );
    expect(prCheck.findings).toEqual([]);
    expect(prCheck.reproduced).toEqual({
      version: "plugin=0.500.0, harness=0.500.0",
      date: "2027-01-10",
    });

    // Keeping a consumed summary in the release PR is refused.
    write(root, "changes/summaries/harness.md", "Kept summary by hand.\n");
    const keptCheck = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mns-pr-kept-") },
      true,
      "changelog-release",
    );
    expect(keptCheck.findings.join("\n")).toContain(
      "changes/summaries/harness.md",
    );
    expect(keptCheck.findings.join("\n")).toContain(
      "the branch adds it, which re-running the release step on its merge base does not",
    );
    rmSync(join(root, "changes/summaries/harness.md"));

    // Editing a kept summary by swapping previous->version must be refused even
    // when after_version is enabled (catches Plant 7: writtenSet omitting summaries).
    write(root, "changes/summaries/hub.md", "Hub release replaces 0.500.0.\n");
    const editedHubCheck = checkBranch(
      root,
      "main",
      { JIG_HOME: temporary("mns-pr-hub-edit-") },
      true,
      "changelog-release",
    );
    expect(editedHubCheck.findings.join("\n")).toContain(
      "changes/summaries/hub.md",
    );
    expect(editedHubCheck.findings.join("\n")).toContain(
      "differs from what re-running the release step on its merge base writes",
    );
  });

  test("normalizes Windows CRLF line endings in a picked-up summary", () => {
    const crlfSummary = SUMMARY_HARNESS.replace(/\n/g, "\r\n");
    const root = multiRepo({
      "changes/summaries/harness.md": crlfSummary,
      "changes/h1.md":
        "---\nrelease:\n  harness: minor\n---\n\n### Added\n\n- Harness feature.\n",
    });
    const rel = runCli("release.ts", ["--json", "--date", "2027-01-10"], root);
    expectSpawnExit(rel, 0, "release with CRLF summary");
    const written = readFileSync(
      join(root, "packages/harness/CHANGELOG.md"),
      "utf8",
    );
    expect(written).not.toContain("\r");
    expect(written).toContain(
      `## [0.500.0] - 2027-01-10\n\n${SUMMARY_HARNESS.trim()}\n\n### Added`,
    );
  });

  test("refuses a first-release summary for a Common Changelog product without deleting it", () => {
    const commonCfg = `changelog:
  format: common-changelog
  products:
    tool:
      file: CHANGELOG.md
      tag_prefix: tool-v
      version: { tags: true }
      first_version: 0.500.0
      release_paths: [src/]
`;
    const commonChangelog = "# Changelog\n";
    const root = repository({
      ".config/jig.yaml": commonCfg,
      "CHANGELOG.md": commonChangelog,
      "changes/summaries/tool.md": "First release summary.\n",
      "changes/t1.md":
        "---\nrelease:\n  tool: minor\n---\n\n### Added\n\n- Initial feature.\n",
    });
    git(root, "remote", "add", "origin", "https://github.com/example/r.git");

    const dry = runCli(
      "release.ts",
      ["--dry-run", "--date", "2027-01-10"],
      root,
    );
    expectSpawnExit(dry, 1, "dry-run refuses Common Changelog summary");
    expect(dry.stderr).toContain("changes/summaries/tool.md");
    expect(dry.stderr).toContain("keep-a-changelog");

    const real = runCli("release.ts", ["--date", "2027-01-10"], root);
    expectSpawnExit(real, 1, "real release refuses Common Changelog summary");
    expect(real.stderr).toContain("keep-a-changelog");
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(
      commonChangelog,
    );
    expect(existsSync(join(root, "changes/summaries/tool.md"))).toBe(true);
  });
});
