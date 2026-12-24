/**
 * Finding grounds: the four grounds a blocking finding must show (where,
 * what, when, so what), their reading in the round record, the triage
 * record beside the severity, and the loop-economy share and simulated replay.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  isSevereFindingGrounds,
  lowerSeverity,
  readFindingGrounds,
  unreadableGrounds,
} from "../../../plugin/shared/drive/finding-grounds.ts";
import { emptyReport } from "../../../packages/harness/src/skills/drive-pr/lib/status/status-report.ts";
import { roundObservation } from "../../../packages/harness/src/skills/drive-pr/lib/status/round-observation.ts";
import { roundEvidence } from "../../../packages/harness/src/skills/drive-pr/lib/status/round-evidence.ts";
import {
  observationProblem,
  withRoundRecord,
  type RoundRecord,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/round-records.ts";
import {
  computeLoopMetrics,
  renderLoopMetrics,
} from "../../../packages/harness/src/skills/drive-pr/lib/metrics.ts";
import { isUsableState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { classify } from "../../../packages/harness/src/skills/drive-pr/summary-findings.ts";
import {
  runReport,
  takeGroundsThresholds,
} from "../../../packages/harness/src/skills/drive-pr/loop-metrics.ts";
import type { GroundsThresholds } from "../../../packages/harness/src/skills/drive-pr/lib/grounds-metrics.ts";
import {
  SHA,
  AT,
  ALL_FOUR,
  NONE,
  LOW_HEADER,
  highBody,
  threadSample,
  sample,
  state,
  withStateDir,
} from "./finding-grounds-fixture.ts";

describe("the finding grounds reader", () => {
  it("reads all four labelled grounds as present", () => {
    const read = readFindingGrounds(ALL_FOUR);
    expect(read).toEqual({
      status: "present",
      grounds: {
        where: "present",
        what: "present",
        when: "present",
        soWhat: "present",
      },
    });
  });

  it("reads readable text missing every ground as absent, not unreadable", () => {
    const read = readFindingGrounds(NONE);
    expect(read.status).toBe("absent");
    expect(read.grounds).toEqual({
      where: "absent",
      what: "absent",
      when: "absent",
      soWhat: "absent",
    });
  });

  it("keeps an unreadable text unreadable, never absent or present", () => {
    for (const text of [
      null,
      undefined,
      "",
      "   ",
      "[finding-grounds: unreadable]",
    ])
      expect(readFindingGrounds(text)).toEqual(unreadableGrounds());
  });

  it("keeps an explicitly unreadable field unreadable instead of reading it from prose", () => {
    const text = [
      "**Where:** src/app.ts:42",
      "**What:** `if (token) return;`",
      "**When:** unreadable",
      "**So what:** the operator sees a crash",
    ].join("\n");
    expect(readFindingGrounds(text)).toEqual({
      status: "absent",
      grounds: {
        where: "present",
        what: "present",
        when: "unreadable",
        soWhat: "present",
      },
    });
  });

  it("reads a placeholder field as absent, never present", () => {
    const text = ALL_FOUR.replace(
      "**So what:** the operator sees a crash",
      "**So what:** TBD",
    );
    const reading = readFindingGrounds(text);
    expect(reading.status).toBe("absent");
    expect(reading.grounds.soWhat).toBe("absent");
  });

  it("records a partial reading as absent with each ground beside it", () => {
    const read = readFindingGrounds(
      "Where: src/app.ts:10\nWhat: `return null;`",
    );
    expect(read.status).toBe("absent");
    expect(read.grounds).toEqual({
      where: "present",
      what: "present",
      when: "absent",
      soWhat: "absent",
    });
  });

  it("does not mistake incidental words in a question for four grounds", () => {
    const question = "When can you explain the impact of `app.ts`?";
    expect(readFindingGrounds(question).status).toBe("absent");
  });

  it("reads a field whose value continues on the next line", () => {
    const text = ALL_FOUR.replace("**What:** ", "**What:**\n");
    expect(readFindingGrounds(text).status).toBe("present");
  });

  it("lowers one severity step and keeps the rest", () => {
    expect(lowerSeverity("blocker")).toBe("high");
    expect(lowerSeverity("high")).toBe("medium");
    expect(lowerSeverity("medium")).toBe("medium");
  });
});

describe("the round record holds the grounds reading", () => {
  const thread = (
    comments: Array<{ body?: string; author: string }>,
    extra: Record<string, unknown> = {},
  ) => ({ threadId: "T1", path: "src/app.ts", comments, ...extra });

  it("records every severe finding: all four, none and an unreadable text", () => {
    const evidence = roundEvidence(
      [
        thread([{ body: highBody, author: "coderabbitai" }], {
          threadId: "T1",
        }),
        thread([{ body: LOW_HEADER, author: "coderabbitai" }], {
          threadId: "T2",
        }),
      ],
      [
        { path: "src/b.ts", severity: "blocker", text: NONE },
        { path: "src/c.ts", severity: "high", text: "" },
      ],
    );
    expect(evidence.grounds).toHaveLength(3);
    expect(evidence.grounds.map((g) => g.status)).toEqual([
      "present",
      "absent",
      "unreadable",
    ]);
    expect(evidence.grounds.map((g) => g.severity)).toEqual([
      "high",
      "blocker",
      "high",
    ]);
    const report = {
      ...emptyReport(),
      apiHead: SHA,
      roundGrounds: evidence.grounds,
    };
    const observed = roundObservation(report);
    expect(observed.grounds).toEqual(evidence.grounds);
    const records = withRoundRecord([], 1, observed, AT);
    expect(records[0]?.grounds).toEqual(evidence.grounds);
    // A round without a recorded grounds field still validates.
    expect(observationProblem(observed)).toBeNull();
  });

  it("keeps a measured round with no severe findings apart from an unmeasured one", () => {
    const measured = roundObservation({
      ...emptyReport(),
      apiHead: SHA,
      roundGrounds: [],
    });
    expect(measured.grounds).toEqual([]);
    expect(withRoundRecord([], 1, measured, AT)[0]?.grounds).toEqual([]);
    const unmeasured = roundObservation({
      ...emptyReport(),
      apiHead: SHA,
      roundGrounds: null,
    });
    expect("grounds" in unmeasured).toBe(false);
  });

  it("stores the reading in the drive state through record-paths", async () => {
    await withStateDir(async (dir) => {
      const evidence = roundEvidence(
        [thread([{ body: highBody, author: "coderabbitai" }])],
        [
          { path: "src/b.ts", severity: "blocker", text: NONE },
          { path: "src/c.ts", severity: "high", text: "" },
        ],
      );
      expect(
        (await state(dir, ["bump-round", "999", "--head", SHA])).stdout,
      ).toBe("1");
      const observed = roundObservation({
        ...emptyReport(),
        apiHead: SHA,
        roundGrounds: evidence.grounds,
      });
      const r = await state(
        dir,
        ["record-paths", "999", "--stdin-json"],
        JSON.stringify({ paths: ["src/app.ts"], evidence: observed }),
      );
      expectSpawnExit(r, 0);
      const stored = JSON.parse((await state(dir, ["get", "999"])).stdout) as {
        roundRecords?: RoundRecord[];
      };
      expect(stored.roundRecords?.[0]?.grounds).toEqual(evidence.grounds);
      expect(isUsableState(stored, 999)).toBe(true);
    });
  });

  it("refuses a malformed grounds reading rather than storing a guess", () => {
    expect(
      observationProblem({
        head: SHA,
        comments: [],
        replies: [],
        unresolved: 0,
        buildFailed: false,
        conflict: false,
        gaps: {},
        grounds: [{ severity: "high", status: "maybe" }],
      }),
    ).not.toBeNull();
    expect(
      isSevereFindingGrounds({
        severity: "medium",
        status: "present",
        grounds: {
          where: "present",
          what: "present",
          when: "present",
          soWhat: "present",
        },
      }),
    ).toBe(false);
  });
});

describe("the loop-economy grounds report", () => {
  const thread = threadSample;

  it("prints the grounded share per reviewer with denominators and the replay as a simulation", () => {
    const m = computeLoopMetrics(
      sample({
        threads: [
          thread({
            startedBy: "bot-app",
            severity: "high",
            body: ALL_FOUR,
            reviewedHeadOid: "head-5",
          }),
          thread({
            startedBy: "bot-app",
            threadId: "blocker",
            severity: "blocker",
            body: NONE,
            reviewedHeadOid: "head-5",
          }),
          thread({
            startedBy: "bot-app",
            severity: "high",
            body: null,
            reviewedHeadOid: "head-5",
          }),
          thread({
            startedBy: "bot-app",
            severity: "medium",
            body: ALL_FOUR,
            reviewedHeadOid: "head-5",
          }),
          thread({
            threadId: "other",
            startedBy: "other-bot",
            severity: "high",
            body: NONE,
            reviewedHeadOid: "head-5",
          }),
        ],
      }),
      null,
      new Set(),
      null,
      {
        ladderVerdicts: [
          {
            key: "blocker",
            severity: "blocker",
            round: 5,
            stance: "accepted",
            passGrounds: "absent",
            loweredStance: "accepted",
          },
          {
            key: "other",
            severity: "high",
            round: 5,
            stance: "accepted",
            passGrounds: "absent",
            loweredStance: "declined",
          },
        ],
      },
    );
    expect(m.grounds.severe).toBe(4);
    expect(m.grounds.grounded).toBe(1);
    expect(m.grounds.absent).toBe(2);
    expect(m.grounds.unreadable).toBe(1);
    expect(m.grounds.byAuthor["bot-app"]).toEqual({
      severe: 3,
      grounded: 1,
      absent: 1,
      unreadable: 1,
      groundedShare: 1 / 3,
      passJudged: 1,
    });
    expect(m.grounds.byAuthor["other-bot"]).toEqual({
      severe: 1,
      grounded: 0,
      absent: 1,
      unreadable: 0,
      groundedShare: 0,
      passJudged: 1,
    });
    expect(m.grounds.replay.ladder).toMatchObject({
      available: true,
      ungrounded: 3,
      wouldDecline: 1,
      changed: true,
    });
    const out = renderLoopMetrics(m);
    expect(out).toContain(
      "bot-app — 1/3 severe claims grounded (33.3%) · 1 unreadable · 1 absent",
    );
    expect(out).toContain(
      "other-bot — 0/1 severe claims grounded (0.0%) · 0 unreadable · 1 absent",
    );
    expect(out).toContain("thresholds none declared");
    expect(out).toContain("simulation (NOT applied");
    expect(out).toContain(
      "1/2 compared ungrounded severe claim(s) would switch from accepted to declined; 1 without a recorded comparison (simulated)",
    );
    expect(m.grounds.scope).toBe("inline-threads");
    expect(out).toContain("inline threads only: summary findings not read");
    // The round evidence holds no judgment per finding, so nothing about the
    // churn brake is claimed.
    expect(m.grounds.replay).toEqual({ ladder: m.grounds.replay.ladder });
    expect(out).not.toContain("churn predicate");
  });

  it("prints only the action thresholds its caller declared, before the replay", async () => {
    const report = async (thresholds?: GroundsThresholds) => {
      let out = "";
      await runReport(
        "1",
        false,
        {
          resolveRepo: async () => ({ owner: "o", name: "r" }),
          samplePr: async () => sample(),
          durableRounds: async () => null,
          resolveSiblingCommitOids: async () => new Set<string>(),
          resolveEscapeBaseline: async () => null,
          write: (text) => {
            out += text;
          },
        },
        thresholds,
      );
      return out;
    };
    const none = await report();
    expect(none).toContain("thresholds none declared");
    expect(none).not.toContain("act on");
    const declared = await report({ belowPercent: 40, minClaims: 5 });
    expect(declared).toContain(
      "thresholds declared before the replay is read: act on a reviewer with 5+ severe claim(s) whose grounded share is below 40%",
    );
    expect(declared.indexOf("thresholds declared")).toBeLessThan(
      declared.indexOf("simulation (NOT applied"),
    );
  });

  it("takes both thresholds or neither, and only whole numbers in range", () => {
    const [below, claims] = ["--grounds-act-below", "--grounds-min-claims"];
    expect(takeGroundsThresholds(["7", "--json"])).toEqual({
      rest: ["7", "--json"],
    });
    expect(
      takeGroundsThresholds(["7", below, "40", "--json", claims, "5"]),
    ).toEqual({
      rest: ["7", "--json"],
      thresholds: { belowPercent: 40, minClaims: 5 },
    });
    for (const bad of [
      [below, "40"],
      [claims, "5"],
      [below, "101", claims, "5"],
      [below, "40", claims, "0"],
      [below, claims, "5"],
    ])
      expect(() => takeGroundsThresholds(bad)).toThrow();
  });

  it("withholds the ladder comparison for claims without recorded verdicts", () => {
    const m = computeLoopMetrics(
      sample({
        threads: [
          thread({ severity: "high", body: NONE, reviewedHeadOid: null }),
          thread({ severity: "high", body: NONE, reviewedHeadOid: "gone" }),
        ],
      }),
      null,
      new Set(),
      null,
    );
    expect(m.grounds.replay.ladder).toMatchObject({
      ungrounded: 2,
      unattributed: 2,
      wouldDecline: 0,
    });
    expect(renderLoopMetrics(m)).toContain(
      "no comparisons were recorded with these findings' ladder verdicts; 2 without a recorded comparison",
    );
  });

  it("reports the recorded pass judgment and actual-round ladder comparison", () => {
    const m = computeLoopMetrics(
      sample({
        threads: [
          thread({ threadId: "judged", severity: "high", body: NONE }),
          thread({
            threadId: "lowered",
            severity: "high",
            body: ALL_FOUR,
            reviewedHeadOid: "head-1",
          }),
          thread({ threadId: "older", severity: "high", body: NONE }),
        ],
      }),
      null,
      new Set(),
      null,
      {
        ladderVerdicts: [
          {
            key: "judged",
            severity: "high",
            round: 7,
            stance: "accepted",
            passGrounds: "present",
          },
          {
            key: "lowered",
            severity: "high",
            round: 7,
            stance: "accepted",
            passGrounds: "absent",
            loweredStance: "declined",
          },
          {
            key: "older",
            severity: "blocker",
            round: 6,
            stance: "accepted",
            passGrounds: "present",
          },
        ],
      },
    );
    expect(m.grounds.byAuthor["bot-app"]).toMatchObject({
      severe: 3,
      grounded: 1,
      passJudged: 2,
    });
    expect(m.grounds.replay.ladder).toMatchObject({
      available: true,
      ungrounded: 2,
      unattributed: 1,
      wouldDecline: 1,
    });
  });

  it("counts severe summary-only findings per reviewer and in the ladder replay", () => {
    const m = computeLoopMetrics(
      sample({
        threads: [
          thread({
            threadId: "inline",
            startedBy: "bot-app",
            severity: "high",
            body: ALL_FOUR,
            path: "a.ts",
            line: null,
            originalLine: 10,
          }),
        ],
      }),
      null,
      new Set(),
      null,
      {
        summaryFindings: [
          {
            fingerprint: "only-in-summary",
            source: "body",
            reviewer: "summary-bot[bot]",
            path: "b.ts",
            line: 3,
            severity: "high",
            text: NONE,
          },
          {
            fingerprint: "carried-inline",
            source: "backlog",
            reviewer: "bot-app[bot]",
            path: "a.ts",
            line: 10,
            severity: "high",
            text: NONE,
          },
          {
            fingerprint: "carried-alone",
            source: "backlog",
            reviewer: "bot-app[bot]",
            path: "a.ts",
            line: 10,
            severity: "high",
            text: ALL_FOUR,
          },
          {
            fingerprint: "minor",
            source: "body",
            reviewer: "summary-bot[bot]",
            path: "b.ts",
            line: 4,
            severity: "medium",
            text: NONE,
          },
        ],
        ladderVerdicts: [
          {
            key: "only-in-summary",
            severity: "high",
            round: 5,
            stance: "accepted",
            passGrounds: "absent",
            loweredStance: "declined",
          },
        ],
      },
    );
    expect(m.grounds.byAuthor["summary-bot"]).toMatchObject({
      severe: 1,
      grounded: 0,
      absent: 1,
      passJudged: 1,
    });
    // One backlog entry is the inline thread's own finding; the second at the
    // same line has no thread left to be, so it still counts.
    expect(m.grounds.byAuthor["bot-app"]).toMatchObject({
      severe: 2,
      grounded: 2,
    });
    expect(m.grounds.scope).toBe("inline-threads-and-summary");
    const out = renderLoopMetrics(m);
    expect(out).toContain("summary-bot — 0/1 severe claims grounded (0.0%)");
    expect(out).toContain(
      "1/1 compared ungrounded severe claim(s) would switch from accepted to declined (simulated)",
    );
  });

  it("names the reviewer on each summary finding it classifies", () => {
    const report = classify({
      pr: 1,
      stickyCommentId: 1,
      stickyBody: "- `src/b.ts:3` — **high** — broken",
      stickyAuthor: "summary-bot[bot]",
      anchoredKeys: [],
      addressedFingerprints: new Set(),
    });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.reviewer).toBe("summary-bot[bot]");
  });

  it("reads the summary findings of the sampled pull request into the printed report", async () => {
    let out = "";
    const asked: unknown[] = [];
    await runReport("1", false, {
      resolveRepo: async () => ({ owner: "o", name: "r" }),
      samplePr: async () => sample(),
      durableRounds: async () => null,
      resolveSiblingCommitOids: async () => new Set<string>(),
      resolveEscapeBaseline: async () => null,
      resolveGroundsReplay: (pr, repo, head) => {
        asked.push(pr, repo, head);
        return Promise.resolve({
          summaryProblem: "cannot read the summary-only findings of #1",
        });
      },
      write: (text) => {
        out += text;
      },
    });
    expect(asked).toEqual(["1", { owner: "o", name: "r" }, "head-5"]);
    expect(out).toContain(
      "inline threads only: cannot read the summary-only findings of #1",
    );
  });

  it("counts an unreadable text apart from absent and keeps it ungrounded", () => {
    const m = computeLoopMetrics(
      sample({
        threads: [
          thread({ startedBy: "bot-app", severity: "high", body: null }),
        ],
      }),
      null,
      new Set(),
      null,
    );
    expect(m.grounds.unreadable).toBe(1);
    expect(m.grounds.absent).toBe(0);
    expect(m.grounds.byAuthor["bot-app"]?.groundedShare).toBe(0);
    expect(renderLoopMetrics(m)).toContain("1 unreadable · 0 absent");
  });
});
