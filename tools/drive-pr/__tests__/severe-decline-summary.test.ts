/**
 * A drive declines a severe summary-only finding only on an agreeing ruling,
 * and the next pass can enter its gate while a ruling is owed:
 * `answer-summary-finding.ts` and `drive-status.ts` against the fixture forge.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  binDir,
  gitCleanEnv,
  HEAD,
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
  withFixturePolicy,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn, skipLongDriveFixture } from "./drive-loop-harness.ts";
import { ago, ruling } from "./severe-decline-fixture.ts";
import { readState, writeState } from "./state-rows.ts";

useDrivePrSuite();

const HIGH_FP = "aaaaaaaaaaaaaaa1";
const LOW_FP = "bbbbbbbbbbbbbbb2";

const entry = (fingerprint: string, severity: string) => ({
  fingerprint,
  path: `src/${severity}.ts`,
  line: 4,
  severity,
  dimension: "correctness",
  category: "correctness",
  comment: `a ${severity} finding`,
  blocking: true,
});

function forge(stickyUpdatedAt = ago(60)) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    stickyUpdatedAt,
    backlogEntries: [entry(HIGH_FP, "high"), entry(LOW_FP, "low")],
  });
  const run = async (
    script: string,
    args: string[],
    stdin: string,
    drive = true,
  ) => {
    const proc = Bun.spawn(scriptArgv(join(SCRIPTS, script), ...args), {
      env: {
        ...gitCleanEnv(),
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        DRIVE_PR_FIXTURES: dir,
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
        DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
        JIG__dispatch__person: "maintainer",
        // A driver pass reads its policy from the base commit its driver names.
        ...(drive
          ? withFixturePolicy(process.cwd(), { DRIVE_PR_TARGET: "999" })
          : {}),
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
  return {
    dir,
    stateDir,
    answer: (fingerprint: string, outcome: string, drive = true, pr = "999") =>
      run(
        "answer-summary-finding.ts",
        ["--fingerprint", fingerprint, "--outcome", outcome, pr],
        "the caller checks it first",
        drive,
      ),
    batch: (answers: object[]) =>
      run(
        "answer-summary-finding.ts",
        ["--batch", "999"],
        JSON.stringify(answers),
      ),
    rule: (input: Record<string, unknown>) =>
      run("drive-state.ts", ["rule", "999"], JSON.stringify(input)),
    posted: () =>
      existsSync(join(dir, "posted.jsonl"))
        ? readFileSync(join(dir, "posted.jsonl"), "utf8")
        : "",
    declines: () => readState(stateDir, "999")?.severeDeclines,
    seed: (over: Partial<DriveState>) =>
      writeState(stateDir, "999", {
        ...(readState(stateDir, "999") ?? freshState(999)),
        ...over,
      }),
  };
}

describe("declining a summary-only finding in a drive", () => {
  for (const outcome of ["rejected", "wont-fix"])
    it(`refuses ${outcome} on a high one without a ruling, and posts nothing`, async () => {
      const f = forge();
      const r = await f.answer(HIGH_FP, outcome);
      expectSpawnExit(r, 7);
      expect(r.stderr).toContain(HIGH_FP);
      expect(f.posted()).toBe("");
      expect(f.declines()).toMatchObject([
        { key: HIGH_FP, kind: "finding", status: "owed", severity: "high" },
      ]);
    });

  it("posts it once the ruling agrees, and not on one that disagrees", async () => {
    const f = forge();
    await f.rule(ruling(HIGH_FP, { verdict: "fix-now" }));
    expectSpawnExit(await f.answer(HIGH_FP, "rejected"), 7);
    expect(f.posted()).toBe("");
    await f.rule(ruling(HIGH_FP));
    expect(await f.answer(HIGH_FP, "rejected")).toMatchObject({ exitCode: 0 });
    expect(f.posted()).toContain(HIGH_FP);
    expect(f.declines()).toMatchObject([
      { key: HIGH_FP, status: "declined", ruledBy: "arbiter" },
    ]);
  });

  it("refuses a ruling older than the summary edit", async () => {
    const f = forge(ago(1));
    expectSpawnExit(await f.rule(ruling(HIGH_FP, { contextAt: ago(10) })), 0);
    expectSpawnExit(await f.answer(HIGH_FP, "rejected"), 7);
    expect(f.posted()).toBe("");
  });

  it("refuses a ruling older than a person's conversation comment", async () => {
    const f = forge();
    const commentsPath = join(f.dir, "issue-comments.json");
    const comments = JSON.parse(readFileSync(commentsPath, "utf8"));
    comments.push({
      id: 8,
      body: "Wait, this finding needs another look.",
      user: { login: "maintainer", type: "User" },
      author_association: "OWNER",
      updated_at: ago(1),
    });
    writeFileSync(commentsPath, JSON.stringify(comments));
    expectSpawnExit(await f.rule(ruling(HIGH_FP, { contextAt: ago(10) })), 0);
    expectSpawnExit(await f.answer(HIGH_FP, "rejected"), 7);
    expect(f.posted()).toBe("");
  });

  it("refuses to answer a different pull request from inside a drive", async () => {
    const f = forge();
    expectSpawnExit(await f.rule(ruling(HIGH_FP)), 0);
    expectSpawnExit(await f.answer(HIGH_FP, "rejected", true, "998"), 7);
    expect(f.posted()).toBe("");
    expect(f.declines()).toBeUndefined();
  });

  it("discloses a summary decline only after a successful post", async () => {
    const f = forge();
    expectSpawnExit(await f.rule(ruling(HIGH_FP)), 0);
    const flag = join(f.dir, "fail-summary-post");
    writeFileSync(flag, "");
    expectSpawnExit(await f.answer(HIGH_FP, "rejected"), 1);
    expect(f.posted()).toBe("");
    expect(f.declines()).toMatchObject([{ key: HIGH_FP, status: "pending" }]);
  });

  it("recovers a delivered summary decline without a duplicate post", async () => {
    const f = forge();
    expectSpawnExit(await f.rule(ruling(HIGH_FP)), 0);
    writeFileSync(join(f.dir, "fail-summary-post"), "");
    expectSpawnExit(await f.answer(HIGH_FP, "rejected"), 1);
    expect(f.declines()).toMatchObject([{ key: HIGH_FP, status: "pending" }]);

    const path = join(f.dir, "issue-comments.json");
    const comments = JSON.parse(readFileSync(path, "utf8"));
    comments.push({
      id: 8,
      body: `**rejected** — the caller checks it first\n<!-- drive-pr-addressed: ${HIGH_FP} -->`,
      user: { login: "drive-user", type: "User" },
      author_association: "OWNER",
      updated_at: ago(1),
    });
    writeFileSync(path, JSON.stringify(comments));
    expectSpawnExit(await f.answer(HIGH_FP, "rejected"), 0);
    expect(f.posted()).toBe("");
    expect(f.declines()).toMatchObject([{ key: HIGH_FP, status: "declined" }]);
  });

  it("refuses a batch whole when one of its answers is refused", async () => {
    const f = forge();
    const answers = [LOW_FP, HIGH_FP].map((fingerprint) => ({
      fingerprint,
      outcome: "wont-fix",
      reason: "not worth it",
    }));
    expectSpawnExit(await f.batch(answers), 7);
    expect(f.posted()).toBe("");
    expectSpawnExit(await f.batch(answers.slice(0, 1)), 0);
    expect(f.posted()).toContain(LOW_FP);
  });

  it("asks for no ruling on a low one, a deferral, or outside a drive", async () => {
    const f = forge();
    expectSpawnExit(await f.answer(LOW_FP, "wont-fix"), 0);
    expectSpawnExit(await f.answer(HIGH_FP, "deferred"), 0);
    expect(f.declines() ?? []).toEqual([]);
    const g = forge();
    expectSpawnExit(await g.answer(HIGH_FP, "rejected", false), 0);
    expect(g.declines()).toBeUndefined();
  });
});

it.skipIf(skipLongDriveFixture)(
  "the real driver lets the next pass enter its gate with a severe ruling owed",
  async () => {
    const { dir, stateDir } = writeFixture(
      { threads: [], backlogEntries: [entry(HIGH_FP, "high")] },
      scratchClean.dir,
    );
    const log = join(dir, "pass.log");
    const script = join(dir, "severe-pass.ts");
    writeFileSync(
      script,
      `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const run = (name, args, stdin = "") => Bun.spawnSync(
  [process.execPath, join(${JSON.stringify(SCRIPTS)}, name), ...args],
  { stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe" },
);
appendFileSync(${JSON.stringify(log)}, "");
const gate = run("drive-status.ts", ["999", "--json", "--once", "--bump-attempt", "--head", "${HEAD}"]);
appendFileSync(${JSON.stringify(log)}, "gate " + gate.exitCode + "\\n");
if (gate.exitCode !== 0) console.error(gate.stderr.toString());
if (gate.exitCode === 0) {
  const answer = run("answer-summary-finding.ts",
    ["--fingerprint", "${HIGH_FP}", "--outcome", "rejected", "999"],
    "the caller checks it first",
  );
  appendFileSync(${JSON.stringify(log)}, "answer " + answer.exitCode + "\\n");
}
`,
    );
    const out = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--max-rounds",
        "4",
        "--",
        process.execPath,
        script,
        "999",
      ],
      undefined,
      { env: { JIG__dispatch__person: "maintainer" } },
    );
    expect(existsSync(log), out.stderr).toBe(true);
    expect(readFileSync(log, "utf8"), out.stderr).toContain(
      "gate 0\nanswer 7\ngate 0\nanswer 7\n",
    );
    expect(readState(stateDir, "999")?.parked).toEqual([]);
  },
  60_000,
);

it("decline proof refuses a summary edited after initial admission", async () => {
  const f = forge();
  expectSpawnExit(await f.rule(ruling(HIGH_FP)), 0);
  const comments = JSON.parse(
    readFileSync(join(f.dir, "issue-comments.json"), "utf8"),
  );
  comments[0].updated_at = ago(0);
  writeFileSync(
    join(f.dir, "edit-after-issue-read.json"),
    JSON.stringify(comments),
  );
  const result = await f.answer(HIGH_FP, "rejected");
  expect(f.posted(), result.stderr).toBe("");
  expectSpawnExit(result, 7);
});
