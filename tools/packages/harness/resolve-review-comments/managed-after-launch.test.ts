/**
 * The scripts that write to the pull request, run as `jig skill` runs them,
 * with the publication guard (`OP-ID-11`) on a target that becomes managed
 * after the run started: each refuses as `authority-unverified` and sends
 * nothing. `../publication.test.ts` covers each way of publishing, whatever
 * script uses it.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../plugin/artifact.ts";
import {
  type Fixture,
  HEAD_A,
  runScript,
  tmpRoot,
  useStubForge,
  writeFixture,
} from "./scripts-harness.ts";

useStubForge();

const MERGE = "b".repeat(40);
const PROGRAM = join(import.meta.dir, "..", "guarded-skill-program.ts");

/** A fixture every writer can act on: an open thread, and an alert behind it. */
function fixture(): Fixture {
  const fix = writeFixture({});
  writeFileSync(
    join(fix.dir, "thread-node.json"),
    JSON.stringify([
      "acme",
      "widgets",
      fix.pr,
      "github-advanced-security",
      "[Show more details](https://github.com/acme/widgets/security/code-scanning/7)",
    ]),
  );
  writeFileSync(
    join(fix.dir, "alert-7.json"),
    JSON.stringify({ number: 7, state: "open", rule: { id: "js/rule" } }),
  );
  writeFileSync(
    join(fix.dir, "pull.json"),
    JSON.stringify({
      merge_commit_sha: MERGE,
      head: {
        sha: HEAD_A,
        ref: "feature/x",
        repo: { full_name: "acme/widgets" },
      },
    }),
  );
  writeFileSync(
    join(fix.dir, `instances-7-refs_pull_${fix.pr}_merge.json`),
    JSON.stringify([
      [{ ref: `refs/pull/${fix.pr}/merge`, state: "open", commit_sha: MERGE }],
    ]),
  );
  return fix;
}

/** What the stub forge was sent: the fixture files only a mutation writes. */
const sent = (fix: Fixture): string[] =>
  readdirSync(fix.dir).filter((name) =>
    /^(?:graphql-input-|graphql-mutation-|dismiss-args)/.test(name),
  );

const WRITERS: Readonly<Record<string, readonly string[]>> = {
  "reply-to-thread": ["PRRT_x"],
  "resolve-thread": ["PRRT_x"],
  "unresolve-thread": ["PRRT_x"],
  "dismiss-alert": ["PRRT_x", "--outcome", "rejected"],
};

describe.skipIf(process.platform === "win32")(
  "a target that became managed after the run started",
  () => {
    const run = (script: string, args: readonly string[], managed: boolean) => {
      const fix = fixture();
      const cwd = mkdtempSync(join(tmpRoot, "checkout-"));
      git(cwd, ["init", "-q"]);
      git(cwd, ["remote", "add", "origin", "https://github.com/acme/app.git"]);
      mkdirSync(join(cwd, "home"));
      const r = runScript(script, [...args], fix, {
        start: [PROGRAM, "skill", "resolve-review-comments", script],
        stdin: "**accepted** — fixed the guard.\n",
        cwd,
        env: managed ? { JIG_TEST_BECOMES_MANAGED: "1" } : {},
      });
      return { ...r, sent: sent(fix) };
    };

    for (const [script, args] of Object.entries(WRITERS)) {
      it(`${script} writes while the target is unmanaged`, () => {
        const r = run(script, args, false);
        expect({ code: r.code, stderr: r.stderr }).toEqual({
          code: 0,
          stderr: "",
        });
        expect(r.sent).toHaveLength(1);
      });
      it(`${script} refuses and sends nothing once it is managed`, () => {
        const r = run(script, args, true);
        expect(r.code).not.toBe(0);
        expect(r.stderr).toContain("authority-unverified: ");
        expect(r.sent).toEqual([]);
      });
    }
  },
);
