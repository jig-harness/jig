import { fixture } from "./fixtures.ts";
import { prUrl } from "./fixture-rows.ts";
import type {
  LineReady,
  LineSnapshot,
  MergeRankingEvidence,
  WorkEvidence,
} from "../plugin/dispatch/lib/dashboard-contract.ts";
import { Defect } from "../plugin/shared/errors.ts";

const AT = "2026-11-03T16:45:00.000Z";
export const RELAY_BASE = "a".repeat(40);
export const RELAY_NEXT_BASE = "b".repeat(40);

function ranking(head: string): MergeRankingEvidence {
  return {
    issuePriority: "high",
    dependencyHoldsReleased: [],
    highRiskChangedLines: 60,
    totalChangedLines: 230,
    baseBranch: "main",
    baseHead: RELAY_BASE,
    head,
    readySince: "2026-11-03T16:40:00.000Z",
    observedAt: AT,
    recheckHints: [],
  };
}

function work(head: string): WorkEvidence {
  return {
    head,
    observedAt: AT,
    rounds: [
      {
        round: 1,
        head: "c".repeat(40),
        newComments: 6,
        unresolvedThreads: 4,
        observedAt: AT,
        buildFailed: true,
        hasConflict: true,
      },
      {
        round: 3,
        head,
        newComments: 0,
        unresolvedThreads: 0,
        observedAt: AT,
        buildFailed: false,
        hasConflict: false,
      },
    ],
    gaps: [
      { kind: "round-missing", round: 2, reason: "Round 2 was not recorded." },
    ],
    changeAreas: [
      { area: "Authorization", highRisk: true, flags: ["security"] },
      { area: "Cache", highRisk: false },
    ],
    additions: 180,
    deletions: 50,
    intervals: [
      {
        kind: "active",
        from: "2026-11-03T16:00:00.000Z",
        to: "2026-11-03T16:30:00.000Z",
        durationMs: 1_800_000,
      },
      {
        kind: "stalled",
        from: "2026-11-03T16:30:00.000Z",
        to: "2026-11-03T16:33:00.000Z",
        durationMs: 180_000,
        detail: "Recorded hold",
      },
    ],
  };
}

export function relayReady(): [LineReady, LineReady, LineReady, LineReady] {
  const [lead, second, approval, update] = fixture("merge").line?.ready ?? [];
  if (!lead || !second || !approval || !update)
    throw new Defect("Missing ready fixtures");
  return [
    {
      ...lead,
      host: "cedar",
      hostName: "Cedar",
      links: {
        items: [
          { key: "#9", url: "https://forge.example/example-org/web/issues/9" },
        ],
        prs: [],
      },
      workEvidence: work(lead.head),
      mergeEvidence: {
        ...ranking(lead.head),
        dependencyHoldsReleased: [
          {
            repo: lead.repo,
            item: "#80",
            title: "Refresh the cache documentation",
            url: null,
            source: "tracker-blocks",
          },
        ],
        recheckHints: [
          {
            pr: second.pr,
            head: second.head,
            sharedFiles: ["src/cache.ts"],
            conflictConfirmed: true,
          },
        ],
      },
    },
    {
      ...second,
      repo: lead.repo,
      url: prUrl(lead.repo, second.pr),
      command: `gh pr merge ${second.pr} --repo ${lead.repo} --match-head-commit ${second.head} --squash`,
      host: "pine",
      hostName: "Pine",
      links: { items: [{ key: "#10", url: null }], prs: [] },
      mergeEvidence: ranking(second.head),
    },
    {
      ...approval,
      repo: lead.repo,
      host: "cedar",
      hostName: "Cedar",
      mergeEvidence: ranking(approval.head),
    },
    {
      ...update,
      host: "pine",
      hostName: "Pine",
      mergeEvidence: { ...ranking(update.head), baseBranch: "release" },
    },
  ];
}

export function relayWorkLine(): LineSnapshot {
  const { line } = fixture("merge");
  if (!line) throw new Defect("Missing line fixture");
  const [queued] = line.queue;
  if (!queued) throw new Defect("Missing queue fixture");
  const ready = relayReady();
  return {
    ...line,
    queue: [
      ...line.queue,
      {
        ...queued,
        repo: "example-org/tools",
        target: "TOOL-16",
        item: "TOOL-16",
        pr: null,
        title: "Check the build output",
        url: null,
        links: { prs: [], items: [] },
        host: "cedar",
        hostName: "Cedar",
      },
    ],
    ready,
    hosts: [
      {
        host: "cedar",
        name: "Cedar",
        incarnation: null,
        version: null,
        repositories: [ready[0].repo],
        lastReportAt: AT,
        health: "green",
      },
      {
        host: "pine",
        name: "Pine",
        incarnation: null,
        version: null,
        repositories: [ready[0].repo],
        lastReportAt: AT,
        health: "green",
      },
    ],
  };
}
