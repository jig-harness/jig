/**
 * drive-pr suite: drive-status.ts's structural-churn brake, end to end: the
 * counting gate that completes a same-file streak parks the drive under
 * `structural-churn` and exits HITL_PARKED; the standing park holds live
 * work, and a conflicting pull request reports PR_CONFLICTING before it; a
 * round carrying a high finding does not count; a file whose content
 * returns to an earlier one parks the drive.
 * Shared fixtures and probes live in drive-pr-harness.ts.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  writeFixture,
  park,
  probeIn,
  useDrivePrSuite,
  type FixtureThread,
  type ProbeResult,
} from "./drive-pr-harness.ts";
import { createStatusEscalationFixtures } from "./drive-pr-status-escalation-fixtures.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import { readState, writeState } from "./state-rows.ts";

useDrivePrSuite();

const { driveState } = createStatusEscalationFixtures();

const scratch = mkdtempSync(join(tmpdir(), "status-churn-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * A repository with one commit per round, each rewriting a.ts, whose ids are
 * the heads: a round is a distinct push, and its file contents are read.
 */
function history(
  rounds: number,
  contents?: readonly number[],
): { cwd: string; heads: string[] } {
  const cwd = mkdtempSync(join(scratch, "repo-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  const git = (...args: string[]): string => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, env, encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  const heads: string[] = [];
  for (let i = 1; i <= rounds; i++) {
    writeFileSync(
      join(cwd, "a.ts"),
      `export const round = ${contents?.[i - 1] ?? i};\n`,
    );
    git("add", ".");
    git("commit", "-q", "-m", `round ${i}`);
    heads.push(git("rev-parse", "HEAD"));
  }
  return { cwd, heads };
}

/** A reviewer finding on `a.ts`, at `severity` in Jig's own format. */
function finding(id: string, severity = "medium"): FixtureThread {
  return {
    id,
    path: "a.ts",
    bot: true,
    comments: [
      {
        author: "example-review[bot]",
        bot: true,
        body: `🟡 **${severity}** · 🏷️ category: docs\n\nReword this sentence.`,
      },
    ],
  };
}

const ENV = { JIG__dispatch__person: "maintainer" };

/** Run counting gates for rounds `1..severities.length`, one finding each. */
async function rounds(
  severities: string[],
  repo = history(severities.length + 1),
): Promise<{
  stateDir: string;
  results: ProbeResult[];
  repo: ReturnType<typeof history>;
}> {
  let stateDir = "";
  const results: ProbeResult[] = [];
  const { cwd, heads } = repo;
  for (const [i, severity] of severities.entries()) {
    const head = heads[i] as string;
    const fx = writeFixture({
      head,
      threads: [finding(`PRRT_${i}`, severity)],
    });
    stateDir ||= fx.stateDir;
    results.push(
      await probeIn(fx.dir, stateDir, head, ["--bump-attempt"], {
        env: ENV,
        cwd,
      }),
    );
  }
  return { stateDir, results, repo };
}

const exitOf = (r: ProbeResult) => ({
  ...r,
  stdout: JSON.stringify(r.json),
});

interface StoredPark {
  key: string;
  class?: string;
  decision?: { call: { options: { id: string }[]; recommended: string } };
}

async function stored(
  stateDir: string,
  cwd?: string,
): Promise<{
  parked: StoredPark[];
  churnAckRound?: number;
  roundPaths?: {
    round?: number;
    paths?: string[];
    severe?: boolean;
    blobs?: Record<string, string>;
  }[];
}> {
  return JSON.parse((await driveState(stateDir, ["get", "999"], cwd)).stdout);
}

describe("drive-status.ts structural-churn brake", () => {
  it("records churn evidence when GitHub reports an older base commit", async () => {
    const { cwd, heads } = history(3);
    const [base, head, policy] = heads as [string, string, string];
    const fx = writeFixture({ head, base, threads: [finding("PRRT_lag")] });
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"], {
      env: {
        ...ENV,
        DRIVE_PR_REVIEWER_APP: "example-review",
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: policy,
      },
      cwd,
    });
    expectSpawnExit(exitOf(r), 0);
    expect(r.state).toBe("ROUND_READY");
    const state = await stored(fx.stateDir, cwd);
    expect(state.roundPaths?.at(-1)?.blobs?.["a.ts"]).toBeDefined();
  });

  it("parks the drive when the same file churns for four non-severe rounds", async () => {
    const { stateDir, results, repo } = await rounds([
      "medium",
      "low",
      "medium",
      "low",
    ]);
    for (const r of results.slice(0, 3)) expectSpawnExit(exitOf(r), 0);
    const last = results[3] as ProbeResult;
    expectSpawnExit(exitOf(last), 8);
    expect(last.state).toBe("HITL_PARKED");
    expect(last.json.reason).toContain("structural churn (same-file)");
    expect(last.json.reason).toContain("rounds 1, 2, 3, 4");
    expect(last.json.work).toMatchObject({
      actionableParkKeys: ["structural-churn-r4"],
    });
    const state = await stored(stateDir, repo.cwd);
    expect(state.churnAckRound).toBe(4);
    const park = state.parked.find((p) => p.key === "structural-churn-r4");
    expect(park?.class).toBe("structural-churn");
    expect(park?.decision?.call.options.map((o) => o.id)).toEqual([
      "defer",
      "narrow",
      "continue",
    ]);
    expect(park?.decision?.call.recommended).toBe("defer");
  });

  it("records an unreconciled round without facts and stops rather than judging it", async () => {
    const { stateDir, repo } = await rounds(
      ["medium", "low", "medium"],
      history(4),
    );
    const head = repo.heads[3] as string;
    const fx = writeFixture({ head, threads: [finding("PRRT_3", "low")] });
    const r = await probeIn(fx.dir, stateDir, head, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
      reconcile: false,
    });
    expectSpawnExit(exitOf(r), 1);
    expect(r.state).toBe("INDETERMINATE");
    const state = await stored(stateDir, repo.cwd);
    expect(state.parked).toEqual([]);
    const entry = state.roundPaths?.at(-1);
    expect(entry?.severe).toBeUndefined();
    expect(entry?.blobs).toBeUndefined();
  });

  it("holds live work while its park stands", async () => {
    const { stateDir, repo } = await rounds(
      ["medium", "low", "medium", "low"],
      history(5),
    );
    const head = repo.heads[4] as string;
    const fx = writeFixture({ head, threads: [finding("PRRT_new")] });
    const r = await probeIn(fx.dir, stateDir, head, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(r), 8);
    expect(r.state).toBe("HITL_PARKED");
    expect(r.json.reason).toContain("structural-churn-r4");
    expect(r.json.work).toMatchObject({
      unresolvedThreads: 1,
      actionableParkKeys: ["structural-churn-r4"],
    });
  });

  it("does not park when a round in the streak carried a high finding", async () => {
    const { stateDir, results } = await rounds([
      "medium",
      "low",
      "high",
      "medium",
    ]);
    for (const r of results) expectSpawnExit(exitOf(r), 0);
    const state = await stored(stateDir);
    expect(state.parked).toEqual([]);
    expect(state.churnAckRound).toBeUndefined();
  });

  it("reports PR_CONFLICTING before a standing churn park, never ROUND_READY", async () => {
    const head = "c4a".padEnd(40, "0");
    const fx = writeFixture({
      head,
      mergeable: "CONFLICTING",
      threads: [finding("PRRT_live")],
    });
    await park(
      fx.stateDir,
      "structural-churn-r1",
      "finding",
      "structural-churn",
    );
    const calls = join(fx.dir, "calls");
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"], {
      env: { ...ENV, DRIVE_PR_STUB_GH_ARGS: calls },
    });
    expectSpawnExit(exitOf(r), 9);
    expect(r.state).toBe("PR_CONFLICTING");
    expect(r.json.reason).toContain("structural-churn-r1");
    expect(r.json.work).toMatchObject({ unresolvedThreads: 1 });
    const requests = readFileSync(calls, "utf8").split("\n");
    const threads = requests.findLastIndex((line) =>
      line.includes("reviewThreads"),
    );
    const recheck = requests.findLastIndex((line) =>
      line.includes("X-Drive-Pr-Caller: still-on-head"),
    );
    expect(threads).toBeGreaterThanOrEqual(0);
    expect(recheck).toBeGreaterThan(threads);
  });

  it("reports a standing churn park before an unfinished reviewer check", async () => {
    const head = "d5a".padEnd(40, "0");
    const fx = writeFixture({
      head,
      checkRuns: [
        {
          name: "AI review (shadow)",
          status: "in_progress",
          conclusion: null,
          app: "example-review",
        },
        {
          name: "AI review",
          status: "completed",
          conclusion: "skipped",
          app: "github-actions",
        },
      ],
      threads: [],
    });
    await park(
      fx.stateDir,
      "structural-churn-r1",
      "finding",
      "structural-churn",
    );
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"], {
      env: ENV,
    });
    expectSpawnExit(exitOf(r), 8);
    expect(r.state).toBe("HITL_PARKED");
    expect(r.json.reason).toContain("structural-churn-r1");
  });

  it("records the park but reports PR_CONFLICTING when the round that trips it conflicts", async () => {
    const { stateDir, repo } = await rounds(
      ["medium", "low", "medium"],
      history(4),
    );
    const head = repo.heads[3] as string;
    const fx = writeFixture({
      head,
      mergeable: "CONFLICTING",
      threads: [finding("PRRT_3", "low")],
    });
    const r = await probeIn(fx.dir, stateDir, head, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(r), 9);
    expect(r.state).toBe("PR_CONFLICTING");
    expect(r.json.reason).toContain("structural-churn-r4");
    const state = await stored(stateDir, repo.cwd);
    expect(state.parked.map((p) => p.key)).toEqual(["structural-churn-r4"]);
  });

  it("neither records facts nor parks a head the reviewer has not reviewed", async () => {
    const { stateDir, repo } = await rounds(
      ["medium", "low", "medium"],
      history(4),
    );
    const head = repo.heads[3] as string;
    const fx = writeFixture({
      head,
      mergeable: "CONFLICTING",
      reviewedSha: "1".repeat(40),
      threads: [finding("PRRT_3", "low")],
    });
    const r = await probeIn(fx.dir, stateDir, head, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(r), 0);
    expect(r.json.reason).not.toContain("structural churn");
    const state = await stored(stateDir, repo.cwd);
    expect(state.parked).toEqual([]);
    const last = state.roundPaths?.at(-1);
    expect(last?.severe).toBeUndefined();
    expect(last?.blobs).toBeUndefined();
  });

  it("parks on a file whose content returned to an earlier one (A, B, A)", async () => {
    // A real repository and real counting gates: three severe rounds on A, B,
    // C record their own blobs, and the final reviewed commit restores round
    // 1's content, so only the gate's own measurement of round 4 completes
    // the return.
    const repo = history(4, [1, 2, 3, 1]);
    const early = await rounds(["high", "high", "high"], repo);
    for (const r of early.results) expectSpawnExit(exitOf(r), 0);
    const recorded = (await stored(early.stateDir, repo.cwd)).roundPaths ?? [];
    expect(recorded.map((e) => Object.values(e.blobs ?? {}).length)).toEqual([
      1, 1, 1,
    ]);
    const head = repo.heads[3] as string;
    const fx = writeFixture({ head, threads: [finding("PRRT_live", "high")] });
    const r = await probeIn(fx.dir, early.stateDir, head, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(r), 8);
    expect(r.state).toBe("HITL_PARKED");
    expect(r.json.reason).toContain("structural churn (oscillation)");
    const park = (await stored(early.stateDir, repo.cwd)).parked.find(
      (p) => p.key === "structural-churn-r4",
    );
    expect(park?.class).toBe("structural-churn");
    expect(park?.decision?.call.options.map((o) => o.id)).toEqual([
      "defer",
      "narrow",
      "continue",
    ]);
  });

  it("is off when drive.churn_rounds is 0", async () => {
    let stateDir = "";
    const { cwd, heads } = history(5);
    for (let i = 1; i <= 5; i++) {
      const head = heads[i - 1] as string;
      const fx = writeFixture({ head, threads: [finding(`PRRT_${i}`)] });
      stateDir ||= fx.stateDir;
      const r = await probeIn(fx.dir, stateDir, head, ["--bump-attempt"], {
        env: { ...ENV, DRIVE_PR_CHURN_ROUNDS: "0" },
        cwd,
      });
      expectSpawnExit(exitOf(r), 0);
      expect(r.state).toBe("ROUND_READY");
    }
    const state = await stored(stateDir, cwd);
    expect(state.parked).toEqual([]);
  });

  it("fails closed when prior churn evidence was cut from the ledger, and parks once surviving rounds trip", async () => {
    const repo = history(5);
    const early = await rounds(["medium", "low", "medium"], repo);
    for (const r of early.results) expectSpawnExit(exitOf(r), 0);
    // Simulate a takeover whose ledger size cut dropped round 1 of the streak.
    const scoped = scopedStateDir(early.stateDir, repo.cwd);
    const current = readState(scoped, "999");
    expect(Array.isArray(current?.roundPaths)).toBe(true);
    if (current === null || !Array.isArray(current.roundPaths)) return;
    writeState(scoped, "999", {
      ...current,
      roundPaths: current.roundPaths.slice(1),
      churnEvidenceLost: true,
    });
    // Round 4 has only rounds 2..4 left in roundPaths (below the 4-round streak
    // threshold), so without the loss flag it would run the pass; with it, the
    // brake fails closed as INDETERMINATE.
    const head4 = repo.heads[3] as string;
    const fx4 = writeFixture({
      head: head4,
      threads: [finding("PRRT_4", "low")],
    });
    const r4 = await probeIn(
      fx4.dir,
      early.stateDir,
      head4,
      ["--bump-attempt", "--interval", "5", "--timeout", "20"],
      {
        env: ENV,
        cwd: repo.cwd,
        once: false,
      },
    );
    expectSpawnExit(exitOf(r4), 1);
    expect(r4.state).toBe("INDETERMINATE");
    expect(r4.json.reason).toContain("cut from the drive ledger");
    expect(r4.json.reason).toContain("clear-churn-evidence-lost 999");
    expect(r4.stderr).not.toContain("retrying");
    expect(readState(scoped, "999")?.churnEvidenceLost).toBe(true);

    const again = await probeIn(fx4.dir, early.stateDir, head4, [], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(again), 1);
    expect(again.json.reason).toContain("cut from the drive ledger");

    await driveState(
      early.stateDir,
      ["clear-churn-evidence-lost", "999"],
      repo.cwd,
    );
    expect(readState(scoped, "999")?.churnEvidenceLost).toBeUndefined();
    const resumed = await probeIn(fx4.dir, early.stateDir, head4, [], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(resumed), 0);
    expect(resumed.state).toBe("ROUND_READY");

    // The surviving rounds can still form a full streak after acknowledgment.
    const head5 = repo.heads[4] as string;
    const fx5 = writeFixture({
      head: head5,
      threads: [finding("PRRT_5", "medium")],
    });
    const r5 = await probeIn(
      fx5.dir,
      early.stateDir,
      head5,
      ["--bump-attempt"],
      {
        env: ENV,
        cwd: repo.cwd,
      },
    );
    expectSpawnExit(exitOf(r5), 8);
    expect(r5.state).toBe("HITL_PARKED");
    const after = readState(scoped, "999");
    expect(after?.churnAckRound).toBe(5);
    expect(after?.churnEvidenceLost).toBeUndefined();
  }, 30000);

  it("polls past a transient HEAD_MOVED from the churn brake without publishing facts", async () => {
    const repo = history(5);
    const early = await rounds(["medium", "low", "medium"], repo);
    for (const r of early.results) expectSpawnExit(exitOf(r), 0);
    const head4 = repo.heads[3] as string;
    const head5 = repo.heads[4] as string;
    const fx4 = writeFixture({
      head: head4,
      headMovesTo: head5,
      headMovesAfter: 2,
      threads: [finding("PRRT_4", "low")],
    });
    const r4 = await probeIn(
      fx4.dir,
      early.stateDir,
      head4,
      ["--bump-attempt", "--interval", "1", "--timeout", "3"],
      {
        env: { ...ENV, DRIVE_PR_STATUS_MIN_INTERVAL: "1" },
        cwd: repo.cwd,
        once: false,
      },
    );
    expectSpawnExit(exitOf(r4), 4);
    expect(r4.stderr).toContain("waiting");
    expect(r4.json.reason).toContain("gave up after 3s");
    const state = await stored(early.stateDir, repo.cwd);
    expect(state.parked).toEqual([]);
    const round4 = state.roundPaths?.at(-1);
    expect(round4?.severe).toBeUndefined();
    expect(round4?.blobs).toBeUndefined();
  }, 30000);

  it("withholds facts on a non-tripping counting round when the PR moves", async () => {
    const repo = history(2);
    const [head1, head2] = repo.heads as [string, string];
    const fx = writeFixture({
      head: head1,
      headMovesTo: head2,
      headMovesAfter: 2,
      threads: [finding("PRRT_1", "medium")],
    });
    const r = await probeIn(fx.dir, fx.stateDir, head1, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(r), 4);
    expect(r.state).toBe("HEAD_MOVED");
    const state = await stored(fx.stateDir, repo.cwd);
    const round1 = state.roundPaths?.at(-1);
    expect(round1?.severe).toBeUndefined();
    expect(round1?.blobs).toBeUndefined();
  });

  it.each(["head moved", "state unreadable"] as const)(
    "keeps measurements out of durable state with a cut marker when %s",
    async (failure) => {
      const repo = history(2);
      const [head1, head2] = repo.heads as [string, string];
      const fx = writeFixture({
        head: head1,
        ...(failure === "head moved"
          ? { headMovesTo: head2, headMovesAfter: 2 }
          : {}),
        threads: [finding("PRRT_1")],
      });
      const scoped = scopedStateDir(fx.stateDir, repo.cwd);
      const seed = await driveState(
        fx.stateDir,
        ["bump-round", "999", "--head", head1],
        repo.cwd,
      );
      expectSpawnExit({ ...seed, stderr: null }, 0);
      const initial = readState(scoped, "999");
      if (initial === null) throw new Error("expected drive state");
      writeState(scoped, "999", { ...initial, churnEvidenceLost: true });

      const preload = join(fx.dir, "observe-round-write.ts");
      const log = join(fx.dir, "first-paths-write.json");
      const module = new URL(
        "../../../packages/harness/src/skills/drive-pr/lib/state/client.ts",
        import.meta.url,
      ).pathname;
      writeFileSync(
        preload,
        `
        import { mock } from "bun:test";
        import { writeFileSync } from "node:fs";
        import * as real from ${JSON.stringify(module)};
        const original = real.runDriveState;
        let written = false;
        mock.module(${JSON.stringify(module)}, () => ({
          ...real,
          async runDriveState(args, opts) {
            if (written && args[0] === "get" && ${failure === "state unreadable"})
              return { code: 1, stdout: "", stderr: "test state reread failed" };
            const result = await original(args, opts);
            if (!written && args[0] === "record-paths" && result.code === 0) {
              written = true;
              writeFileSync(${JSON.stringify(log)}, result.stdout);
            }
            return result;
          },
        }));
      `,
      );
      const result = await probeIn(fx.dir, fx.stateDir, head1, [], {
        env: ENV,
        cwd: repo.cwd,
        preload,
      });
      expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([
        { round: 1, paths: ["a.ts"] },
      ]);
      expectSpawnExit(exitOf(result), failure === "head moved" ? 4 : 1);
      expect(result.state).toBe(
        failure === "head moved" ? "HEAD_MOVED" : "INDETERMINATE",
      );
      if (failure === "state unreadable")
        expect(result.json.reason).toContain("test state reread failed");
      expect(readState(scoped, "999")).toMatchObject({
        churnEvidenceLost: true,
        roundPaths: [{ round: 1, paths: ["a.ts"] }],
      });
      const cleared = await driveState(
        fx.stateDir,
        ["clear-churn-evidence-lost", "999"],
        repo.cwd,
      );
      expectSpawnExit({ ...cleared, stderr: null }, 0);
      expect(readState(scoped, "999")?.churnEvidenceLost).toBeUndefined();
      expect((await stored(fx.stateDir, repo.cwd)).roundPaths).toEqual([
        { round: 1, paths: ["a.ts"] },
      ]);
    },
  );

  it("withholds the park and clears replacement facts when the PR moves", async () => {
    const repo = history(5);
    const early = await rounds(["medium", "low", "medium"], repo);
    for (const r of early.results) expectSpawnExit(exitOf(r), 0);
    const head4 = repo.heads[3] as string;
    const head5 = repo.heads[4] as string;
    const fx = writeFixture({
      head: head4,
      headMovesTo: head5,
      // Liveness, evaluation and measurement certification see head 4.
      headMovesAfter: 3,
      threads: [finding("PRRT_4", "low")],
    });

    const preload = join(fx.dir, "replace-before-withdraw.ts");
    const client = new URL(
      "../../../packages/harness/src/skills/drive-pr/lib/state/client.ts",
      import.meta.url,
    ).pathname;
    writeFileSync(
      preload,
      `
      import { mock } from "bun:test";
      import * as real from ${JSON.stringify(client)};
      const orig = real.runDriveState;
      mock.module(${JSON.stringify(client)}, () => ({
        ...real,
        async runDriveState(args, opts) {
          const input = args[0] === "record-paths" && typeof opts?.stdin === "string"
            ? JSON.parse(opts.stdin) : {};
          if (input.judged || input.withdraw) {
            const injected = await orig(args, {
              ...opts,
              stdin: JSON.stringify({
                round: 4, paths: ["a.ts"], severe: true,
                blobs: { "a.ts": "f".repeat(40) },
              }),
            });
            if (injected.code !== 0) throw new Error("replacement fixture failed");
          }
          return orig(args, opts);
        },
      }));
    `,
    );
    const result = await probeIn(fx.dir, early.stateDir, head4, [], {
      preload,
      env: ENV,
      cwd: repo.cwd,
    });
    expectSpawnExit(exitOf(result), 4);
    expect(result.state).toBe("HEAD_MOVED");
    const state = await stored(early.stateDir, repo.cwd);
    expect(state.parked).toEqual([]);
    expect(state.churnAckRound).toBeUndefined();
    expect(state.roundPaths?.at(-1)?.severe).toBeUndefined();
    expect(state.roundPaths?.at(-1)?.blobs).toBeUndefined();
  });

  it("binds production record-paths to the counted round and refuses a superseded write", async () => {
    const repo = history(3);
    const [head1, head2] = repo.heads as [string, string];
    const fx = writeFixture({
      head: head1,
      threads: [finding("PRRT_1", "medium")],
    });
    const logFile = join(fx.dir, "record-paths-input.json");
    const preload = join(fx.dir, "supersede-round.ts");
    const clientModule = new URL(
      "../../../packages/harness/src/skills/drive-pr/lib/state/client.ts",
      import.meta.url,
    ).pathname;
    const round2Blob = "e".repeat(40);
    writeFileSync(
      preload,
      `
      import { mock } from "bun:test";
      import { writeFileSync } from "node:fs";
      import * as real from ${JSON.stringify(clientModule)};
      const orig = real.runDriveState;
      let superseded = false;
      mock.module(${JSON.stringify(clientModule)}, () => ({
        ...real,
        async runDriveState(args, opts) {
          if (args[0] === "record-paths" && typeof opts?.stdin === "string" && !superseded) {
            superseded = true;
            writeFileSync(${JSON.stringify(logFile)}, opts.stdin);
            await orig(["bump-round", "999", "--head", ${JSON.stringify(head2)}], opts);
            await orig(["record-paths", "999", "--stdin-json"], {
              ...opts,
              stdin: JSON.stringify({
                paths: ["b.ts"],
                severe: true,
                blobs: { "b.ts": ${JSON.stringify(round2Blob)} },
                round: 2,
              }),
            });
          }
          return orig(args, opts);
        },
      }));
    `,
    );
    const r = await probeIn(fx.dir, fx.stateDir, head1, ["--bump-attempt"], {
      env: ENV,
      cwd: repo.cwd,
      preload,
    });
    expectSpawnExit(exitOf(r), 1);
    expect(r.state).toBe("INDETERMINATE");
    const sent = JSON.parse(readFileSync(logFile, "utf8")) as {
      round?: number;
    };
    expect(sent.round).toBe(1);
    const state = await stored(fx.stateDir, repo.cwd);
    expect(state.roundPaths).toEqual([
      {
        round: 2,
        paths: ["b.ts"],
        severe: true,
        blobs: { "b.ts": round2Blob },
      },
    ]);
  });
});
