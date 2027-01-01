/**
 * A severe finding that only a review's body states has its own evidence: a
 * ruling newer than that review lets the drive decline it, and a later edit
 * of the review, or another login's edit, does not pass under the ruling.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  binDir,
  gitCleanEnv,
  HEAD,
  SCRIPTS,
  useDrivePrSuite,
  withFixturePolicy,
  writeFixture,
} from "./drive-pr-harness.ts";
import { ago, ruling } from "./severe-decline-fixture.ts";

useDrivePrSuite();

const MINOR = readFileSync(
  join(import.meta.dir, "fixtures", "coderabbit", "current-outside-diff.md"),
  "utf8",
);

interface Review {
  state?: string;
  body?: string;
  submitted_at?: string;
  edited_at?: string;
  editor?: string;
}

/** Pull request 999 with one review whose body states a major finding. */
function forge(over: Review = {}, later: Review[] = []) {
  const review = (id: number, r: Review) => ({
    id,
    user: { login: "coderabbitai[bot]" },
    state: "COMMENTED",
    commit_id: HEAD,
    submitted_at: ago(60),
    body: MINOR.replaceAll("Minor", "Major"),
    ...r,
  });
  const { dir, stateDir } = writeFixture({
    threads: [],
    reviewedSha: null,
    reviews: [over, ...later].map((r, i) => review(i + 1, r)),
  });
  const run = async (script: string, args: string[], stdin = "") => {
    const proc = Bun.spawn(scriptArgv(join(SCRIPTS, script), ...args), {
      env: {
        ...gitCleanEnv(),
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        DRIVE_PR_FIXTURES: dir,
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
        DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
        JIG__dispatch__person: "maintainer",
        JIG__REVIEW__REVIEWER_APP: "coderabbitai",
        JIG__REVIEW__REVIEWER_EVIDENCE: "review_object",
        ...withFixturePolicy(process.cwd(), { DRIVE_PR_TARGET: "999" }),
      },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  };
  const posted = join(dir, "posted.jsonl");
  return {
    dir,
    /** The fingerprint of the first finding of `severity`. */
    key: async (severity = "high"): Promise<string> => {
      const r = await run("summary-findings.ts", ["999", "--json"]);
      expectSpawnExit(r, 0);
      const { findings } = JSON.parse(r.stdout) as {
        findings: { fingerprint: string; severity: string; source: string }[];
      };
      const found = findings.find((f) => f.severity === severity);
      expect(found?.source).toBe("review-body");
      return found?.fingerprint ?? "";
    },
    rule: (key: string, minutesAgo: number) =>
      run(
        "drive-state.ts",
        ["rule", "999"],
        JSON.stringify(ruling(key, { contextAt: ago(minutesAgo) })),
      ),
    decline: (key: string) =>
      run(
        "answer-summary-finding.ts",
        ["--fingerprint", key, "--outcome", "rejected", "999"],
        "the caller checks it first",
      ),
    posted: () => (existsSync(posted) ? readFileSync(posted, "utf8") : ""),
  };
}

describe("declining a severe finding of a review's body", () => {
  it("posts it on a ruling newer than the review", async () => {
    const f = forge();
    const key = await f.key();
    expectSpawnExit(await f.decline(key), 7);
    expect(f.posted()).toBe("");
    expectSpawnExit(await f.rule(key, 10), 0);
    expectSpawnExit(await f.decline(key), 0);
    expect(f.posted()).toContain(key);
  });

  for (const [what, over, later] of [
    [
      "an edit of the review",
      { edited_at: ago(5), editor: "coderabbitai" },
      [],
    ],
    ["a later review of the same reviewer", {}, [{ submitted_at: ago(5) }]],
  ] as const)
    it(`refuses a ruling older than ${what}`, async () => {
      const f = forge(over, [...later]);
      const key = await f.key();
      expectSpawnExit(await f.rule(key, 10), 0);
      expectSpawnExit(await f.decline(key), 7);
      expect(f.posted()).toBe("");
      expectSpawnExit(await f.rule(key, 1), 0);
      expectSpawnExit(await f.decline(key), 0);
    });

  it("refuses a ruling older than a person's comment", async () => {
    const f = forge();
    const key = await f.key();
    expectSpawnExit(await f.rule(key, 10), 0);
    const path = join(f.dir, "issue-comments.json");
    writeFileSync(
      path,
      JSON.stringify([
        ...JSON.parse(readFileSync(path, "utf8")),
        {
          id: 8,
          body: "This one needs another look.",
          user: { login: "maintainer", type: "User" },
          author_association: "OWNER",
          updated_at: ago(5),
        },
      ]),
    );
    expectSpawnExit(await f.decline(key), 7);
    expect(f.posted()).toBe("");
  });

  it("asks for a ruling when another login edited the severity down", async () => {
    const f = forge({ body: MINOR, edited_at: ago(5), editor: "colleague" });
    const r = await f.decline(await f.key("low"));
    expectSpawnExit(r, 7);
    expect(f.posted()).toBe("");
  });
});
