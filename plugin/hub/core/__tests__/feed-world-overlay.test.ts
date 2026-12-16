/**
 * Unit tests for the portable `/feed` hub world-state overlay
 * ([issue #3343](https://github.com/jig-harness/jig/issues/3343)).
 */
import { describe, expect, test } from "bun:test";
import type {
  LineNeed,
  LineQueued,
  LineReady,
  LineSession,
  LineWork,
} from "../../../dispatch/lib/dashboard-contract.ts";
import { isoFromMs } from "../../../shared/time.ts";
import {
  FOLD_VERSION,
  type HostRepoProjection,
  type ReportedRepoLine,
} from "../feed-fold.ts";
import { readWorldDelta } from "../feed-world-load.ts";
import {
  overlayProjectionWithWorld,
  type RepoWorldTargets,
} from "../feed-world-overlay.ts";
import { linearWrite, pullWrite } from "../world-facts.ts";
import {
  type HeldFact,
  type HeldTarget,
  ROW_FACT,
  type TargetWrite,
} from "../world-operations.ts";

const T0 = 1_800_000_000_000;
const REPO = "acme/widgets";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function fact(
  value: HeldFact["value"],
  version: number,
  confirmedAt: number | null = null,
): HeldFact {
  return { value, version, copiedAt: version, confirmedAt };
}

function mustWrite(write: TargetWrite | null): TargetWrite {
  if (write === null) throw new Error("expected TargetWrite");
  return write;
}

function targetFromWrite(
  write: TargetWrite,
  options: {
    readonly copiedAt?: number;
    readonly confirmedAt?: number | null;
    readonly extraFacts?: Record<string, HeldFact>;
  } = {},
): HeldTarget {
  const confirmedAt = options.confirmedAt ?? null;
  const facts: Record<string, HeldFact> = {};
  let maxVersion = 0;
  for (const entry of write.facts) {
    if (entry.version > maxVersion) maxVersion = entry.version;
    facts[entry.fact] = {
      value: entry.value,
      version: entry.version,
      copiedAt: options.copiedAt ?? entry.version,
      confirmedAt,
    };
  }
  if (options.extraFacts !== undefined) {
    for (const [key, value] of Object.entries(options.extraFacts)) {
      facts[key] = value;
      if (value.version > maxVersion) maxVersion = value.version;
    }
  }
  return {
    target: write.target,
    kind: write.kind,
    ...(write.placement?.scope ? { scope: write.placement.scope } : {}),
    open: write.open?.value ?? true,
    departed: write.placement?.departed ?? false,
    copiedAt: options.copiedAt ?? maxVersion,
    confirmedAt,
    facts,
  };
}

function sampleReady(overrides: Partial<LineReady> = {}): LineReady {
  return {
    repo: REPO,
    pr: 42,
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget cache",
    head: HEAD_A,
    place: "ready",
    route: "drive",
    held: false,
    lane: "merge-now",
    says: "converged, witnessed and mergeable at the verified head",
    act: "merge",
    waitingFor: null,
    command: `gh pr merge 42 --repo ${REPO} --match-head-commit ${HEAD_A} --squash`,
    withheld: null,
    requested: ["alice"],
    failing: [],
    failingOmitted: 0,
    conditions: [
      { name: "converged", met: true, fact: "its drive stopped converged" },
      { name: "verified head", met: true, fact: `head ${HEAD_A.slice(0, 7)}` },
      { name: "mergeable", met: true, fact: "mergeable MERGEABLE" },
      { name: "not a draft", met: true, fact: "ready for review" },
      { name: "no unresolved thread", met: true, fact: "0 unresolved" },
      {
        name: "protection lets it merge",
        met: true,
        fact: "merge state CLEAN",
      },
      { name: "not held", met: true, fact: "no CI hold label" },
    ],
    unblocks: [],
    since: isoFromMs(T0 - 60_000),
    ...overrides,
  };
}

