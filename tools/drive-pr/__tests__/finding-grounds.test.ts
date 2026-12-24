/**
 * Finding grounds: the four grounds a blocking finding must show (where,
 * what, when, so what), their reading in the round record, the triage
 * record beside the severity, the loop-economy share and simulated replay,
 * and that recording them changes no outcome, ladder verdict, park or exit.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import {
  type DriveState,
  freshState,
  isUsableState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { structuralChurn } from "../../../packages/harness/src/skills/drive-pr/lib/state/churn.ts";
import {
  ledgerFromState,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { classify } from "../../../packages/harness/src/skills/drive-pr/summary-findings.ts";
import { runReport } from "../../../packages/harness/src/skills/drive-pr/loop-metrics.ts";
import type {
  LadderConfig,
  LoadResult,
} from "../../../packages/harness/src/shared/review-threads/ladder.ts";
import { ladderGrounds } from "../../../packages/harness/src/skills/resolve-review-comments/triage-ladder.ts";
import type {
  PrSample,
  ReviewSample,
  ThreadSample,
} from "../../../packages/harness/src/skills/drive-pr/lib/sample.ts";

const SCRIPTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/harness/src/skills/drive-pr",
);
const REVIEW_SCRIPTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/harness/src/skills/resolve-review-comments",
);
const SHA = "a".repeat(40);
const AT = "2026-10-01T11:00:00.000Z";

const ALL_FOUR = [
  "**high**",
  "",
  "**Where:** src/app.ts:42",
  "**What:** `if (token) return;`",
  "**When:** when the token is empty",
  "**So what:** the operator sees a crash",
].join("\n");
const NONE = "This feels messy; please clean it up.";
const HIGH_HEADER = "**Correctness** | **🟠 Major** | **⚡ Quick win**";
const LOW_HEADER = "**Style** | **🟡 Minor** | **⚡ Quick win**";
const highBody = `${HIGH_HEADER}\n\n**Where:** src/app.ts:42\n**What:** \`if (token) return;\`\n**When:** when the token is empty\n**So what:** the operator sees a crash`;

const threadSample = (over: Partial<ThreadSample> = {}): ThreadSample => ({
  threadId: "t",
  path: "a.ts",
  line: 10,
  isResolved: true,
  startedBy: "bot-app",
  startedByBot: true,
  url: "https://example.invalid/1",
  outcome: "accepted",
  reason: "fixed it",
  settledBody: "fixed it",
  originalLine: null,
  diffSide: "RIGHT",
  isOutdated: false,
  createdAt: "2026-08-01T00:00:00Z",
  settledAt: "2026-08-01T01:00:00Z",
  commentsTruncated: false,
  category: "correctness",
  severity: "medium",
  reviewedHeadOid: null,
  body: null,
  ...over,
});
const review = (oid: string): ReviewSample => ({
  oid,
  submittedAt: `2026-08-0${oid.slice(-1)}T00:00:00Z`,
  author: "bot-app",
  isBot: true,
  initiating: true,
});
const sample = (over: Partial<PrSample> = {}): PrSample => ({
  pr: 1,
  title: "a pr",
  state: "OPEN",
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  baseRefName: "main",
  headRefOid: "head-5",
  createdAt: "2026-08-01T00:00:00Z",
  mergedAt: null,
  mergeCommitOid: "",
  commits: [],
  reviews: [
    review("head-1"),
    review("head-2"),
    review("head-3"),
    review("head-4"),
    review("head-5"),
  ],
  threads: [],
  ...over,
});
const REJECTED_SAMPLE = sample({
  threads: [threadSample({ severity: "high", body: NONE })],
});
/** Path padding that puts the ledger of the cut-boundary fixture just under the limit. */
const PATH_PAD = 167;

