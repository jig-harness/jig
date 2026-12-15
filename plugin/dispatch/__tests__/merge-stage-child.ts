/**
 * One apply tick's delegated merge stage over one converged pull request,
 * run in a child whose home is the test's, so the stage's pause file, merge
 * journal and state stay there. Run as `bun merge-stage-child.ts <scenario>`
 * with a `MergeStageScenario` as JSON; it prints a `MergeStageResult`.
 *
 * Every forge and tracker read the stage makes is answered here, through
 * its seam (`merge-stage-io.ts`), from an eligible pull request the scenario
 * changes in one way; the merge transport and the App check only count their
 * calls.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jigHome } from "../../shared/config-layers.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import { currentMs } from "../../shared/time.ts";
import type { ForgeFacts } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { rowsFor } from "../lib/log.ts";
import {
  armMergeVerification,
  previouslyAttempted,
  recordMergeSuccess,
} from "../lib/merge-journal.ts";
import type { MergeStageIo } from "../lib/merge-stage-io.ts";
import { readSection } from "../lib/section.ts";
import type { TickContext } from "../lib/tick-context.ts";
import { applyDelegatedMerge } from "../lib/tick-merge.ts";
import { tickComments } from "../lib/tick-comments.ts";
import type { RepoObservation } from "../lib/tick-observe.ts";
import { unreadable } from "../lib/merge-transport-app.ts";
import type { SummaryReport } from "../../skills/drive-pr/scripts/summary-findings.ts";
import type { Action, DrivenPr, RecordRead } from "../lib/types.ts";

export interface MergeStageScenario {
  mode: "merge" | "shadow";
  /** Whether the policy names its merge App. */
  identity: boolean;
  /** How the App check answers, where one is named: allows, refuses, or does not read (no answer, or one that does not read). */
  authority?: "allow" | "refuse" | "unreachable" | "unreadable";
  /** PR #6, whose listed head moved since its drive converged, is tried first. */
  earlier?: boolean;
  /** What an earlier real merge of PR #5 left owed: an attempt with no verified answer, or a verified merge with its audit pending. */
  owed?: "verification" | "audit";
  /** The mode the fresh read of the default branch finds, where it differs from the one the tick opened with. */
  freshMode?: "merge" | "shadow";
  /** The one way the pull request differs from an eligible one. */
  change?:
    | "commit-type"
    | "moved-head"
    | "pr-label"
    | "item-label"
    | "refused-path"
    | "hold-label"
    | "host-paused"
    | "summary-throws"
    | "summary-undisposed"
    | "summary-unread";
}

export interface MergeStageResult {
  records: RecordRead[];
  actions: Action[];
  /** Calls to the merge transport. */
  transport: number;
  /** Calls to the App and protection check. */
  authority: number;
  pauseFile: boolean;
  /** Whether the merge journal holds an attempt at the head. */
  journal: boolean;
  /** The journal's events for PR #5, the earlier merge. */
  earlierEvents: string[];
  /** What the stage threw, if it did. */
  threw: string | null;
}

const SLUG = "example/project";
const PR = 7;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const CERTIFIED_AT = "2026-12-05T12:10:00.000Z";
const CHECKED_AT = "2026-12-05T12:00:00.000Z";
const WHERE = ".config/jig.yaml";

function config(scenario: MergeStageScenario): string {
  return [
    "review:",
    "  reviewer_app: example-review",
    "pull_requests:",
    "  merge:",
    `    mode: ${scenario.mode}`,
    ...(scenario.identity
      ? ["    identity: { app_id: 17, installation_id: 42 }"]
      : []),
    "    classes:",
    "      - name: routine",
    "        commits: [fix]",
    "        max_size: small",
    "        max_changed_lines: 200",
    "        refuse_labels: [security]",
    '        refuse_paths: ["infra/**"]',
    "        required_checks: [gates]",
    "        reviewer_check: AI review",
    "",
  ].join("\n");
}