function sampleNeed(overrides: Partial<LineNeed> = {}): LineNeed {
  return {
    cause: "parked",
    stage: "rearm",
    repo: REPO,
    target: "PR #42",
    pr: 42,
    item: null,
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget cache",
    since: isoFromMs(T0 - 30_000),
    reason: "needs review decision",
    decisions: [],
    notified: null,
    workspaces: [],
    ...overrides,
  };
}

function sampleQueued(overrides: Partial<LineQueued> = {}): LineQueued {
  return {
    source: "re-armable",
    group: "starts",
    stage: "rearm",
    repo: REPO,
    target: "PR #42",
    pr: 42,
    item: null,
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget cache",
    why: "waiting for slot",
    stale: false,
    assignedBy: null,
    hold: null,
    launch: null,
    ...overrides,
  };
}

function sampleSession(overrides: Partial<LineSession> = {}): LineSession {
  return {
    record: "rec-42",
    account: "acct-1",
    vendor: "anthropic",
    repo: REPO,
    stage: "rearm",
    target: "PR #42",
    pr: 42,
    item: null,
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget cache",
    createdAt: isoFromMs(T0 - 120_000),
    launch: "alive",
    launchReason: null,
    agent: null,
    round: 2,
    samples: [],
    heartbeat: isoFromMs(T0 - 10_000),
    passTimeoutSec: 600,
    workspace: "/work/widgets",
    replaces: null,
    episode: null,
    nudge: null,
    drifting: null,
    waiting: null,
    ...overrides,
  };
}

function sampleWork(overrides: Partial<LineWork> = {}): LineWork {
  return {
    repo: REPO,
    pr: 42,
    item: null,
    observedAt: isoFromMs(T0),
    priority: null,
    head: HEAD_A,
    areas: null,
    diff: null,
    rounds: [],
    roundsOmitted: 0,
    intervals: [],
    intervalsOmitted: false,
    gaps: [],
    ...overrides,
  };
}

function makeProjection(
  lineOverrides: Partial<ReportedRepoLine> = {},
): HostRepoProjection {
  const line: ReportedRepoLine = {
    runId: "run-1",
    startedAt: isoFromMs(T0 - 5_000),
    finishedAt: isoFromMs(T0),
    plugin: "0.437.0",
    exitStatus: 0,
    repo: {
      slug: REPO,
      path: `/repos/${REPO}`,
      stages: ["drive", "pickup"],
      refused: null,
      failedReads: [],
      notes: [],
      readAt: isoFromMs(T0),
    },
    sessions: [sampleSession()],
    needs: [sampleNeed()],
    queue: [sampleQueued()],
    ready: [sampleReady()],
    carried: [
      {
        repo: REPO,
        target: "ENG-42",
        pr: 42,
        url: `https://github.com/${REPO}/pull/42`,
        drive: "converged",
        why: "carried by PR #42",
      },
    ],
    parks: [],
    settled: [],
    answeredHolds: [],
    work: [sampleWork()],
    ...lineOverrides,
  };
  return {
    host: "host-1",
    incarnation: "inc-1",
    repository: REPO,
    foldVersion: FOLD_VERSION,
    revision: 1,
    reportedAt: T0,
    line,
    ledgers: [
      { pr: 42, generation: 0, revision: 1, reportedAt: T0, body: { pr: 42 } },
    ],
    pickups: [],
    launches: [],
  };
}

function emptyWorld(
  overrides: Partial<RepoWorldTargets> = {},
): RepoWorldTargets {
  return {
    pulls: new Map(),
    githubIssues: new Map(),
    linearIssues: new Map(),
    ...overrides,
  };
}

