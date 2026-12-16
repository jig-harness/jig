import { expect, test } from "bun:test";
import { buildMergeRankingEvidence } from "../../plugin/dispatch/lib/dashboard-merge-evidence.ts";
import type {
  LineReady,
  MergeRankingEvidence,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  RELAY_NEXT_BASE,
  relayReady,
  relayWorkLine,
} from "../fixture-relay-work.ts";
import { mergeImpact, mergeReadiness } from "./merge-view.ts";
import { Defect } from "../../plugin/shared/errors.ts";

const [lead, follower] = relayReady();
const line = relayWorkLine();
const rankedMerge = (...args: Parameters<typeof mergeReadiness>) =>
  mergeReadiness(...args).order;

function evidence(ready: LineReady) {
  if (!ready.mergeEvidence) throw new Defect("Missing ranking evidence");
  return ready.mergeEvidence;
}

test("recheck distinguishes a missing observation time from an invalid one", () => {
  const missing = {
    ...lead,
    mergeEvidence: { ...evidence(lead), observedAt: null },
  };
  const invalid = {
    ...follower,
    mergeEvidence: {
      ...evidence(follower),
      observedAt: "2026-02-30T16:45:00.000Z",
    },
  };
  const state = mergeReadiness({ ...line, ready: [missing, invalid] });
  expect(state.line?.ready).toEqual([]);
  expect(state.rechecks.map(({ reason }) => reason)).toEqual([
    "The observation time is missing.",
    "The observation time is invalid.",
  ]);
});

test("a newer base check and a command pinned to an earlier head both require rechecking", () => {
  const newPinEvidence = {
    ...lead,
    head: "d".repeat(40),
    mergeEvidence: { ...evidence(lead), head: "d".repeat(40) },
  };
  const newer = {
    ...follower,
    mergeEvidence: {
      ...evidence(follower),
      baseHead: RELAY_NEXT_BASE,
      observedAt: "2026-11-03T16:46:00.000Z",
    },
  };
  const state = mergeReadiness({ ...line, ready: [lead] }, [], {
    ...line,
    ready: [lead, newer],
  });
  expect(state.line?.ready).toEqual([]);
  expect(state.rechecks[0]?.reason).toContain("base has changed");
  expect(
    mergeReadiness({ ...line, ready: [newPinEvidence] }).line?.ready,
  ).toEqual([]);
});

function ranked(
  a: Partial<MergeRankingEvidence>,
  b: Partial<MergeRankingEvidence>,
) {
  const first = { ...lead, mergeEvidence: { ...evidence(lead), ...a } };
  const second = {
    ...follower,
    mergeEvidence: { ...evidence(follower), ...b },
  };
  return rankedMerge({ ...line, ready: [second, first] }).map(
    (row) => row.ready.pr,
  );
}

test("heavier-first ranking compares priority, confirmed holds, unique risky lines, size, then time", () => {
  expect(ranked({ issuePriority: "low" }, { issuePriority: "high" })).toEqual([
    1199, 461,
  ]);
  expect(ranked({}, { highRiskChangedLines: 900 })).toEqual([461, 1199]);
  const tie = { dependencyHoldsReleased: [] };
  const classified = buildMergeRankingEvidence({
    repo: lead.repo,
    pr: lead.pr,
    head: lead.head,
    readySince: evidence(lead).readySince,
    observedAt: evidence(lead).observedAt,
    files: [{ path: "src/cache.ts", additions: 43, deletions: 17 }],
    areaRules: [
      { area: "Cache", globs: ["src/**"], highRisk: true },
      { area: "Authorization", globs: ["src/cache.ts"], highRisk: true },
    ],
  });
  expect(classified.highRiskChangedLines).toBe(60);
  expect(
    ranked(
      { ...tie, highRiskChangedLines: classified.highRiskChangedLines },
      { highRiskChangedLines: 61 },
    ),
  ).toEqual([1199, 461]);
  expect(
    ranked({ ...tie, highRiskChangedLines: null }, { highRiskChangedLines: 0 }),
  ).toEqual([1199, 461]);
  expect(ranked(tie, { totalChangedLines: 231 })).toEqual([1199, 461]);
  expect(ranked(tie, { readySince: "2026-11-03T16:29:00.000Z" })).toEqual([
    1199, 461,
  ]);
});

