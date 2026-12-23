/**
 * validate-labels warns when an issue size maps to an expected changed-line
 * range over pull_requests.size_budget, drawn from the merged history.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

describe("size budget warning", () => {
  test("an issue size whose expected range implies a pull request over the budget warns", () => {
    const repo = mkdtempSync(join(tmpdir(), "validate-size-budget-"));
    mkdirSync(join(repo, ".config"));
    const overlay = join(repo, ".config", "jig.yaml");
    writeFileSync(
      overlay,
      [
        "pull_requests:",
        "  size_budget: 10",
        "  size_ranges:",
        "    - { size: large, min: 20, max: 40 }",
        "",
      ].join("\n"),
    );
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
    expect(out.stdout.toString()).toContain(
      "WARNING: issue size large maps to the repository's merged history",
    );
    expect(out.stdout.toString()).toContain("implies a pull request over");
  });
});