async function state(
  stateDir: string,
  args: string[],
  stdin?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(
    [process.execPath, join(SCRIPTS, "drive-state.ts"), ...args],
    {
      env: { ...process.env, DRIVE_PR_STATE_DIR: stateDir },
      stdin: stdin === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (stdin !== undefined) {
    const writer = proc.stdin as unknown as {
      write: (s: string) => void;
    };
    writer.write(stdin);
    proc.stdin?.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout: stdout.trim(), stderr, exitCode };
}

function withStateDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "finding-grounds-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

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
    expect(out).toContain("thresholds declared before the replay is read");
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
    expect(out.indexOf("thresholds declared")).toBeLessThan(
      out.indexOf("simulation (NOT applied"),
    );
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

describe("recording grounds changes no outcome, ladder verdict, park or exit code", () => {
  it("records the pass's judgment of a finding it did not accept", async () => {
    await withStateDir(async (dir) => {
      expectSpawnExit(
        await state(dir, ["bump-round", "999", "--head", SHA]),
        0,
      );
      const record = (value: unknown) =>
        state(dir, ["record-grounds", "999"], JSON.stringify(value));
      const verdicts = async () =>
        JSON.parse((await state(dir, ["get", "999"])).stdout).ladderVerdicts;
      const rejected = { key: "rejected", severity: "high", grounds: "absent" };
      expectSpawnExit(await record(rejected), 0);
      const observed = {
        key: "rejected",
        stance: "declined",
        observed: true,
        round: 1,
        severity: "high",
        passGrounds: "absent",
      };
      expect(await verdicts()).toEqual([observed]);
      // An observation never admits an accepted hold.
      const hold = await state(dir, [
        "hold",
        "999",
        "--key",
        "rejected",
        "--kind",
        "thread",
        "--outcome",
        "accepted",
        "--comment-url",
        "https://github.com/o/r/pull/999#discussion_r1",
      ]);
      expect(hold.exitCode).toBe(2);
      expect(hold.stderr).toContain("no accepted decline-ladder verdict");

      // A verdict the ladder gave keeps its stance and round.
      const accepted = { key: "accepted", stance: "accepted", round: 1 };
      expectSpawnExit(
        await state(dir, ["record-ladder", "999"], JSON.stringify(accepted)),
        0,
      );
      expectSpawnExit(
        await record({ key: "accepted", severity: "high", grounds: "present" }),
        0,
      );
      expect(await verdicts()).toEqual([
        observed,
        { ...accepted, severity: "high", passGrounds: "present" },
      ]);

      for (const bad of [
        { ...rejected, severity: "medium" },
        { ...rejected, grounds: "maybe" },
        { ...rejected, key: "" },
        { ...rejected, stance: "accepted" },
      ])
        expect((await record(bad)).exitCode).toBe(2);

      const m = computeLoopMetrics(
        {
          ...REJECTED_SAMPLE,
          threads: REJECTED_SAMPLE.threads.map((t) => ({
            ...t,
            threadId: "rejected",
          })),
        },
        null,
        new Set(),
        null,
        { ladderVerdicts: await verdicts() },
      );
      expect(m.grounds.byAuthor["bot-app"]).toMatchObject({
        severe: 1,
        absent: 1,
        passJudged: 1,
      });
      expect(m.grounds.replay.ladder).toMatchObject({
        unattributed: 1,
        wouldDecline: 0,
      });
    });
  });

  it("leaves the churn brake's evidence and the ledger's cut as they are without it", async () => {
    // Four rounds of 40 paths, sized so that a few bytes more per round push
    // the ledger over the forge's 65,536-byte limit.
    const capture = (withGrounds: boolean) =>
      withStateDir(async (dir) => {
        for (const round of [1, 2, 3, 4]) {
          const head = String(round).repeat(40);
          expectSpawnExit(
            await state(dir, ["bump-round", "999", "--head", head]),
            0,
          );
          const paths = Array.from(
            { length: 40 },
            (_, i) =>
              `src/${"p".repeat(PATH_PAD + (i === 0 ? 9 : 0))}${String(i).padStart(2, "0")}.ts`,
          );
          const evidence = roundEvidence(
            [],
            [{ path: "src/a.ts", severity: "high", text: NONE }],
          );
          expectSpawnExit(
            await state(
              dir,
              ["record-paths", "999", "--stdin-json"],
              JSON.stringify({
                paths,
                severe: evidence.severe,
                blobs: Object.fromEntries(paths.map((p) => [p, head])),
                evidence: roundObservation({
                  ...emptyReport(),
                  apiHead: head,
                  roundGrounds: withGrounds ? evidence.grounds : null,
                }),
              }),
            ),
            0,
          );
        }
        const stored = JSON.parse(
          (await state(dir, ["get", "999"])).stdout,
        ) as DriveState;
        const built = ledgerFromState(stored, {
          generation: 1,
          driver: {
            actor: "wt-aaaaaaaaaaaaaaaa",
            clone: "clone-a",
            heartbeat: AT,
            state: "running",
          },
          narrative: [],
          claims: [],
        });
        const plain = { ...built };
        delete plain.roundRecords;
        const rendered = renderLedger(plain);
        if ("error" in rendered) throw new Error(rendered.error);
        const whole = renderLedger(built);
        if ("error" in whole) throw new Error(whole.error);
        const seeded = seedFromLedger(freshState(999), whole.ledger);
        if ("error" in seeded) throw new Error(seeded.error);
        return {
          bytes: Buffer.byteLength(rendered.body, "utf8"),
          roundPaths: whole.ledger.roundPaths,
          lost: seeded.state.churnEvidenceLost,
          brake: structuralChurn(stored, { rounds: 4 }),
        };
      });
    const [off, on] = await Promise.all([capture(false), capture(true)]);
    // The fixture sits right under the limit, so any added byte is seen.
    expect(off.bytes).toBeGreaterThan(65_536 - 84);
    expect(off.bytes).toBeLessThanOrEqual(65_536);
    expect(off.roundPaths).toHaveLength(4);
    expect(on).toEqual(off);
    expect(on.lost).not.toBe(true);
  }, 30_000);

  it("parks a same-file streak at the same round with the recording on", async () => {
    const parkedAt = (severity: string, withGrounds: boolean) =>
      withStateDir(async (dir) => {
        const evidence = roundEvidence(
          [],
          [{ path: "a.ts", severity, text: NONE }],
        );
        const trips: unknown[] = [];
        for (const round of [1, 2, 3, 4]) {
          const head = String(round).repeat(40);
          await state(dir, ["bump-round", "999", "--head", head]);
          expectSpawnExit(
            await state(
              dir,
              ["record-paths", "999", "--stdin-json"],
              JSON.stringify({
                paths: evidence.paths,
                severe: evidence.severe,
                blobs: { "a.ts": head },
                evidence: roundObservation({
                  ...emptyReport(),
                  apiHead: head,
                  roundGrounds: withGrounds ? evidence.grounds : null,
                }),
              }),
            ),
            0,
          );
          trips.push(
            structuralChurn(
              JSON.parse((await state(dir, ["get", "999"])).stdout),
              { rounds: 4 },
            ),
          );
        }
        return trips;
      });
    for (const severity of ["medium", "high"]) {
      const [off, on] = await Promise.all([
        parkedAt(severity, false),
        parkedAt(severity, true),
      ]);
      expect(on).toEqual(off);
      expect(off.slice(0, 3)).toEqual([null, null, null]);
      expect(off[3] === null).toBe(severity === "high");
    }
  }, 30_000);

  it("records the comparison without changing the keyed ladder verdict or exit", async () => {
    await withStateDir(async (dir) => {
      for (const head of ["a", "b", "c", "d"])
        expectSpawnExit(
          await state(dir, ["bump-round", "999", "--head", head.repeat(40)]),
          0,
        );
      const configPath = join(dir, "review-triage.yaml");
      writeFileSync(
        configPath,
        `version: 1
severity_order: [low, medium, high, blocker]
categories: [correctness, style]
fail_open:
  inert_when_unknown: [severity]
bands:
  - id: base
    from_round: 1
    through_round: 3
    minimal_diff: false
    accept_if:
      unconditional: true
  - id: strict
    from_round: 4
    through_round: null
    minimal_diff: true
    accept_if:
      min_severity: high
reply:
  marker: "test ladder"
  wont_fix: >-
    **wont-fix** — {marker} band {band} round {round} sev {severity} cat
    {category} tier {tier} clauses {clauses}

    <!-- {marker} -->
  deferred: >-
    **deferred** — {marker} band {band} round {round}

    <!-- {marker} -->
`,
      );
      const textPath = join(dir, "finding.txt");
      writeFileSync(textPath, ALL_FOUR);
      const base = [
        "--pr",
        "999",
        "--key",
        "thread-1",
        "--severity",
        "high",
        "--tier",
        "2",
        "--category",
        "correctness",
        "--self-inflicted",
        "false",
        "--config",
        configPath,
      ];
      const run = (extra: string[]) => {
        const r = spawnSync(
          process.execPath,
          [join(REVIEW_SCRIPTS, "triage-ladder.ts"), ...base, ...extra],
          {
            encoding: "utf8",
            env: { ...process.env, DRIVE_PR_STATE_DIR: dir },
          },
        );
        return { code: r.status, stdout: r.stdout, stderr: r.stderr };
      };
      const off = run([]);
      const present = run(["--grounds", "present"]);
      const text = run(["--finding-text", textPath]);
      expect(
        JSON.parse((await state(dir, ["get", "999"])).stdout).ladderVerdicts[0]
          .grounds,
      ).toEqual(readFindingGrounds(ALL_FOUR));
      const absent = run(["--grounds", "absent"]);
      expect(off.code).toBe(0);
      expect(present).toEqual({ ...off, stderr: present.stderr });
      expect(absent).toEqual({ ...off, stderr: absent.stderr });
      expect(text).toEqual({ ...off, stderr: text.stderr });
      expect(JSON.parse(off.stdout).stance).toBe("accepted");
      const stored = JSON.parse((await state(dir, ["get", "999"])).stdout);
      expect(stored.ladderVerdicts).toEqual([
        {
          key: "thread-1",
          severity: "high",
          round: 4,
          stance: "accepted",
          passGrounds: "absent",
          loweredStance: "declined",
        },
      ]);
    });
  });

  it("keeps record-paths's exit code and every other stored field identical", async () => {
    const capture = (withGrounds: boolean) =>
      withStateDir(async (dir) => {
        expect(
          (await state(dir, ["bump-round", "999", "--head", SHA])).stdout,
        ).toBe("1");
        const observed = roundObservation({
          ...emptyReport(),
          apiHead: SHA,
          ...(withGrounds
            ? {
                roundGrounds: [
                  {
                    severity: "high" as const,
                    ...readFindingGrounds(ALL_FOUR),
                  },
                ],
              }
            : {}),
        });
        const r = await state(
          dir,
          ["record-paths", "999", "--stdin-json"],
          JSON.stringify({
            paths: ["src/app.ts"],
            severe: true,
            evidence: observed,
          }),
        );
        const stored = JSON.parse(
          (await state(dir, ["get", "999"])).stdout,
        ) as {
          roundRecords?: RoundRecord[];
        };
        const escalation = await state(dir, ["escalation-due", "999"]);
        const entry = stored.roundRecords?.[0];
        if (entry === undefined) throw new Error("no round record");
        const { grounds: _g, at: _at, ...withoutGrounds } = entry;
        return {
          exit: r.exitCode,
          escalation: escalation.stdout,
          escalationExit: escalation.exitCode,
          record: withoutGrounds,
          hasGrounds: entry.grounds !== undefined,
        };
      });
    const off = await capture(false);
    const on = await capture(true);
    expect(on.exit).toBe(0);
    expect(off.exit).toBe(on.exit);
    expect(on.escalation).toBe(off.escalation);
    expect(on.escalationExit).toBe(off.escalationExit);
    expect(on.record).toEqual(off.record);
    expect(off.hasGrounds).toBe(false);
    expect(on.hasGrounds).toBe(true);
  });

  const input = {
    round: 7,
    severity: "high",
    category: "correctness",
    tier: 3,
    selfInflicted: false,
  };
  const withoutPolicy: LoadResult = {
    config: null,
    anomaly: "unreadable",
    configLabel: "test",
  };

  it("reads a finding-text file only when it is a bounded regular file", () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-text-"));
    try {
      const small = join(dir, "small.md");
      writeFileSync(small, ALL_FOUR);
      expect(
        ladderGrounds(input, withoutPolicy, false, small, "").grounds,
      ).toEqual(readFindingGrounds(ALL_FOUR));
      const large = join(dir, "large.md");
      writeFileSync(large, `${ALL_FOUR}\n${"x".repeat(300 * 1024)}`);
      expect(
        ladderGrounds(input, withoutPolicy, false, large, "").grounds,
      ).toEqual(unreadableGrounds());
      expect(
        ladderGrounds(input, withoutPolicy, false, dir, "").grounds,
      ).toEqual(unreadableGrounds());
      const fifo = join(dir, "pipe");
      const made = spawnSync("mkfifo", [fifo]);
      if (made.status === 0)
        expect(
          ladderGrounds(input, withoutPolicy, false, fifo, "").grounds,
        ).toEqual(unreadableGrounds());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records the pass's aggregate judgment without inventing four absent grounds", () => {
    expect(ladderGrounds(input, withoutPolicy, false, "", "absent")).toEqual({
      passGrounds: "absent",
    });
    expect(ladderGrounds(input, withoutPolicy, false, "", "")).toEqual({
      grounds: unreadableGrounds(),
    });
    expect(
      ladderGrounds(
        { ...input, severity: "medium" },
        withoutPolicy,
        false,
        "",
        "present",
      ),
    ).toEqual({});
  });

  it("compares the real stance including the self-inflicted clause", () => {
    const config: LadderConfig = {
      severityOrder: ["low", "medium", "high", "blocker"],
      severityMapping: null,
      categories: ["correctness"],
      inertWhenUnknown: ["severity"],
      bands: [
        {
          id: "strict",
          fromRound: 7,
          throughRound: null,
          minimalDiff: true,
          accept: { minSeverity: "high", selfInflicted: true },
        },
      ],
      marker: "test ladder",
      wontFixTemplate: "**wont-fix** {marker} {band} {round}",
      deferredTemplate: "**deferred** {marker} {band} {round}",
    };
    const loaded: LoadResult = {
      config,
      anomaly: "",
      configLabel: "bound policy",
    };
    expect(
      ladderGrounds(input, loaded, false, "", "absent").loweredStance,
    ).toBe("declined");
    expect(
      ladderGrounds(
        { ...input, selfInflicted: true },
        loaded,
        false,
        "",
        "absent",
      ).loweredStance,
    ).toBe("accepted");
  });
});