test("repository, numeric issue, then pull request break ties with missing issues last", () => {
  const first = {
    ...lead,
    mergeEvidence: { ...evidence(lead), dependencyHoldsReleased: [] },
  };
  const view = (a: LineReady, b: LineReady) =>
    rankedMerge({ ...line, ready: [b, a] }).map((row) => row.ready.pr);
  expect(view(first, follower)).toEqual([461, 1199]);
  expect(view({ ...first, repo: "example-org/z" }, follower)).toEqual([
    1199, 461,
  ]);
  const { links: _links, ...unlinked } = first;
  expect(view(unlinked, follower)).toEqual([1199, 461]);
  expect(
    view(unlinked, { ...follower, links: { items: [], prs: [] } }),
  ).toEqual([461, 1199]);
});

test("head and base evidence must be current and tied to a pinned command", () => {
  expect(ranked({ head: "old-head" }, {})).toEqual([1199]);
  expect(ranked({ baseBranch: null }, {})).toEqual([1199]);
  expect(ranked({ observedAt: null }, {})).toEqual([1199]);
  expect(
    rankedMerge({ ...line, ready: [{ ...lead, command: null }, follower] }).map(
      (row) => row.ready.pr,
    ),
  ).toEqual([1199]);
  const next = {
    ...follower,
    mergeEvidence: {
      ...evidence(follower),
      baseHead: RELAY_NEXT_BASE,
      observedAt: "2026-11-03T16:46:00.000Z",
    },
  };
  expect(
    rankedMerge({ ...line, ready: [lead, next] }).map((row) => row.ready.pr),
  ).toEqual([1199]);
});

test("all visible PRs on the same repo and branch need rechecking and shared files stay hints", () => {
  const [pick] = rankedMerge(line);
  if (!pick) throw new Defect("Missing candidate");
  const impact = mergeImpact(line, pick);
  expect(impact.recheck.map((row) => row.pr)).toEqual([1199, 1201]);
  expect(
    impact.sharedFiles.map(({ ready, files }) => [ready.pr, files]),
  ).toEqual([[1199, ["src/cache.ts"]]]);
});

test("a newer same-head observation from another host supersedes the older readiness", () => {
  const duplicate = {
    ...lead,
    host: "pine",
    hostName: "Pine",
    mergeEvidence: {
      ...evidence(lead),
      observedAt: "2026-11-03T16:46:00.000Z",
    },
  };
  const scoped = { ...line, ready: [lead] };
  expect(
    rankedMerge(scoped, [], { ...line, ready: [lead, duplicate] }),
  ).toHaveLength(1);
  expect(
    rankedMerge(scoped, [], {
      ...line,
      ready: [lead, { ...duplicate, lane: "approve-first", command: null }],
    }),
  ).toEqual([]);
  expect(
    rankedMerge(scoped, [], {
      ...line,
      ready: [
        lead,
        {
          ...duplicate,
          mergeEvidence: { ...duplicate.mergeEvidence, baseBranch: "release" },
        },
      ],
    }),
  ).toEqual([]);
  const [pick] = rankedMerge(line);
  if (!pick) throw new Defect("Missing candidate");
  const retargeted = {
    ...follower,
    host: "cedar",
    mergeEvidence: {
      ...evidence(follower),
      baseBranch: "release",
      observedAt: "2026-11-03T16:46:00.000Z",
    },
  };
  const impact = mergeImpact(line, pick, {
    ...line,
    ready: [...(line.ready ?? []), retargeted],
  });
  expect(impact.recheck.map((row) => row.pr)).toEqual([1201]);
  expect(impact.sharedFiles).toEqual([]);
});

test("a peer without merge evidence remains in the recheck preview", () => {
  const [pick] = rankedMerge(line);
  if (!pick) throw new Defect("Missing candidate");
  const { mergeEvidence: _mergeEvidence, ...legacy } = follower;
  const impact = mergeImpact({ ...line, ready: [lead, legacy] }, pick);
  expect(impact.recheck.map((row) => row.pr)).toEqual([1199]);
});

test("a scoped ranking is withheld when a newer observation changes its weights", () => {
  const newer = {
    ...lead,
    host: "pine",
    mergeEvidence: {
      ...evidence(lead),
      issuePriority: "low" as const,
      observedAt: "2026-11-03T16:46:00.000Z",
    },
  };
  const state = mergeReadiness({ ...line, ready: [lead] }, [], {
    ...line,
    ready: [lead, newer],
  });
  expect(state.line?.ready).toEqual([]);
  expect(state.rechecks[0]?.reason).toContain("Current reports differ");
});
