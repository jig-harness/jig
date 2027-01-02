/**
 * Multi-product changelog edge & regression tests (#5883):
 * - scripts/check-changelog.ts fails closed when `git tag --list --merged HEAD` fails
 * - release-pr.ts multi-product `after_version` line matching edge cases
 * - packages/app bundled inputs covered by hub release_paths
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { difference } from "../../../../packages/harness/src/skills/changelog/release-pr.ts";
import { loadChangelogConfig } from "../../../../plugin/shared/changelog/config.ts";
import { matchesProductReleasePaths } from "../../../../plugin/shared/changelog/products.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import { cleanEnv, git, repository, temporary } from "./scratch.ts";

const SCRIPTS = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/changelog",
);

const PLUGIN_CHANGELOG = `# Changelog

All notable changes to the plugin will be documented in this file.

## [Unreleased]

## [0.442.6] - 2026-12-21

### Fixed

- Prior release.
`;

const EMPTY_CHANGELOG = `# Changelog

## [Unreleased]
`;

const MULTI_CONFIG = `changelog:
  products:
    plugin:
      file: CHANGELOG.md
      format: keep-a-changelog
      tag_prefix: v
      version: { tags: true }
      first_version: "0.500.0"
      release_paths: [plugin/]
    harness:
      file: packages/harness/CHANGELOG.md
      format: keep-a-changelog
      tag_prefix: harness-v
      version: { tags: true }
      first_version: "0.500.0"
      release_paths: [packages/harness/]
`;

describe("multi-product changelog edge guards (#5883)", () => {
  test("scripts/check-changelog.ts fails closed when git tag --list --merged HEAD fails", () => {
    const root = repository({
      ".config/jig.yaml": MULTI_CONFIG,
      "CHANGELOG.md": PLUGIN_CHANGELOG,
      "packages/harness/CHANGELOG.md": EMPTY_CHANGELOG,
    });
    // Tag exists with NO section in harness changelog; if tag listing fails,
    // checkChangelog must NOT silently skip the check and return 0.
    git(root, "tag", "harness-v0.500.0");

    const fakeBin = temporary("mp-fail-git-");
    mkdirSync(fakeBin, { recursive: true });
    const realGit = unshimmedGit() ?? "git";
    const wrapper = join(fakeBin, "git");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--merged" ]; then\n    echo "simulated git tag failure" >&2\n    exit 128\n  fi\ndone\nexec "${realGit}" "$@"\n`,
    );
    chmodSync(wrapper, 0o755);

    const script = resolve(
      import.meta.dir,
      "../../../../scripts/check-changelog.ts",
    );
    const run = spawnSync(process.execPath, [script, root], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        JIG_HOME: temporary("mp-fail-git-home-"),
        JIG_CHANGE_NOTES_BASE: "main",
      },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("git tag --list --merged HEAD");
  });

  test("release-pr.ts multi-product after_version line matching enforces all boundary edges", () => {
    const checkDiff = (
      ours: string,
      theirs: string,
      versions: { previous: string; version: string }[],
    ) =>
      difference("versions.lock", Buffer.from(ours), Buffer.from(theirs), {
        written: false,
        afterVersion: true,
        previous: versions[0]?.previous ?? "",
        version: versions[0]?.version ?? "",
        versions,
      });

    const seq = [
      { previous: "0.499.0", version: "0.500.0" },
      { previous: "0.500.0", version: "0.501.0" },
    ];
    // Trailing text after a changed version must be refused (fault 43).
    expect(
      checkDiff(
        "alpha=0.499.0 beta=0.500.0\n",
        "alpha=0.500.0 beta=0.501.0 trailing\n",
        seq,
      ).length,
    ).toBeGreaterThan(0);

    // Changed text before the version must be refused (fault 44).
    expect(
      checkDiff(
        "alpha=0.499.0 beta=0.500.0\n",
        "gamma=0.500.0 beta=0.501.0\n",
        seq,
      ).length,
    ).toBeGreaterThan(0);

    // Two products leaving the SAME previous version: second product's move must be accepted (fault 45).
    const sharedPrev = [
      { previous: "0.499.0", version: "0.500.0" },
      { previous: "0.499.0", version: "0.501.0" },
    ];
    expect(
      checkDiff(
        "alpha=0.499.0 beta=0.499.0\n",
        "alpha=0.500.0 beta=0.501.0\n",
        sharedPrev,
      ),
    ).toEqual([]);
    expect(
      checkDiff(
        "alpha=0.499.0 beta=0.499.0\n",
        "alpha=0.499.0 beta=0.501.0\n",
        sharedPrev,
      ),
    ).toEqual([]);

    // Partly-old line (only one product bumped on that line) must be accepted (fault 46).
    expect(
      checkDiff(
        "alpha=0.499.0 beta=0.500.0\n",
        "alpha=0.500.0 beta=0.500.0\n",
        seq,
      ),
    ).toEqual([]);

    // Version inside a longer version number must NOT be replaced (fault 47).
    expect(
      checkDiff(
        "pin=10.499.0 beta=0.500.0\n",
        "pin=10.500.0 beta=0.501.0\n",
        seq,
      ).length,
    ).toBeGreaterThan(0);

    // Added or removed lines must be refused (fault 48).
    expect(
      checkDiff(
        "alpha=0.499.0\nbeta=0.500.0\n",
        "alpha=0.500.0\nbeta=0.501.0\nextra=1\n",
        seq,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      checkDiff("alpha=0.499.0\nbeta=0.500.0\n", "alpha=0.500.0\n", seq).length,
    ).toBeGreaterThan(0);
  });

  test("every file bundled into packages/app is covered by Jig's hub release_paths (fault 53)", async () => {
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const cfg = loadChangelogConfig(repoRoot, {
      JIG_HOME: temporary("mp-app-bundle-"),
    });
    const hub = cfg?.products?.find((p) => p.name === "hub");
    if (!hub) throw new Error("missing hub product");
    const built = await Bun.build({
      entrypoints: [
        resolve(repoRoot, "packages/app/src/main.ts"),
        resolve(repoRoot, "packages/app/src/relay.ts"),
        resolve(repoRoot, "packages/app/src/sw.ts"),
      ],
      target: "browser",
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
      if (!matchesProductReleasePaths(rel, hub)) missed.push(rel);
    }
    expect(missed).toEqual([]);
  });

  test("releasing two products with distinct keys in the same version file updates both keys", () => {
    const root = repository({
      ".config/jig.yaml": [
        "changelog:",
        "  products:",
        "    alpha:",
        "      file: alpha/CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: alpha-v",
        "      version: { files: [{ path: versions.json, key: alpha }] }",
        "    beta:",
        "      file: beta/CHANGELOG.md",
        "      format: keep-a-changelog",
        "      tag_prefix: beta-v",
        "      version: { files: [{ path: versions.json, key: beta }] }",
      ].join("\n"),
      "alpha/CHANGELOG.md": `${EMPTY_CHANGELOG}\n## [0.499.0] - 2026-12-21\n\n### Fixed\n\n- Prior.\n`,
      "beta/CHANGELOG.md": `${EMPTY_CHANGELOG}\n## [0.500.0] - 2026-12-21\n\n### Fixed\n\n- Prior.\n`,
      "versions.json": '{"alpha":"0.499.0","beta":"0.500.0"}\n',
      "changes/both.md":
        "---\nrelease:\n  alpha: minor\n  beta: minor\n---\n\n### Added\n\n- Both released.\n",
    });
    const rel = spawnSync(
      process.execPath,
      [
        join(SCRIPTS, "release.ts"),
        "--root",
        root,
        "--date",
        "2027-01-05",
        "--json",
      ],
      { env: cleanEnv({ JIG_HOME: temporary("mp-shared-vf-") }) },
    );
    expect(rel.status, rel.stderr).toBe(0);
    const updated = JSON.parse(
      readFileSync(join(root, "versions.json"), "utf8"),
    ) as { alpha: string; beta: string };
    expect(updated).toEqual({ alpha: "0.500.0", beta: "0.501.0" });
  });
});
