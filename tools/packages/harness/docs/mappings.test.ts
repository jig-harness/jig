import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const mappings = readFileSync(
  join(import.meta.dir, "../../../../modules/M4-docs-governance/mappings.md"),
  "utf8",
);

test.skipIf(process.platform === "win32")(
  "the GitLab recipe checks all documents when a checker dependency changes",
  () => {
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

const ROOT = join(import.meta.dir, "../../../..");
const SCAR_TEST = "tools/packages/harness/docs/check-descarring-scars.test.ts";
const SCAR_FIXTURES = "tools/packages/harness/docs/fixtures/scar-lint";
const SCAR_HELPER = "lib/test-helpers/expect-spawn-exit.ts";
/** A pinned checkout beside the consumer's own files, in a directory `bun test` skips unless told its path. */
const JIG = ".jig";

test.skipIf(process.platform === "win32")(
  "both recipes run the scar-lint self-test of a separate pinned checkout",
  () => {
    const consumer = mkdtempSync(join(tmpdir(), "m4-consumer-"));
    try {
      for (const path of [
        "packages/harness/src/skills/docs",
        "plugin/shared",
        SCAR_TEST,
        SCAR_FIXTURES,
        SCAR_HELPER,
      ]) {
        mkdirSync(join(consumer, JIG, path, ".."), { recursive: true });
        cpSync(join(ROOT, path), join(consumer, JIG, path), {
          recursive: true,
        });
      }
      const commands = [...mappings.matchAll(/^ *(?:run:|-) (bun test .*)$/gm)];
      expect(commands).toHaveLength(2);
      for (const [, command = ""] of commands) {
        const ran = Bun.spawnSync(["bash", "-ec", command], {
          cwd: consumer,
          env: { ...process.env, JIG },
        });
        expectSpawnExit(ran, 0, command);
        expect(ran.stderr.toString()).toContain(" 0 fail");
      }
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "the GitHub recipe runs for a change confined to the scar-lint self-test or fixtures",
  () => {
    const select = /^ *run: (git diff --quiet .*GITHUB_OUTPUT.*)$/m.exec(
      mappings,
    )?.[1];
    expect(select).toBeDefined();
    for (const path of [SCAR_TEST, SCAR_FIXTURES, SCAR_HELPER]) {
      const changed = `${JIG}/${path}`;
      const probe = `
GITHUB_OUTPUT=$(mktemp)
trap 'rm -f -- "$GITHUB_OUTPUT"' EXIT
git() {
  for path do
    if [ "$path" = "$CHANGED" ]; then return 1; fi
  done
}
${select ?? ""}
cat "$GITHUB_OUTPUT"
`;
      const ran = Bun.spawnSync(["bash", "-ec", probe], {
        env: {
          ...process.env,
          CHANGED: changed,
          BASE: "base",
          JIG,
          M4: "vendor/m4",
          SHARED: "vendor/shared",
          VENDORED: "",
        },
      });
      expectSpawnExit(ran, 0, changed);
      expect(ran.stdout.toString()).toBe("docs=true\n");
    }
  },
);

test("the GitLab job selects changes to the scar-lint self-test and fixtures", () => {
  const job = mappings.split("### GitLab CI")[1]?.split("  variables:")[0];
  for (const path of [SCAR_TEST, `${SCAR_FIXTURES}/**/*`, SCAR_HELPER]) {
    expect(job).toContain(`- '<jig>/${path}'`);
  }
});
