import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

test.skipIf(process.platform === "win32")(
  "the GitLab recipe checks all documents when a checker dependency changes",
  () => {
    const mappings = readFileSync(
      join(
        import.meta.dir,
        "../../../../modules/M4-docs-governance/mappings.md",
      ),
      "utf8",
    );
    const job = mappings.split("### GitLab CI")[1] ?? "";
    const script = job.split("  script:\n    - |\n")[1]?.split("\n    - ")[0];
    expect(script).toBeDefined();
    for (const changed of ["vendor/m4", "vendor/shared"]) {
      // Model a diff with no changed Markdown. A full check calls Bun with the script alone.
      const probe = `
trap 'rm -f -- "$list"' EXIT
git() {
  if [ "$2" = "--quiet" ]; then
    for path do
      if [ "$path" = "$CHANGED" ]; then return 1; fi
    done
  fi
}
bun() { printf '%s\\n' "$@"; }
${script ?? ""}
`;
      const ran = Bun.spawnSync(["bash", "-ec", probe], {
        env: {
          ...process.env,
          CHANGED: changed,
          M4: "vendor/m4",
          SHARED: "vendor/shared",
          VENDORED: "",
          CI_MERGE_REQUEST_DIFF_BASE_SHA: "base",
        },
      });
      expectSpawnExit(ran, 0, changed);
      expect(ran.stdout.toString()).toBe(
        "vendor/m4/frontmatter-check/frontmatter-check.ts\n",
      );
    }
  },
);
