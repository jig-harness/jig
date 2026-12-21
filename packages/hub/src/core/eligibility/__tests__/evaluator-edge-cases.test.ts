import { describe, expect, test } from "bun:test";
import { affectedWorkIds } from "../affected.ts";
import { evaluateEligibility } from "../evaluator.ts";
import type { RepoState, WorkItemState } from "../types.ts";

const SHA = "a".repeat(40);
const NOW = 1_700_000_000_000;

function repo(
  name = "acme/app",
  overrides: Partial<RepoState> = {},
): RepoState {
  return {
    repo: name,
    enrolled: true,
    coordinatorGranted: true,
    defaultBranchSha: SHA,
    ...overrides,
  };
}

function pickup(
  id: string,
  overrides: Partial<WorkItemState> = {},
): WorkItemState {
  const repoName = overrides.repo ?? "acme/app";
  return {
    workId: `${repoName}#${id}`,
    repo: repoName,
    itemId: id,
    actionKind: "pickup",
    target: { targetKind: "pickup", itemId: id, baseSha: SHA },
    state: "ready",
    evidenceRevision: 1,
    evaluationGeneration: 0,
    ...overrides,
  };
}

describe("pure eligibility evaluator edge cases", () => {
  test("produces identical offer order for mixed numeric and non-numeric IDs under any permutation", () => {
    const a = pickup("2");
    const b = pickup("10");
    const c = pickup("10a");
    const d = pickup("01");
    const e = pickup("1");
    const res1 = evaluateEligibility({
      nowMs: NOW,
      repos: [repo()],
      items: [a, b, c, d, e],
    });
    const res2 = evaluateEligibility({
      nowMs: NOW,
      repos: [repo()],
      items: [c, b, a, e, d],
    });
    expect(res1.offers.map((o) => o.workId)).toEqual([
      "acme/app#01",
      "acme/app#1",
      "acme/app#2",
      "acme/app#10",
      "acme/app#10a",
    ]);
    expect(JSON.stringify(res1)).toBe(JSON.stringify(res2));
  });

  test("does not self-deadlock on self-held exclusive targets and requires valid baseSha and valid serialized globs", () => {
    const repoNoSha: RepoState = {
      repo: "acme/app",
      enrolled: true,
      coordinatorGranted: true,
      serializedAreas: ["broken"],
      areaGlobs: { broken: ["src/{unclosed"] },
    };
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repoNoSha],
      items: [
        // Self-held exclusive target on item 1 must NOT block item 1 itself.
        pickup("1", {
          target: { targetKind: "pickup", itemId: "1", baseSha: SHA },
          exclusiveTargets: [
            {
              kind: "tracker-assignment",
              sourceInstanceId: "acme/app",
              workspaceId: "acme/app",
              itemId: "1",
            },
          ],
          footprint: { known: true, files: ["ok.ts"], dirs: [], areas: [] },
        }),
        // Missing both target.baseSha and repo.defaultBranchSha -> missing-base-sha (no 0000... fabrication).
        pickup("2", {
          target: { targetKind: "pickup", itemId: "2", baseSha: "" },
        }),
      ],
      heldTargets: [
        {
          target: {
            kind: "tracker-assignment",
            sourceInstanceId: "acme/app",
            workspaceId: "acme/app",
            itemId: "1",
          },
          holderWorkId: "acme/app#1",
        },
      ],
    });
    expect(res.offers).toHaveLength(0);
    const wait1 = res.waiting.find((w) => w.workId === "acme/app#1");
    expect(wait1?.reasons).toEqual([
      expect.objectContaining({ code: "serialized-undecided" }),
    ]);
    const wait2 = res.waiting.find((w) => w.workId === "acme/app#2");
    expect(wait2?.reasons).toEqual([{ code: "missing-base-sha" }]);

    // Without the broken glob, self-held exclusive target admits item 1 cleanly.
    const admitted = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app")],
      items: [
        pickup("1", {
          exclusiveTargets: [
            {
              kind: "tracker-assignment",
              sourceInstanceId: "acme/app",
              workspaceId: "acme/app",
              itemId: "1",
            },
          ],
        }),
      ],
      heldTargets: [
        {
          target: {
            kind: "tracker-assignment",
            sourceInstanceId: "acme/app",
            workspaceId: "acme/app",
            itemId: "1",
          },
          holderWorkId: "acme/app#1",
        },
      ],
    });
    expect(admitted.offers.map((o) => o.workId)).toEqual(["acme/app#1"]);
  });

  test("preserves overlapWaits across transient pauses, carries incoming generation/revision, and keeps tier-3 promotion deadlines under capacity", () => {
    const existingWait = {
      sinceMs: NOW - 5_000,
      tier3SinceMs: NOW - 5_000,
      promotedMs: null,
    };
    const paused = evaluateEligibility({
      nowMs: NOW,
      fleetState: "stopped",
      repos: [repo("acme/app")],
      items: [pickup("1"), pickup("done-1", { state: "done" })],
      overlapWaits: {
        "acme/app#1": existingWait,
        "acme/app#done-1": existingWait,
      },
    });
    expect(paused.nextWaits["acme/app#1"]).toEqual(existingWait);
    expect(paused.nextWaits["acme/app#done-1"]).toBeUndefined();

    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          maxOffers: 1,
          overlap: { maxPerFile: 1, boundPatienceMs: 10_000, holdTier3: false },
          inFlight: [
            {
              kind: "pull-request",
              ref: "#9",
              footprint: {
                known: true,
                files: ["hot.ts"],
                dirs: [],
                areas: [],
              },
              quiet: false,
            },
          ],
        }),
      ],
      items: [
        pickup("clean", {
          evidenceRevision: 3,
          incomingEvidenceRevision: 7,
          evaluationGeneration: 2,
          incomingEvaluationGeneration: 5,
          footprint: { known: true, files: ["a.ts"], dirs: [], areas: [] },
        }),
        pickup("bound", {
          footprint: { known: true, files: ["hot.ts"], dirs: [], areas: [] },
        }),
      ],
      limits: { offerTtlMs: 60_000 },
    });
    expect(res.offers[0]?.evidenceRevision).toBe(7);
    expect(res.offers[0]?.evaluationGeneration).toBe(5);
    const boundWait = res.waiting.find((w) => w.workId === "acme/app#bound");
    expect(boundWait?.nextDeadlineMs).toBe(NOW + 10_001);
    expect(res.nextDeadlineMs).toBe(NOW + 10_001);
  });

  test("leaves no orphaned batched-with records when a genuine multi-member batch is held by hostRanking or capacity", () => {
    const batchItems = [
      pickup("1", {
        priority: 3,
        size: "small",
        areas: ["core"],
        lane: "tactical",
        footprint: { known: true, files: ["a.ts"], dirs: [], areas: ["core"] },
      }),
      pickup("2", {
        priority: 3,
        size: "small",
        areas: ["core"],
        lane: "tactical",
        footprint: { known: true, files: ["a.ts"], dirs: [], areas: ["core"] },
      }),
    ];
    const batchPolicy = {
      enabled: true,
      maxItems: 2,
      pointBudget: 4,
      sizePoints: { small: 2 },
    };

    // Baseline check: when unblocked, the two items genuinely form a single 2-member batch offer.
    const unblocked = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app", { batch: batchPolicy })],
      items: batchItems,
    });
    expect(unblocked.offers).toHaveLength(1);
    expect(unblocked.offers[0]?.memberWorkIds).toEqual([
      "acme/app#1",
      "acme/app#2",
    ]);
    expect(unblocked.waiting).toEqual([
      expect.objectContaining({
        workId: "acme/app#2",
        status: "batched",
        reasons: [{ code: "batched-with", leadWorkId: "acme/app#1" }],
      }),
    ]);

    // Blocked by hostRanking paused lane: both members report `lane-paused`, zero orphaned `batched-with`.
    const paused = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app", { batch: batchPolicy })],
      items: batchItems,
      hostRanking: {
        enforce: true,
        weights: { core: 100, tactical: 0, peripheral: 0, "bug-other": 0 },
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
      },
    });
    expect(paused.offers).toHaveLength(0);
    expect(paused.waiting.map((w) => w.workId).sort()).toEqual([
      "acme/app#1",
      "acme/app#2",
    ]);
    for (const w of paused.waiting) {
      expect(w.status).toBe("blocked");
      expect(w.reasons).toEqual([
        expect.objectContaining({ code: "lane-paused", lane: "tactical" }),
      ]);
    }

    // Held by repo capacity (`maxOffers: 0`): both members report `capacity-limit`, zero orphaned `batched-with`.
    const capped = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app", { maxOffers: 0, batch: batchPolicy })],
      items: batchItems,
    });
    expect(capped.offers).toHaveLength(0);
    expect(capped.waiting.map((w) => w.workId).sort()).toEqual([
      "acme/app#1",
      "acme/app#2",
    ]);
    for (const w of capped.waiting) {
      expect(w.status).toBe("waiting");
      expect(w.reasons).toEqual([{ code: "capacity-limit", scope: "repo" }]);
    }
  });

  test("handles stall precedence over live lease, execution deadlines under blockers, whitespace red-base SHA, and duplicate itemIds", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          hold: true,
          holdUntilMs: NOW + 120_000,
          redBase: true,
          defaultBranchSha: "   ",
        }),
      ],
      items: [
        pickup("held-with-offer", {
          evaluationGeneration: 1,
          pendingOffer: {
            offerId: "o1",
            evaluationGeneration: 1,
            evidenceRevision: 1,
            expiresAtMs: NOW + 5_000,
          },
        }),
      ],
    });
    expect(res.nextDeadlineMs).toBe(NOW + 5_000);
    // Whitespace-only defaultBranchSha must not emit a red-base-check duty.
    expect(res.duties).toHaveLength(0);

    // A live active lease blocks a stalled retry until the prior attempt releases.
    const stallInput = {
      repos: [repo("acme/app")],
      items: [
        pickup("stalled-with-lease", {
          activeLease: {
            leaseId: "L-1",
            expiresAtMs: NOW + 60_000,
            attempt: 3,
          },
          stall: {
            idleSinceMs: NOW,
            stalledAfterMs: 10_000,
            retryAllowed: true,
          },
        }),
        pickup("stalled-notice", {
          activeLease: {
            leaseId: "L-2",
            expiresAtMs: NOW + 60_000,
            attempt: 4,
          },
          stall: {
            idleSinceMs: NOW,
            stalledAfterMs: 10_000,
            retryAllowed: false,
          },
        }),
      ],
    };
    const stalled = evaluateEligibility({ ...stallInput, nowMs: NOW + 20_000 });
    expect(stalled.offers).toEqual([]);
    const stalledLease = stalled.waiting.find(
      (w) => w.workId === "acme/app#stalled-with-lease",
    );
    expect(stalledLease?.status).toBe("active");
    expect(stalledLease?.reasons).toEqual([
      {
        code: "active-lease",
        attempt: 3,
        releaseAtMs: NOW + 120_000,
      },
    ]);
    expect(stalled.duties[0]?.target).toMatchObject({
      dutyKind: "notice",
      occurrenceId: "acme/app#stalled-notice@4:stalled",
    });
    const released = evaluateEligibility({
      ...stallInput,
      nowMs: NOW + 120_000,
    });
    expect(released.offers.map((o) => o.workId)).toEqual([
      "acme/app#stalled-with-lease",
    ]);
    expect(released.offers[0]?.attempt).toBe(4);

    // Duplicate itemIds in the same repo require all matching entries to be done before unblocking.
    const dupBlocker = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app")],
      items: [
        pickup("10", { workId: "acme/app#10:a", state: "done" }),
        pickup("10", { workId: "acme/app#10:b", state: "ready" }),
        pickup("11", { blockedBy: ["10"] }),
      ],
    });
    expect(dupBlocker.offers.map((o) => o.workId)).toEqual(["acme/app#10:b"]);
    const wait11 = dupBlocker.waiting.find((w) => w.workId === "acme/app#11");
    expect(wait11?.reasons).toEqual([
      { code: "blocked-by", blockerIds: ["10"] },
    ]);
  });

  test("alreadyApplied beats stall notice and live activeLease stays active before future stallAtMs", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app")],
      items: [
        pickup("applied-stalled", {
          alreadyApplied: true,
          stall: {
            idleSinceMs: NOW - 30_000,
            stalledAfterMs: 10_000,
            retryAllowed: false,
          },
        }),
        pickup("leased-pre-stall", {
          activeLease: {
            leaseId: "L-2",
            attempt: 2,
            expiresAtMs: NOW + 60_000,
            drainMarginMs: 10_000,
          },
          stall: {
            idleSinceMs: NOW,
            stalledAfterMs: 15_000,
            retryAllowed: false,
          },
        }),
      ],
    });
    expect(res.duties).toHaveLength(0);
    const applied = res.waiting.find(
      (w) => w.workId === "acme/app#applied-stalled",
    );
    expect(applied?.status).toBe("active");
    expect(applied?.reasons).toEqual([{ code: "already-applied" }]);

    const leased = res.waiting.find(
      (w) => w.workId === "acme/app#leased-pre-stall",
    );
    expect(leased?.status).toBe("active");
    expect(leased?.reasons).toEqual([
      {
        code: "active-lease",
        attempt: 2,
        releaseAtMs: NOW + 70_000,
      },
    ]);
    expect(leased?.nextDeadlineMs).toBe(NOW + 15_000);
    expect(res.nextDeadlineMs).toBe(NOW + 15_000);
  });

  test("affectedWorkIds checks overlap waits, bound-only zero-rate overlap, cross-repo leases, incomplete footprints, and invalid globs", () => {
    const state = {
      nowMs: NOW,
      repos: [
        repo("acme/a", {
          serializedAreas: ["schema"],
          areaGlobs: { schema: ["db/**"] },
          overlap: {
            fileRate: 0.5,
            patienceMs: {
              urgent: 0,
              high: 10_000,
              medium: 20_000,
              low: 60_000,
              none: 60_000,
            },
          },
          inFlight: [
            {
              kind: "pull-request" as const,
              ref: "#9",
              footprint: {
                known: true,
                files: ["shared.ts"],
                dirs: [],
                areas: [],
              },
              quiet: false,
            },
          ],
        }),
        repo("acme/b"),
      ],
      items: [
        pickup("a1", {
          repo: "acme/a",
          priority: 2,
          footprint: { known: true, files: ["shared.ts"], dirs: [], areas: [] },
        }),
        pickup("a2", {
          repo: "acme/a",
          footprint: { known: true, files: ["db/m.sql"], dirs: [], areas: [] },
        }),
        pickup("shared-target", {
          repo: "acme/b",
          exclusiveTargets: [
            {
              kind: "tracker-assignment",
              sourceInstanceId: "acme/a",
              workspaceId: "acme/a",
              itemId: "a1",
            },
          ],
        }),
      ],
      overlapWaits: {
        "acme/a#a1": { sinceMs: NOW, tier3SinceMs: null, promotedMs: null },
      },
    };

    // Without an open wait or a due item, no deadline refreshes anything.
    const unwaited = { ...state, overlapWaits: {} };
    expect(
      affectedWorkIds(
        unwaited,
        { kind: "deadline-reached", nowMs: NOW + 4_000 },
        unwaited,
      ),
    ).toEqual([]);
    // Expiring `a1` also refreshes its cross-repository exclusive-target
    // competitor, which waited with no independent deadline.
    expect(
      affectedWorkIds(
        state,
        { kind: "deadline-reached", nowMs: NOW + 5_000 },
        state,
      ),
    ).toEqual(["acme/a#a1", "acme/a#a2", "acme/b#shared-target"]);

    expect(
      affectedWorkIds(
        state,
        {
          kind: "lease-changed",
          repo: "acme/a",
          workId: "acme/a#a1",
        },
        state,
      ),
    ).toContain("acme/b#shared-target");

    expect(
      affectedWorkIds(
        state,
        {
          kind: "pr-changed",
          repo: "acme/a",
          workId: "acme/a#pr-99",
          prNumber: 99,
        },
        state,
      ),
    ).toContain("acme/a#a2");

    // Incomplete footprints and fileRate === 0 refresh the repository's pickups.
    const plainAffected = affectedWorkIds(
      {
        nowMs: NOW,
        repos: [
          repo("acme/plain", { overlap: { fileRate: 0, maxPerFile: 3 } }),
        ],
        items: [
          pickup("inc", {
            repo: "acme/plain",
            footprint: {
              known: true,
              incomplete: true,
              files: ["src/hot.ts"],
              dirs: [],
              areas: [],
            },
          }),
          pickup("unrelated", {
            repo: "acme/plain",
            footprint: {
              known: true,
              incomplete: true,
              files: ["src/cold.ts"],
              dirs: [],
              areas: [],
            },
          }),
        ],
      },
      {
        kind: "pr-changed",
        repo: "acme/plain",
        workId: "acme/plain#pr-7",
        prNumber: 7,
        footprint: {
          known: true,
          files: ["src/hot.ts"],
          dirs: [],
          areas: [],
        },
      },
      {
        nowMs: NOW,
        repos: [
          repo("acme/plain", { overlap: { fileRate: 0, maxPerFile: 3 } }),
        ],
        items: [
          pickup("inc", {
            repo: "acme/plain",
            footprint: {
              known: true,
              incomplete: true,
              files: ["src/hot.ts"],
              dirs: [],
              areas: [],
            },
          }),
          pickup("unrelated", {
            repo: "acme/plain",
            footprint: {
              known: true,
              incomplete: true,
              files: ["src/cold.ts"],
              dirs: [],
              areas: [],
            },
          }),
        ],
      },
    );
    expect(plainAffected).toContain("acme/plain#inc");
    expect(plainAffected).toContain("acme/plain#unrelated");

    // Invalid configured globs fail closed on both pr-changed and deadline-reached.
    const badGlobState = {
      nowMs: NOW,
      repos: [
        repo("acme/bad", {
          serializedAreas: ["schema"],
          areaGlobs: { schema: ["db/{unclosed"] },
        }),
      ],
      items: [
        pickup("b1", {
          repo: "acme/bad",
          footprint: { known: true, files: ["db/a.sql"], dirs: [], areas: [] },
        }),
      ],
      overlapWaits: {
        "acme/bad#b1": { sinceMs: NOW, tier3SinceMs: null, promotedMs: null },
      },
    };
    expect(
      affectedWorkIds(
        badGlobState,
        {
          kind: "pr-changed",
          repo: "acme/bad",
          workId: "acme/bad#pr-1",
          prNumber: 1,
          footprint: { known: true, files: ["db/b.sql"], dirs: [], areas: [] },
        },
        badGlobState,
      ),
    ).toContain("acme/bad#b1");
    expect(
      affectedWorkIds(
        badGlobState,
        {
          kind: "deadline-reached",
          nowMs: NOW + 1_000,
        },
        badGlobState,
      ),
    ).toContain("acme/bad#b1");
  });

  test("hostRanking gives each objective its share over all repositories", () => {
    const core = (repoName: string, id: string, objectiveId: string) =>
      pickup(id, { repo: repoName, lane: "core", objectiveId });
    const result = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app"), repo("acme/site")],
      items: [
        core("acme/app", "1", "a"),
        core("acme/app", "2", "a"),
        core("acme/app", "3", "a"),
        core("acme/site", "1", "b"),
        core("acme/site", "2", "b"),
        core("acme/site", "3", "b"),
      ],
      hostRanking: {
        enforce: true,
        weights: { core: 100, tactical: 0, peripheral: 0, "bug-other": 0 },
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
        objectives: [
          { id: "a", lane: "core", share: 0.75 },
          { id: "b", lane: "core", share: 0.25 },
        ],
      },
    });
    // Taking turns by repository would alternate them.
    expect(result.offers.map((o) => o.workId)).toEqual([
      "acme/app#1",
      "acme/app#2",
      "acme/site#1",
      "acme/app#3",
      "acme/site#2",
      "acme/site#3",
    ]);
  });

  test("hostRanking paused-lane pickup never starves active-lane pickup in serialized area or overlap bound", () => {
    const hostRanking = {
      enforce: true,
      weights: { core: 100, tactical: 0, peripheral: 0, "bug-other": 0 },
      week: { d0: 0, charges: [] },
      epochs: { startN: {} },
    };

    // Case 1: Shared serialized area — paused tactical pickup must not occupy the area and block core.
    const serializedRes = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          serializedAreas: ["schema"],
          areaGlobs: { schema: ["db/**"] },
        }),
      ],
      items: [
        pickup("tact", {
          priority: 2,
          lane: "tactical",
          footprint: { known: true, files: ["db/a.sql"], dirs: [], areas: [] },
        }),
        pickup("core", {
          priority: 3,
          lane: "core",
          footprint: { known: true, files: ["db/b.sql"], dirs: [], areas: [] },
        }),
      ],
      hostRanking,
    });
    expect(serializedRes.offers.map((o) => o.workId)).toEqual([
      "acme/app#core",
    ]);
    expect(serializedRes.waiting).toEqual([
      expect.objectContaining({
        workId: "acme/app#tact",
        status: "blocked",
        reasons: [{ code: "lane-paused", lane: "tactical" }],
      }),
    ]);

    // Case 2: Shared maxPerFile: 1 + holdTier3: true file — paused tactical pickup must not bound core or pollute nextWaits.
    const overlapRes = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          maxOffers: 1,
          overlap: { maxPerFile: 1, holdTier3: true },
        }),
      ],
      items: [
        pickup("tact", {
          priority: 2,
          lane: "tactical",
          footprint: { known: true, files: ["hot.ts"], dirs: [], areas: [] },
        }),
        pickup("core", {
          priority: 3,
          lane: "core",
          footprint: { known: true, files: ["hot.ts"], dirs: [], areas: [] },
        }),
      ],
      hostRanking,
    });
    expect(overlapRes.offers.map((o) => o.workId)).toEqual(["acme/app#core"]);
    expect(overlapRes.nextWaits["acme/app#core"]).toBeUndefined();
  });
});
