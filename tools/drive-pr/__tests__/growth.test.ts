/**
 * growth.test.ts — change growth after review begins: the baseline head,
 * the test/other measurement, the advisory signal, the each-round size
 * budget recheck and the framed scope decision.
 *
 * The predicate layer is pure over hand-built trees and events; one end-to-end
 * probe runs the real `drive-status.ts` over a scratch git repository, so
 * the report's growth figures, advisory signal and unchanged exit are
 * exercised on a measured change.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  growthBetween,
  growthSignal,
  measureTree,
  readyBaselineHead,
  sizeBudgetStatus,
  type GrowthSettings,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/growth.ts";
import {
  SIZE_BUDGET_CLASS,
  sizeBudgetDecision,
  sizeBudgetKey,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/budget-decision.ts";
import {
  aggregateGrowthReplay,
  withThresholds,
  renderGrowthReplay,
  type GrowthReplayRecord,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/growth-replay.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { runGrowthReplay } from "../../../packages/harness/src/skills/drive-pr/growth-replay.ts";
import type { PrSample } from "../../../packages/harness/src/skills/drive-pr/lib/sample.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  probeIn,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { writeState } from "./state-rows.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

useDrivePrSuite();

const SETTINGS: GrowthSettings = { rounds: 2, ratio: 0.5, floorLines: 100 };

function tree(lines: Record<string, number>) {
  const numstat = Object.entries(lines)
    .map(([path, n]) => `${n}\t0\t${path}`)
    .join("\n");
  return measureTree(numstat);
}

describe("growth — baseline at the ready-for-review head", () => {
  const commits = [
    { oid: "a".repeat(40), committedDate: "2026-01-01T00:00:00Z" },
    { oid: "b".repeat(40), committedDate: "2026-01-02T00:00:00Z" },
    { oid: "c".repeat(40), committedDate: "2026-01-03T00:00:00Z" },
  ];

  it("uses the READY head, not a draft review's earlier head", () => {
    const ready = readyBaselineHead({
      createdAt: "2026-01-01T01:00:00Z",
      events: [
        { event: "reviewed" },
        {
          event: "ready_for_review",
          created_at: "2026-01-02T12:00:00Z",
          commit_id: "b".repeat(40),
        },
      ],
      commits,
    });
    expect(ready).toEqual({
      head: "b".repeat(40),
      source: "ready-event",
      at: "2026-01-02T12:00:00Z",
    });
  });

  it("uses the commit at or before the ready time when the event names none", () => {
    const ready = readyBaselineHead({
      createdAt: null,
      events: [
        { event: "ready_for_review", created_at: "2026-01-02T12:00:00Z" },
      ],
      commits,
    });
    expect(ready.head).toBe("b".repeat(40));
    expect(ready.source).toBe("ready-event");
  });

  it("uses the opening head when the PR opened Ready (no ready event)", () => {
    const ready = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [],
      commits,
    });
    expect(ready).toEqual({
      head: "a".repeat(40),
      source: "opened",
      at: "2026-01-01T12:00:00Z",
    });
  });

  it("has no baseline for a draft never marked Ready", () => {
    const ready = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [
        { event: "convert_to_draft", created_at: "2026-01-01T13:00:00Z" },
      ],
      commits,
    });
    // A pull request opened Ready then converted to draft still has its
    // opening head; a timeline that cannot be read has none.
    expect(ready.head).toBe("a".repeat(40));
    const unreadable = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [{ event: "ready_for_review", created_at: "not-a-time" }],
      commits,
    });
    expect(unreadable.head).toBeNull();
  });
});

describe("growth — test lines apart, base merges and conflict repair add none", () => {
  it("raises on growth across new files with no repeated file", () => {
    const baseline = tree({ "a.ts": 100 });
    const head = tree({ "a.ts": 100, "b.ts": 150 });
    const figures = growthBetween(baseline, head);
    expect(figures.other.grownLines).toBe(150);
    expect(figures.other.grownFiles).toBe(1);
    expect(growthSignal(figures, 2, SETTINGS).due).toBe(true);
  });

  it("does not raise when the change only adds tests", () => {
    const baseline = tree({ "a.ts": 100 });
    const head = tree({ "a.ts": 100, "a_test.ts": 400 });
    const figures = growthBetween(baseline, head);
    expect(figures.other.grownLines).toBe(0);
    expect(figures.test.grownLines).toBe(400);
    const signal = growthSignal(figures, 4, SETTINGS);
    expect(signal.due).toBe(false);
    expect(signal.testLines).toBe(400);
  });

  it("does not raise on a base merge, whose net difference does not grow", () => {
    const baseline = tree({ "a.ts": 100, "b.ts": 150 });
    const head = tree({ "a.ts": 100, "b.ts": 150 });
    const figures = growthBetween(baseline, head);
    expect(figures.other.grownLines).toBe(0);
    expect(growthSignal(figures, 4, SETTINGS).due).toBe(false);
    expect(
      growthSignal(
        growthBetween(
          tree({ "a.ts": 100 }),
          tree({ "a.ts": 100, "b.ts": 150 }),
        ),
        4,
        SETTINGS,
        { baseMerge: true },
      ).due,
    ).toBe(false);
  });

  it("does not raise on a conflict-repair round", () => {
    const figures = growthBetween(
      tree({ "a.ts": 100 }),
      tree({ "a.ts": 100, "b.ts": 150 }),
      { conflictRepair: true },
    );
    expect(figures.conflictRepair).toBe(true);
    expect(growthSignal(figures, 4, SETTINGS).due).toBe(false);
  });

  it("does not raise before the declared rounds since Ready", () => {
    const figures = growthBetween(
      tree({ "a.ts": 100 }),
      tree({ "a.ts": 100, "b.ts": 150 }),
    );
    expect(growthSignal(figures, 1, SETTINGS).due).toBe(false);
  });

  it("reports the uncounted audit record apart, as the size budget does", () => {
    const stats = measureTree("10\t0\ta.ts\n500\t0\t.config/jig-audit.yaml\n");
    expect(stats.other.reduce((n, f) => n + f.lines, 0)).toBe(10);
    expect(stats.uncounted).toEqual([
      {
        path: ".config/jig-audit.yaml",
        lines: 500,
        why: "the audit record, rewritten by every audit",
      },
    ]);
  });
});

describe("size budget — rechecked each round", () => {
  it("does nothing without a budget", () => {
    expect(sizeBudgetStatus(null, 100, 900)).toBeNull();
  });

  it("asks the pass to return under or park when the head crossed since opening", () => {
    const crossed = sizeBudgetStatus(200, 100, 250);
    expect(crossed).toMatchObject({
      over: true,
      crossedSinceOpen: true,
      action: "return-under-or-park",
    });
    const returned = sizeBudgetStatus(200, 100, 180);
    expect(returned).toMatchObject({ over: false, action: "none" });
  });

  it("does not treat a change that opened over budget as a crossing", () => {
    const over = sizeBudgetStatus(200, 250, 300);
    expect(over).toMatchObject({
      over: true,
      crossedSinceOpen: false,
      action: "none",
    });
  });

  it("parks the framed scope decision under the scope class", () => {
    const decision = sizeBudgetDecision("42", 3, 250, 200);
    expect(decision.class).toBe(SIZE_BUDGET_CLASS);
    expect(decision.call.options.map((o) => o.id)).toEqual([
      "defer",
      "narrow",
      "continue",
    ]);
    expect(decision.call.recommended).toBe("narrow");
    expect(sizeBudgetKey(3)).toBe("size-budget-r3");
  });

  it("records park-budget through the real state CLI under the scope class", async () => {
    const fx = writeFixture({ head: "a".repeat(40), threads: [] });
    const state = freshState(999);
    state.rounds = 3;
    writeState(fx.stateDir, "999", state);
    const env = {
      ...gitCleanEnv(),
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      DRIVE_PR_STATE_DIR: fx.stateDir,
      DRIVE_PR_FIXTURES: fx.dir,
      JIG__dispatch__person: "maintainer",
    };
    const proc = Bun.spawn(
      [
        process.execPath,
        join(SCRIPTS, "drive-state.ts"),
        "park-budget",
        "999",
        "--round",
        "3",
      ],
      {
        env,
        stdin: new Response(
          JSON.stringify(sizeBudgetDecision("999", 3, 250, 200)),
        ),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stderr, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`code=${code} err=${stderr}`);
    const get = spawnSync(
      process.execPath,
      [join(SCRIPTS, "drive-state.ts"), "get", "999"],
      { env, encoding: "utf8" },
    );
    expect(get.status).toBe(0);
    const parsed = JSON.parse(get.stdout) as {
      parked: Array<{ key: string; class?: string }>;
    };
    expect(
      parsed.parked.some(
        (p) => p.key === sizeBudgetKey(3) && p.class === SIZE_BUDGET_CLASS,
      ),
    ).toBe(true);
  });
});

describe("growth replay — distribution with denominators and coverage", () => {
  const records: GrowthReplayRecord[] = [
    {
      pr: 1,
      measured: true,
      grownLines: 0,
      testLines: 120,
      grownFiles: 1,
      rounds: 2,
      signalRaised: false,
      postMergeRepair: false,
    },
    {
      pr: 2,
      measured: true,
      grownLines: 250,
      testLines: 10,
      grownFiles: 3,
      rounds: 4,
      signalRaised: true,
      postMergeRepair: true,
    },
    {
      pr: 3,
      measured: false,
      grownLines: 0,
      testLines: 0,
      grownFiles: 0,
      rounds: 1,
      signalRaised: false,
      postMergeRepair: null,
    },
    {
      pr: 4,
      measured: true,
      grownLines: 20,
      testLines: 0,
      grownFiles: 1,
      rounds: 2,
      signalRaised: false,
      postMergeRepair: true,
    },
  ];

  it("declares thresholds first and names every denominator and coverage", () => {
    const summary = withThresholds(aggregateGrowthReplay(records), SETTINGS);
    expect(summary.sampled).toBe(4);
    expect(summary.measured).toBe(3);
    expect(summary.growthCoverage).toBe(0.75);
    expect(summary.buckets.find((b) => b.id === "200-499")).toEqual({
      id: "200-499",
      count: 1,
      share: 1 / 3,
    });
    expect(summary.testOnly).toBe(1);
    expect(summary.signalRaised).toBe(1);
    expect(summary.signalShare).toBe(1 / 3);
    expect(summary.repairMeasured).toBe(3);
    expect(summary.repairCoverage).toBe(0.75);
    expect(summary.repairShare).toBe(2 / 3);
    expect(summary.growthPark).toBe("future");
    const text = renderGrowthReplay(summary);
    expect(text.indexOf("thresholds first")).toBeLessThan(
      text.indexOf("distribution of"),
    );
    expect(text).toContain("3/4");
    expect(text).toContain("coverage 75.0%");
    expect(text).toContain("future");
  });

  it("prints n/a rather than 0% when nothing was measured", () => {
    const summary = withThresholds(
      aggregateGrowthReplay([records[2] as GrowthReplayRecord]),
      SETTINGS,
    );
    expect(summary.growthCoverage).toBe(0);
    expect(summary.signalShare).toBeNull();
    expect(renderGrowthReplay(summary)).toContain("n/a");
  });
});

describe("growth replay command — window composition", () => {
  it("runs the replay over the window and prints the rendered report", async () => {
    const calls: string[] = [];
    const sample = (pr: number, head: string): PrSample => ({
      // PR 2's last commit predates the ready mark, so it has no growth.
      pr,
      title: `pr ${pr}`,
      state: "MERGED",
      additions: 100,
      deletions: 0,
      changedFiles: 1,
      baseRefName: "main",
      headRefOid: head,
      createdAt: "2026-01-01T00:00:00Z",
      mergedAt: "2026-01-02T00:00:00Z",
      mergeCommitOid: head,
      commits: [
        {
          oid: "a".repeat(40),
          committedDate: "2026-01-01T00:00:00Z",
          additions: 100,
          deletions: 0,
          parents: 1,
          parentOids: [],
          headline: "a",
        },
        {
          oid: head,
          committedDate:
            pr === 2 ? "2026-01-01T00:10:00Z" : "2026-01-01T01:00:00Z",
          additions: 150,
          deletions: 0,
          parents: 1,
          parentOids: [],
          headline: "b",
        },
      ],
      reviews: [
        {
          oid: "a".repeat(40),
          submittedAt: "2026-01-01T00:30:00Z",
          author: "review-bot",
          isBot: true,
          initiating: true,
        },
        {
          oid: head,
          submittedAt: "2026-01-01T02:00:00Z",
          author: "review-bot",
          isBot: true,
          initiating: true,
        },
      ],
      threads: [],
    });
    const heads: Record<number, string> = {
      1: "b".repeat(40),
      2: "c".repeat(40),
      3: "d".repeat(40),
    };
    const result = await runGrowthReplay(
      { days: 7, until: "2026-01-09", limit: 10, json: false },
      {
        nowMs: () => Date.parse("2026-01-10T00:00:00Z"),
        listMergedPrs: async (since, until, limit) => {
          calls.push(`${since}..${until} limit=${limit}`);
          return [
            { number: 1, title: "one", mergedAt: "2026-01-02T00:00:00Z" },
            { number: 2, title: "two", mergedAt: "2026-01-03T00:00:00Z" },
            {
              number: 3,
              title: 'Revert "one (#1)"',
              mergedAt: "2026-01-04T00:00:00Z",
            },
          ];
        },
        samplePr: async (pr) => {
          const one = sample(pr, heads[pr] as string);
          return pr === 3 ? { ...one, reviews: one.reviews.slice(0, 1) } : one;
        },
        timeline: async () => [
          { event: "ready_for_review", created_at: "2026-01-01T00:15:00Z" },
        ],
        numstat: async (_base, head) =>
          head === "a".repeat(40)
            ? "100\t0\ta.ts\n"
            : "100\t0\ta.ts\n150\t0\tb.ts\n",
        settings: () => SETTINGS,
        note: () => undefined,
      },
    );
    if (!result.ok) throw new Error(result.reason);
    expect(calls).toEqual(["2026-01-02..2026-01-08 limit=11"]);
    expect(result.summary.sampled).toBe(3);
    expect(result.summary.measured).toBe(3);
    expect(result.summary.signalRaised).toBe(1);
    expect(result.summary.repairMeasured).toBe(2);
    expect(result.summary.repairCount).toBe(1);
    expect(renderGrowthReplay(result.summary)).toContain(
      "thresholds first: rounds >= 2, ratio >= 0.5, floor >= 100",
    );
  });
});

describe("drive-status growth advisory is advisory only", () => {
  const scratch = mkdtempSync(join(tmpdir(), "growth-status-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("reports growth and raises the signal without changing state or exit", async () => {
    const repo = mkdtempSync(join(scratch, "repo-"));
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
        { cwd: repo, env, encoding: "utf8" },
      );
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.ts"), "export const base = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "a.ts"), "export const ready = 1;\n".repeat(100));
    git("add", ".");
    git("commit", "-q", "-m", "ready");
    const ready = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "b.ts"), "export const grown = 1;\n".repeat(150));
    git("add", ".");
    git("commit", "-q", "-m", "grow");
    const head = git("rev-parse", "HEAD");

    const fx = writeFixture(
      {
        head,
        base,
        threads: [
          {
            id: "PRRT_growth",
            path: "b.ts",
            bot: true,
            comments: [
              {
                author: "example-review[bot]",
                bot: true,
                body: "🟡 **medium** · 🏷️ category: docs\n\nReword.",
              },
            ],
          },
        ],
      },
      repo,
    );
    writeFileSync(
      join(fx.dir, "timeline.json"),
      JSON.stringify([
        {
          event: "ready_for_review",
          created_at: "2026-01-02T12:00:00Z",
          commit_id: ready,
        },
      ]),
    );
    const state = freshState(999);
    state.rounds = 2;
    state.readyMarkedRound = 1;
    state.lastCountedHead = ready;
    writeState(fx.stateDir, "999", state);
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"], {
      cwd: repo,
    });
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: JSON.stringify(r.json),
        stderr: r.stderr,
      },
      0,
    );
    expect(r.json.state).toBe("ROUND_READY");
    expect(r.json.growthEscalationDue).toBe(true);
    expect((r.json.growth as Record<string, unknown>).baselineHead).toBe(ready);
    expect((r.json.growth as Record<string, unknown>).head).toBe(head);
    // No park and no exit change: the run parked nothing, and the stored
    // state gained only this round's own counters and anchors.
    const get = spawnSync(
      process.execPath,
      [join(SCRIPTS, "drive-state.ts"), "get", "999"],
      {
        cwd: repo,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          DRIVE_PR_STATE_DIR: fx.stateDir,
          DRIVE_PR_FIXTURES: fx.dir,
        },
        encoding: "utf8",
      },
    );
    expect(get.status).toBe(0);
    const after = JSON.parse(get.stdout) as {
      parked: unknown[];
      rounds: number;
    };
    expect(after.rounds).toBe(3);
    expect(after.parked).toEqual([]);
  });
});