function facts(scenario: MergeStageScenario): ForgeFacts {
  const labels =
    scenario.change === "pr-label"
      ? ["security"]
      : scenario.change === "hold-label"
        ? ["jig:hold"]
        : [];
  return {
    delegated: {
      id: "PR_node",
      branch: "main",
      open: true,
      changedFiles: 1,
      body: "Closes #1",
      headBranch: "fix-report",
      closing: [],
      closingComplete: true,
    },
    number: PR,
    head: scenario.change === "moved-head" ? "c".repeat(40) : HEAD,
    base: "main",
    draft: false,
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    mergeQueue: false,
    reviewDecision: null,
    authorAssociation: "MEMBER",
    author: "maintainer",
    crossRepository: false,
    labels,
    unresolvedThreads: 0,
    checks: [
      {
        name: "gates",
        app: "checks",
        required: true,
        state: "success",
        id: 1,
        startedAt: CHECKED_AT,
        completedAt: CHECKED_AT,
      },
      {
        name: "AI review",
        app: "example-review",
        required: false,
        state: "success",
        id: 2,
        startedAt: CHECKED_AT,
        completedAt: CHECKED_AT,
      },
    ],
    reviews: [],
    requested: [],
    methods: { squash: true, merge: false, rebase: false },
    partial: null,
  };
}

function drive(number = PR): DrivenPr {
  return {
    number,
    url: `https://github.com/${SLUG}/pull/${number}`,
    title: "fix: report a missing session",
    head: HEAD,
    class: "done",
    why: "converged",
    evidence: {
      verifiedSha: HEAD,
      heartbeat: CERTIFIED_AT,
      exit: DRIVE_EXIT.CONVERGED,
      generation: 3,
      round: 2,
    },
  } as DrivenPr;
}

function summary(): SummaryReport {
  return {
    pr: PR,
    stickyCommentId: 100,
    declaredUnanchored: 0,
    total: 0,
    findings: [],
    unaddressed: [],
    ignoredBacklog: [],
    notBlockingBacklog: [],
  };
}

function undisposedSummary(): SummaryReport {
  const finding = {
    fingerprint: "new-finding",
    source: "body" as const,
    path: "merge-journal.ts",
    line: null,
    severity: "medium" as const,
    category: "correctness",
    text: "A summary-only finding with no disposition",
    addressed: false,
  };
  return {
    ...summary(),
    total: 1,
    findings: [finding],
    unaddressed: [finding],
  };
}

function authority(
  answer: MergeStageScenario["authority"],
): Awaited<ReturnType<MergeStageIo["checkMergeAuthority"]>> {
  if (answer === "refuse")
    return {
      ok: false,
      failure: outboundFailure(
        "unauthorized",
        "the configured merge App is not an eligible installation of this repository",
      ),
    };
  if (answer === "unreachable")
    return {
      ok: false,
      failure: outboundFailure("unreachable", "GitHub did not answer in time"),
    };
  if (answer === "unreadable")
    return unreadable("GitHub returned an unreadable merge App answer");
  return ok(undefined);
}

function io(
  scenario: MergeStageScenario,
  calls: { transport: number; authority: number },
): MergeStageIo {
  const text = config({
    ...scenario,
    mode: scenario.freshMode ?? scenario.mode,
  });
  return {
    readMergeFacts: async () =>
      ok({
        pulls: new Map([[PR, facts(scenario)]]),
        cost: 1,
        remaining: null,
        limit: null,
        config: text,
        defaultBranch: { name: "main", head: BASE },
      }),
    mergeComparison: async () => ({
      ok: true,
      value: {
        files: [
          {
            path:
              scenario.change === "refused-path"
                ? "infra/network.tf"
                : "src/report.ts",
            status: "modified",
          },
        ],
        commits: [
          scenario.change === "commit-type"
            ? "docs: describe the report"
            : "fix: report a missing session",
        ],
        changedLines: 40,
      },
    }),
    mergeItemFacts: async () =>
      ok(
        scenario.change === "item-label"
          ? { labels: ["security"], size: "xs", items: {} }
          : null,
      ),
    // The author is no trusted automation, so the stage never asks.
    readAutomationFacts: async () =>
      failed("unreadable", "the author is no trusted automation"),
    summaryReport: async () => {
      if (scenario.change === "summary-throws")
        throw new Error("the summary read broke");
      if (scenario.change === "summary-unread") return null;
      return scenario.change === "summary-undisposed"
        ? undisposedSummary()
        : summary();
    },
    mergeAtCertifiedHead: async () => {
      calls.transport++;
      return {
        ok: false,
        stage: "preflight",
        failure: outboundFailure(
          "invalid",
          "the test's transport sends nothing",
        ),
      };
    },
    checkMergeAuthority: async () => {
      calls.authority++;
      return authority(scenario.authority);
    },
  };
}

