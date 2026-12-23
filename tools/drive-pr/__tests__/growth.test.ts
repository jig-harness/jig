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
  openingBaselineHead,
  readyBaselineHead,
  sizeBudgetConvergenceBlock,
  sizeBudgetStatus,
  type GrowthSettings,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/growth.ts";
import {
  SIZE_BUDGET_CLASS,
  SIZE_BUDGET_FALLBACK_CLASS,
  resolveSizeBudgetClass,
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
    .map(([path, n]) => `${n}\t0\t${path}\0`)
    .join("");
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

  it("uses a corroborated commit at or before ready time, and returns null when uncorroborated", () => {
    // Single commit at/before Ready is unambiguous.
    const single = readyBaselineHead({
      createdAt: null,
      events: [
        { event: "ready_for_review", created_at: "2026-01-01T12:00:00Z" },
      ],
      commits,
      isDraft: false,
    });
    expect(single.head).toBe("a".repeat(40));
    expect(single.source).toBe("ready-event");

    // Two commits at/before Ready without server witness could include a locally prepared commit pushed later.
    const uncorroborated = readyBaselineHead({
      createdAt: null,
      events: [
        { event: "ready_for_review", created_at: "2026-01-02T12:00:00Z" },
      ],
      commits,
      isDraft: false,
    });
    expect(uncorroborated.head).toBeNull();

    // A server-side witness at/before Ready corroborates the head.
    const corroborated = readyBaselineHead({
      createdAt: null,
      events: [
        {
          event: "reviewed",
          submitted_at: "2026-01-02T10:00:00Z",
          commit_id: "b".repeat(40),
        },
        { event: "ready_for_review", created_at: "2026-01-02T12:00:00Z" },
      ],
      commits,
      isDraft: false,
    });
    expect(corroborated.head).toBe("b".repeat(40));
    expect(corroborated.source).toBe("ready-event");
  });

  it("uses the opening head only with positive evidence the PR opened Ready", () => {
    const openedReady = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [],
      commits,
      isDraft: false,
    });
    expect(openedReady).toEqual({
      head: "a".repeat(40),
      source: "opened",
      at: "2026-01-01T12:00:00Z",
    });

    // A draft never marked Ready (no ready_for_review and no convert_to_draft) has no Ready baseline.
    const pureDraft = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [],
      commits,
      isDraft: true,
    });
    expect(pureDraft.head).toBeNull();

    // A failed timeline read (events: null) never substitutes opening head even when currently Ready.
    const failedTimeline = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: null,
      commits,
      isDraft: false,
    });
    expect(failedTimeline.head).toBeNull();
  });

  it("handles convert_to_draft, force-push after mark, truncation, and unreadable timelines", () => {
    // A PR opened Ready then converted to draft has positive convert_to_draft evidence.
    const converted = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [
        { event: "convert_to_draft", created_at: "2026-01-01T13:00:00Z" },
      ],
      commits,
      isDraft: true,
    });
    expect(converted.head).toBe("a".repeat(40));

    // Unreadable timeline returns null.
    const unreadable = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [{ event: "ready_for_review", created_at: "not-a-time" }],
      commits,
      isDraft: false,
    });
    expect(unreadable.head).toBeNull();

    // Force-push after the mark invalidates uncorroborated commit fallback.
    const forcePushed = readyBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [
        {
          event: "head_ref_force_pushed",
          created_at: "2026-01-02T00:00:00Z",
        },
      ],
      commits,
      isDraft: false,
    });
    expect(forcePushed.head).toBeNull();

    // Truncated history returns null.
    const truncated = openingBaselineHead({
      createdAt: "2026-01-01T12:00:00Z",
      events: [],
      commits,
      commitsTruncated: true,
    });
    expect(truncated).toBeNull();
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
    const stats = measureTree(
      "10\t0\ta.ts\x00500\t0\t.config/jig-audit.yaml\0",
    );
    expect(stats.other.reduce((n, f) => n + f.lines, 0)).toBe(10);
    expect(stats.uncounted).toEqual([
      {
        path: ".config/jig-audit.yaml",
        lines: 500,
        why: "the audit record, rewritten by every audit",
      },
    ]);
  });

  it("leaves out declared paths and counts a rename by its changed lines", () => {
    const rules = [
      { pattern: "gen/**", kind: "glob" as const, why: "declared generated" },
    ];
    const stats = measureTree(
      [
        "300\t20\tgen/api.ts",
        "0\t0\t\0src/old.ts\0src/new.ts",
        "7\t5\t\0src/moved.ts\0gen/moved.ts",
        "4\t0\tsrc/a.test.ts",
        "",
      ].join("\0"),
      rules,
    );
    expect(stats.other).toEqual([
      { path: "src/new.ts", lines: 0 },
      { path: "src/moved.ts", lines: 5 },
    ]);
    expect(stats.test).toEqual([{ path: "src/a.test.ts", lines: 4 }]);
    expect(stats.uncounted.map((u) => [u.path, u.lines])).toEqual([
      ["gen/api.ts", 320],
      ["src/moved.ts => gen/moved.ts", 7],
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

  it("parks the framed scope decision under scope, falling back to human-decision", () => {
    const head = "a".repeat(40);
    const decision = sizeBudgetDecision("42", 3, 250, 200, head);
    expect(decision.class).toBe(SIZE_BUDGET_CLASS);
    expect(decision.call.question).toContain(head);
    expect(decision.call.options.map((o) => o.id)).toEqual([
      "defer",
      "narrow",
      "continue",
    ]);
    expect(decision.call.recommended).toBe("narrow");
    expect(sizeBudgetKey(3)).toBe("size-budget-r3");
    expect(resolveSizeBudgetClass(["merge", "human-decision"])).toBe(
      SIZE_BUDGET_FALLBACK_CLASS,
    );
  });

  it("records park-budget through the real state CLI without stdin JSON", async () => {
    const head = "a".repeat(40);
    const repo = mkdtempSync(join(tmpdir(), "growth-park-budget-"));
    try {
      const { mkdirSync, readFileSync } = await import("node:fs");
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      mkdirSync(join(repo, ".config"), { recursive: true });
      const overlayPath = join(repo, ".config", "jig.yaml");
      const baseOverlay = readFileSync(
        join(import.meta.dir, "fixtures", "overlay.yaml"),
        "utf8",
      );
      writeFileSync(
        overlayPath,
        `${baseOverlay}\npull_requests:\n  size_budget: 200\n`,
      );
      const fx = writeFixture({ head, threads: [] }, repo);
      const state = freshState(999);
      state.rounds = 3;
      writeState(fx.stateDir, "999", state);
      const env = {
        ...gitCleanEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        DRIVE_PR_STATE_DIR: fx.stateDir,
        DRIVE_PR_FIXTURES: fx.dir,
        JIG_OVERLAY: overlayPath,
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
          "--head",
          head,
          "--changed-lines",
          "250",
          "--budget",
          "200",
        ],
        {
          cwd: repo,
          env,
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
        { cwd: repo, env, encoding: "utf8" },
      );
      expect(get.status).toBe(0);
      const parsed = JSON.parse(get.stdout) as {
        parked: Array<{ key: string; class?: string; reason?: string }>;
      };
      expect(
        parsed.parked.some(
          (p) =>
            p.key === sizeBudgetKey(3) &&
            p.class === SIZE_BUDGET_CLASS &&
            p.reason?.includes(head),
        ),
      ).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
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
        timeline: async (pr) =>
          pr === "2"
            ? [
                {
                  event: "ready_for_review",
                  created_at: "2026-01-01T00:15:00Z",
                  commit_id: heads[2],
                },
              ]
            : [
                {
                  event: "ready_for_review",
                  created_at: "2026-01-01T00:15:00Z",
                },
              ],
        tree: async (_base, head) =>
          tree(
            head === "a".repeat(40)
              ? { "a.ts": 100 }
              : { "a.ts": 100, "b.ts": 150 },
          ),
        settings: () => SETTINGS,
        note: () => undefined,
      },
    );
    if (!result.ok) throw new Error(result.reason);
    expect(calls).toEqual(["2026-01-02..2026-01-08 limit=11"]);
    expect(result.summary.cohort).toEqual({
      since: "2026-01-02",
      until: "2026-01-09",
      days: 7,
      limit: 10,
      capped: false,
    });
    expect(result.summary.sampled).toBe(3);
    expect(result.summary.measured).toBe(3);
    expect(result.summary.signalRaised).toBe(1);
    expect(result.summary.repairMeasured).toBe(2);
    expect(result.summary.repairCount).toBe(1);
    expect(renderGrowthReplay(result.summary)).toContain(
      "thresholds first: rounds >= 2, ratio >= 0.5, floor >= 100",
    );
    expect(renderGrowthReplay(result.summary)).toContain(
      "window      2026-01-02..2026-01-09 (7d, limit 10)",
    );
  });

  it("reports cohort truncation and treats failed timelines as unmeasured", async () => {
    const result = await runGrowthReplay(
      { days: 7, until: "2026-01-09", limit: 1, json: true },
      {
        nowMs: () => Date.parse("2026-01-10T00:00:00Z"),
        listMergedPrs: async () => [
          { number: 1, title: "one", mergedAt: "2026-01-02T00:00:00Z" },
          { number: 2, title: "two", mergedAt: "2026-01-03T00:00:00Z" },
        ],
        samplePr: async (pr) => ({
          pr,
          title: `pr ${pr}`,
          state: "MERGED",
          additions: 100,
          deletions: 0,
          changedFiles: 1,
          baseRefName: "main",
          headRefOid: "b".repeat(40),
          createdAt: "2026-01-01T00:00:00Z",
          mergedAt: "2026-01-02T00:00:00Z",
          mergeCommitOid: "b".repeat(40),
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
          ],
          reviews: [],
          threads: [],
        }),
        timeline: async () => null,
        tree: async () => tree({ "a.ts": 100 }),
        settings: () => SETTINGS,
        note: () => undefined,
      },
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.summary.cohort?.capped).toBe(true);
    expect(result.summary.measured).toBe(0);
    expect(result.summary.unmeasured).toBe(1);
    expect(renderGrowthReplay(result.summary)).toContain("CAPPED");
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

  it("emits explicit null advisory fields on --no-count", async () => {
    const fx = writeFixture({ head: "a".repeat(40), threads: [] });
    const r = await probeIn(fx.dir, fx.stateDir, "a".repeat(40), [
      "--no-count",
    ]);
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: JSON.stringify(r.json),
        stderr: r.stderr,
      },
      3,
    );
    expect("growth" in r.json).toBe(true);
    expect("growthEscalationDue" in r.json).toBe(true);
    expect("sizeBudget" in r.json).toBe(true);
    expect(r.json.growth).toBeNull();
    expect(r.json.growthEscalationDue).toBeNull();
    expect(r.json.sizeBudget).toBeNull();
  });

  it("returns null baseline when all retained commits postdate the mark", () => {
    const laterCommits = [
      { oid: "b".repeat(40), committedDate: "2026-01-03T00:00:00Z" },
      { oid: "c".repeat(40), committedDate: "2026-01-04T00:00:00Z" },
    ];
    const ready = readyBaselineHead({
      createdAt: "2026-01-01T00:00:00Z",
      events: [
        { event: "ready_for_review", created_at: "2026-01-02T00:00:00Z" },
      ],
      commits: laterCommits,
    });
    expect(ready.head).toBeNull();
  });

  it("exposes over-budget with missing opening evidence as unresolved", () => {
    const status = sizeBudgetStatus(200, null, 250);
    expect(status?.over).toBe(true);
    expect(status?.crossedSinceOpen).toBeNull();
    expect(status?.action).toBe("unresolved");
    expect(status && sizeBudgetConvergenceBlock(status)).toBe("indeterminate");
  });

  it("blocks live work when a size-budget park stands", async () => {
    const head = "a".repeat(40);
    const fx = writeFixture({
      head,
      threads: [
        {
          id: "PRRT_live_budget",
          path: "b.ts",
          bot: true,
          comments: [
            {
              author: "example-review[bot]",
              bot: true,
              body: "🟡 **medium** · 🏷️ category: correctness\n\nFix.",
            },
          ],
        },
      ],
    });
    const state = freshState(999);
    state.rounds = 3;
    state.parked = [
      {
        key: sizeBudgetKey(3),
        person: "maintainer",
        kind: "finding",
        reason: "PR #999 crossed budget",
        class: SIZE_BUDGET_CLASS,
        round: 3,
        at: "2026-01-02T00:00:00Z",
      },
    ];
    writeState(fx.stateDir, "999", state);
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"]);
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: JSON.stringify(r.json),
        stderr: r.stderr,
      },
      8,
    );
    expect(r.json.state).toBe("HITL_PARKED");
  });
});
