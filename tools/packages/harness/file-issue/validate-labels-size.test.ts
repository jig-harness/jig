/**
 * validate-labels warns when an issue size maps to an expected changed-line
 * range over pull_requests.size_budget, drawn from the merged history, and
 * reports unreadable size settings explicitly instead of swallowing errors.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const script = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/file-issue",
  "validate-labels.ts",
);
const fixture = join(
  import.meta.dir,
  "fixtures",
  "validator",
  "label-taxonomy.yaml",
);

function runWithOverlay(yaml: string) {
  const repo = mkdtempSync(join(tmpdir(), "validate-size-budget-"));
  try {
    mkdirSync(join(repo, ".config"));
    const overlay = join(repo, ".config", "jig.yaml");
    writeFileSync(overlay, yaml);
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("JIG__")),
      ),
      JIG_USER_LAYER: "off",
      JIG_CONSUMER_ROOT: repo,
      JIG_OVERLAY: overlay,
    };
    const out = Bun.spawnSync(
      [
        process.execPath,
        script,
        "--taxonomy",
        fixture,
        "--type",
        "feature",
        "--priority",
        "2",
        "--size",
        "large",
        "app",
        "area:api",
      ],
      { cwd: repo, env },
    );
    expectSpawnExit(out, 0);
    return out.stdout.toString();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe("size budget warning", () => {
  test("warns even when an unrelated pull_requests field is invalid", () => {
    const stdout = runWithOverlay(
      [
        "pull_requests:",
        "  branch_name: invalid-no-key",
        "  size_budget: 10",
        "  size_ranges:",
        "    - { size: large, min: 20, max: 40 }",
        "",
      ].join("\n"),
    );
    expect(stdout).toContain(
      "WARNING: issue size large maps to the repository's merged history",
    );
    expect(stdout).toContain("implies a pull request over");
  });

  test("reports invalid size settings explicitly instead of swallowing them", () => {
    const stdout = runWithOverlay(
      [
        "pull_requests:",
        "  size_budget: 10",
        "  size_ranges:",
        "    - { size: large, min: 40, max: 20 }",
        "",
      ].join("\n"),
    );
    expect(stdout).toContain("WARNING: size-budget check skipped:");
    expect(stdout).toContain("min must not be larger");
  });
});