function observation(scenario: MergeStageScenario): RepoObservation {
  const read = readSection(config(scenario), WHERE);
  if (!read.ok) throw new Error(read.failure.reason);
  return {
    opened: {
      repo: { slug: SLUG, path: process.cwd(), defaultBranch: "main" },
      values: read.value.values,
      section: read.value.section,
      where: WHERE,
      report: { records: [], actions: [] },
      stages: new Set(["rearm"]),
      listed: true,
      owner: true,
    },
    tracked: {},
    forge: {
      ok: true,
      scoped: false,
      inScope: new Set(),
      disputed: new Set(),
      open: [
        ...(scenario.earlier === true
          ? [{ number: 6, headRefOid: "d".repeat(40) }]
          : []),
        { number: PR, headRefOid: HEAD },
      ],
      login: "maintainer",
    },
    drives: scenario.earlier === true ? [drive(6), drive()] : [drive()],
    held: new Set(),
    serialized: { held: new Set(), unplaced: new Set() },
  } as unknown as RepoObservation;
}

const listedComments = () =>
  tickComments({ list: async () => ({ ok: true, value: [] }) });

async function owe(owed: "verification" | "audit"): Promise<void> {
  const attempt = armMergeVerification(
    SLUG,
    5,
    "example-merger[bot]",
    {
      className: "routine",
      head: HEAD,
      method: "squash",
      checks: ["gates"],
      certificate: { head: HEAD, at: CERTIFIED_AT },
    },
    { name: "main", head: BASE },
    "jig:auto-merged",
  );
  if (attempt === null) throw new Error("the earlier attempt was not recorded");
  if (owed === "verification") return;
  // With no identity the first audit stays pending, due again at once.
  await recordMergeSuccess(
    SLUG,
    attempt,
    {
      comments: listedComments(),
      login: null,
      bound: {
        deadline: currentMs() + 30_000,
        signal: AbortSignal.timeout(30_000),
      },
      unread: () => undefined,
    },
    0,
  );
}

function events(): string[] {
  const rows = rowsFor(SLUG, "PR #5");
  if (!rows.ok) throw new Error(rows.failure.reason);
  return rows.value.flatMap((row) => (row.kind === "event" ? [row.event] : []));
}

async function main(): Promise<void> {
  const scenario = JSON.parse(process.argv[2] ?? "{}") as MergeStageScenario;
  const pause = join(jigHome(), "merge.pause");
  mkdirSync(jigHome(), { recursive: true, mode: 0o700 });
  if (scenario.change === "host-paused")
    writeFileSync(pause, "a person stopped delegated merges on this host\n", {
      mode: 0o600,
    });
  if (scenario.owed !== undefined) await owe(scenario.owed);
  const obs = observation(scenario);
  const calls = { transport: 0, authority: 0 };
  const context = {
    apply: { tick: 0 },
    reads: { comments: listedComments() },
    bound: {
      deadline: currentMs() + 60_000,
      signal: AbortSignal.timeout(60_000),
    },
  } as unknown as TickContext;
  let threw: string | null = null;
  try {
    await applyDelegatedMerge(context, obs, io(scenario, calls));
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }
  const result: MergeStageResult = {
    records: obs.opened.report.records,
    actions: obs.opened.report.actions,
    ...calls,
    pauseFile: existsSync(pause),
    journal: previouslyAttempted(SLUG, PR, HEAD),
    earlierEvents: events(),
    threw,
  };
  process.stdout.write(JSON.stringify(result));
}

await main();