describe("feed world-state overlay", () => {
  test("removes a merged PR from Merge tab, non-followup needs/queue/carried, records settled, and preserves host provenance", () => {
    const mergedAt = T0 + 15_000;
    const write = pullWrite("pull:42", {
      number: 42,
      title: "Add widget cache",
      state: "closed",
      merged: true,
      merged_at: isoFromMs(mergedAt),
      updated_at: isoFromMs(mergedAt),
      html_url: `https://github.com/${REPO}/pull/42`,
      head: { sha: HEAD_A },
      labels: [],
    });
    expect(write).not.toBeNull();
    if (write === null) return;

    const proj = makeProjection({
      needs: [
        sampleNeed(),
        sampleNeed({
          cause: "followup-failed",
          stage: "followup",
          reason: "followup owed",
        }),
      ],
      queue: [
        sampleQueued(),
        sampleQueued({
          source: "merged",
          stage: "followup",
          why: "followup queued",
        }),
      ],
    });

    const result = overlayProjectionWithWorld(
      proj,
      emptyWorld({ pulls: new Map([[42, targetFromWrite(write)]]) }),
    );

    expect(result.line?.ready).toEqual([]);
    expect(result.line?.carried).toEqual([]);
    // Non-followup need and queue entry removed; post-merge followup preserved.
    expect(result.line?.needs.map((n) => n.stage)).toEqual(["followup"]);
    expect(result.line?.queue.map((q) => q.stage)).toEqual(["followup"]);
    // Per-host session, ledger provenance and work history preserved with live state.
    expect(result.ledgers).toHaveLength(1);
    expect(result.line?.sessions).toHaveLength(1);
    expect(result.line?.sessions[0]?.world).toMatchObject({
      state: "merged",
      observedAt: isoFromMs(mergedAt),
      confirmedAt: null,
    });
    expect(result.line?.work?.[0]?.world?.state).toBe("merged");
    expect(result.line?.repo.worldObservedAt).toBe(isoFromMs(mergedAt));
    expect(result.line?.settled).toHaveLength(1);
    expect(result.line?.settled[0]).toMatchObject({
      targets: ["PR #42"],
      by: "facts",
      at: isoFromMs(mergedAt),
      how: "merged on GitHub (observed by hub)",
    });
  });

  test("removes a closed (unmerged) PR from Merge tab immediately", () => {
    const closedAt = T0 + 10_000;
    const write = pullWrite("pull:42", {
      number: 42,
      title: "Add widget cache",
      state: "closed",
      merged: false,
      merged_at: null,
      updated_at: isoFromMs(closedAt),
      html_url: `https://github.com/${REPO}/pull/42`,
      head: { sha: HEAD_A },
      labels: [],
    });
    expect(write).not.toBeNull();
    if (write === null) return;

    const result = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({ pulls: new Map([[42, targetFromWrite(write)]]) }),
    );
    expect(result.line?.ready).toEqual([]);
    expect(result.line?.settled[0]?.how).toBe(
      "closed on GitHub (observed by hub)",
    );
  });

  test("ignores world facts older than or equal to the host report timestamp", () => {
    const older = T0 - 5_000;
    const write = pullWrite("pull:42", {
      number: 42,
      title: "Stale title",
      state: "closed",
      merged: true,
      merged_at: isoFromMs(older),
      updated_at: isoFromMs(older),
      head: { sha: HEAD_A },
      labels: [],
    });
    expect(write).not.toBeNull();
    if (write === null) return;

    const proj = makeProjection();
    const result = overlayProjectionWithWorld(
      proj,
      emptyWorld({
        pulls: new Map([
          [42, targetFromWrite(write, { copiedAt: T0 + 60_000 })],
        ]),
      }),
    );
    // Delayed delivery of an older source version must never clobber a newer report.
    expect(result).toBe(proj);
    expect(result.line?.ready).toHaveLength(1);
  });

  test("invalidates merge readiness on new head push and updates Work head", () => {
    const pushedAt = T0 + 20_000;
    const write = pullWrite("pull:42", {
      number: 42,
      title: "Add widget cache",
      state: "open",
      draft: false,
      updated_at: isoFromMs(pushedAt),
      head: { sha: HEAD_B },
      labels: [],
    });
    expect(write).not.toBeNull();
    if (write === null) return;

    const result = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({ pulls: new Map([[42, targetFromWrite(write)]]) }),
    );
    const card = result.line?.ready[0];
    expect(card).toMatchObject({
      head: HEAD_B,
      place: "coming",
      lane: null,
      act: null,
      waitingFor: "a re-drive",
      command: null,
    });
    expect(card?.conditions.find((c) => c.name === "verified head")?.met).toBe(
      false,
    );
    expect(card?.world?.observedAt).toBe(isoFromMs(pushedAt));
    expect(result.line?.work?.[0]?.head).toBe(HEAD_B);
    expect(result.line?.work?.[0]?.observedAt).toBe(isoFromMs(pushedAt));
  });

  test("reflects check failures, review changes requested, draft, mergeability conflicts, and jig:hold / ci:hold labels", () => {
    const at = T0 + 30_000;
    const basePull = {
      number: 42,
      title: "Add widget cache",
      state: "open",
      draft: false,
      updated_at: isoFromMs(at),
      head: { sha: HEAD_A },
      labels: [{ name: "jig:hold" }],
    };

    // 1. Failing check run + jig:hold label.
    const checkWrite = mustWrite(pullWrite("pull:42", basePull));
    const failedCheck = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({
        pulls: new Map([
          [
            42,
            targetFromWrite(checkWrite, {
              extraFacts: {
                "check:99": fact(
                  {
                    name: "gates",
                    status: "completed",
                    conclusion: "failure",
                    head: HEAD_A,
                    app: "github-actions",
                    completedAt: isoFromMs(at),
                  },
                  at,
                ),
              },
            }),
          ],
        ]),
      }),
    );
    expect(failedCheck.line?.ready[0]).toMatchObject({
      place: "needs-you",
      lane: null,
      act: "re-run-check",
      command: null,
      held: true,
      failing: ["gates"],
    });
    expect(failedCheck.line?.queue[0]?.group).toBe("held");
    expect(failedCheck.line?.ready[0]?.world).toMatchObject({
      held: true,
      labels: ["jig:hold"],
      failingChecks: ["gates"],
      observedAt: isoFromMs(at),
    });

    // 2. Changes requested review invalidates merge readiness; approval clears requested.
    const reviewWrite = mustWrite(
      pullWrite("pull:42", { ...basePull, labels: [] }),
    );
    const changesReq = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({
        pulls: new Map([
          [
            42,
            targetFromWrite(reviewWrite, {
              extraFacts: {
                "review:1": fact(
                  {
                    state: "changes_requested",
                    author: "bob",
                    commit: HEAD_A,
                  },
                  at,
                ),
                "review:2": fact(
                  {
                    state: "approved",
                    author: "alice",
                    commit: HEAD_A,
                  },
                  at,
                ),
              },
            }),
          ],
        ]),
      }),
    );
    expect(changesReq.line?.ready[0]).toMatchObject({
      place: "needs-you",
      lane: null,
      act: "re-arm",
      command: null,
      requested: [],
    });
    expect(changesReq.line?.ready[0]?.world?.reviews).toEqual([
      { author: "alice", state: "approved", commit: HEAD_A },
      { author: "bob", state: "changes_requested", commit: HEAD_A },
    ]);

    // 3. Converted to draft.
    const draftWrite = mustWrite(
      pullWrite("pull:42", {
        ...basePull,
        draft: true,
        labels: [],
      }),
    );
    const drafted = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({ pulls: new Map([[42, targetFromWrite(draftWrite)]]) }),
    );
    expect(drafted.line?.ready[0]).toMatchObject({
      place: "needs-you",
      lane: null,
      act: "mark-ready",
      command: null,
    });

    // 4. Merge conflict (`mergeable: false`).
    const conflictWrite = mustWrite(
      pullWrite("pull:42", {
        ...basePull,
        labels: [],
        mergeable: false,
        mergeable_state: "dirty",
      }),
    );
    const conflicted = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({ pulls: new Map([[42, targetFromWrite(conflictWrite)]]) }),
    );
    expect(conflicted.line?.ready[0]).toMatchObject({
      place: "coming",
      lane: null,
      waitingFor: "a re-drive",
      command: null,
    });

    // 5. `ci:hold` label invalidates merge readiness.
    const ciHoldWrite = mustWrite(
      pullWrite("pull:42", {
        ...basePull,
        labels: [{ name: "ci:hold" }],
      }),
    );
    const ciHeld = overlayProjectionWithWorld(
      makeProjection(),
      emptyWorld({ pulls: new Map([[42, targetFromWrite(ciHoldWrite)]]) }),
    );
    expect(ciHeld.line?.ready[0]).toMatchObject({
      place: "needs-you",
      lane: null,
      act: "remove-label",
      command: null,
    });
  });

  test("overlays Linear issue state, assignee, priority, and removes completed/canceled issues", () => {
    const at = T0 + 25_000;
    const linearId = "01234567-89ab-cdef-0123-456789abcdef";
    const proj = makeProjection({
      ready: [],
      sessions: [],
      carried: [],
      needs: [
        sampleNeed({
          pr: null,
          item: "ENG-42",
          target: "ENG-42",
          title: "Old title",
          url: "https://linear.app/acme/issue/ENG-42",
        }),
      ],
      queue: [
        sampleQueued({
          source: "assigned",
          stage: "pickup",
          pr: null,
          item: "ENG-42",
          target: "ENG-42",
          title: "Old title",
          url: "https://linear.app/acme/issue/ENG-42",
        }),
      ],
      work: [
        sampleWork({
          pr: null,
          item: "ENG-42",
          head: null,
          priority: { value: "low", readAt: isoFromMs(T0 - 10_000) },
        }),
      ],
    });

    // 1. Live Linear webhook moves issue to In Progress, reassigns to Dana, raises priority to urgent.
    const movedWrite = mustWrite(
      linearWrite(
        `linear:${linearId}`,
        {
          id: linearId,
          identifier: "ENG-42",
          title: "New Linear title",
          updatedAt: isoFromMs(at),
          priority: 1,
          state: { id: "st-2", name: "In Progress", type: "started" },
          assignee: { id: "u-2", displayName: "Dana" },
          team: { key: "ENG" },
        },
        ["ENG"],
      ),
    );
    const moved = overlayProjectionWithWorld(
      proj,
      emptyWorld({
        linearIssues: new Map([["ENG-42", targetFromWrite(movedWrite)]]),
      }),
    );
    expect(moved.line?.queue[0]).toMatchObject({
      title: "New Linear title",
      world: {
        observedAt: isoFromMs(at),
        state: "In Progress",
        stateType: "started",
        assignees: ["Dana"],
      },
    });
    expect(moved.line?.work?.[0]?.priority).toEqual({
      value: "urgent",
      readAt: isoFromMs(at),
    });

    // 2. Linear issue transitions to Done (`completed`) -> removed from queue & needs, recorded in settled.
    const doneWrite = mustWrite(
      linearWrite(
        `linear:${linearId}`,
        {
          id: linearId,
          identifier: "ENG-42",
          title: "New Linear title",
          updatedAt: isoFromMs(at + 5_000),
          state: { id: "st-3", name: "Done", type: "completed" },
          assignee: null,
          team: { key: "ENG" },
        },
        ["ENG"],
      ),
    );
    const completed = overlayProjectionWithWorld(
      proj,
      emptyWorld({
        linearIssues: new Map([
          [
            "ENG-42",
            targetFromWrite(doneWrite, {
              extraFacts: { [ROW_FACT]: fact(null, at + 5_000, at + 5_000) },
            }),
          ],
        ]),
      }),
    );
    expect(completed.line?.queue).toEqual([]);
    expect(completed.line?.needs).toEqual([]);
    expect(completed.line?.settled[0]).toMatchObject({
      targets: ["ENG-42"],
      by: "facts",
      how: "closed on tracker (observed by hub)",
    });

    const followup = overlayProjectionWithWorld(
      makeProjection({
        ready: [],
        needs: [sampleNeed({ pr: null, stage: "followup" })],
        queue: [sampleQueued({ pr: null, stage: "followup" })],
      }),
      emptyWorld({
        linearIssues: new Map([["ENG-42", targetFromWrite(doneWrite)]]),
      }),
    );
    expect(followup.line?.needs).toHaveLength(1);
    expect(followup.line?.queue).toHaveLength(1);
  });

  test("periodic sweep confirmedAt on old checks/reviews does not demote ready cards, and post-merge followups keep merged world state", () => {
    const oldCheckAt = T0 - 30_000;
    const sweepAt = T0 + 10_000;
    const proj = makeProjection();

    // Old check & review predating anchorMs re-confirmed by a sweep later must NOT demote ready card.
    const swept = overlayProjectionWithWorld(
      proj,
      emptyWorld({
        pulls: new Map([
          [
            42,
            {
              target: "pull:42",
              kind: "pull",
              open: true,
              departed: false,
              copiedAt: sweepAt,
              confirmedAt: sweepAt,
              facts: {
                state: fact("open", oldCheckAt, sweepAt),
                head: fact(HEAD_A, oldCheckAt, sweepAt),
                "check:1": fact(
                  {
                    name: "optional-lint",
                    app: "ci",
                    head: HEAD_A,
                    status: "completed",
                    conclusion: "failure",
                    completedAt: isoFromMs(oldCheckAt),
                  },
                  oldCheckAt,
                  sweepAt,
                ),
                "review:1": fact(
                  {
                    author: "carol",
                    state: "changes_requested",
                    commit: HEAD_A,
                  },
                  oldCheckAt,
                  sweepAt,
                ),
              },
            },
          ],
        ]),
      }),
    );
    expect(swept.line?.ready[0]?.place).toBe("ready");
    expect(swept.line?.ready[0]?.lane).toBe("merge-now");

    // Post-merge followup whose host report was written AFTER merge still reports world.state="merged"
    // when a later label arrives (never mislabeled as "open").
    const mergedBeforeReport = T0 - 20_000;
    const labelAfterReport = T0 + 5_000;
    const followupProj = makeProjection({
      ready: [],
      needs: [sampleNeed({ stage: "followup" })],
    });
    const labeledFollowup = overlayProjectionWithWorld(
      followupProj,
      emptyWorld({
        pulls: new Map([
          [
            42,
            {
              target: "pull:42",
              kind: "pull",
              open: false,
              departed: false,
              copiedAt: labelAfterReport,
              confirmedAt: mergedBeforeReport,
              facts: {
                state: fact("closed", mergedBeforeReport, mergedBeforeReport),
                merged: fact(true, mergedBeforeReport, mergedBeforeReport),
                mergedAt: fact(
                  isoFromMs(mergedBeforeReport),
                  mergedBeforeReport,
                  mergedBeforeReport,
                ),
                labels: fact(["released"], labelAfterReport, null),
              },
            },
          ],
        ]),
      }),
    );
    expect(labeledFollowup.line?.needs).toHaveLength(1);
    expect(labeledFollowup.line?.needs[0]?.world?.state).toBe("merged");
  });

  test("readWorldDelta treats an emptied trimmed change_log (first === null, head.seq > prev.seq) as dirty 'all'", async () => {
    const stubPorts = {
      storage: {
        run: async () => ({
          ok: true as const,
          value: {
            head: { log: "log-1", seq: 50, startedAt: T0 },
            changes: [],
            first: null,
          },
        }),
      },
    } as unknown as Parameters<typeof readWorldDelta>[0];
    const stubContext = {} as Parameters<typeof readWorldDelta>[1];
    const delta = await readWorldDelta(
      stubPorts,
      stubContext,
      [`repo:${REPO}`],
      { [`repo:${REPO}`]: { log: "log-1", seq: 40 } },
      new Map([[`repo:${REPO}`, REPO]]),
    );
    expect(delta.ok).toBe(true);
    if (!delta.ok) return;
    expect(delta.value.anyChanged).toBe(true);
    expect(delta.value.repos.has(REPO)).toBe(true);
    expect(delta.value.dirtyTargetsByRepo.get(REPO)).toBe("all");
  });
});
