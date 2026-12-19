import { describe, expect, test } from "bun:test";
import { affectedWorkIds, isEvaluationCurrent } from "../affected.ts";
import { evaluateEligibility } from "../evaluator.ts";
import type { EligibilityInput, RepoState, WorkItemState } from "../types.ts";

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

describe("pure eligibility evaluator", () => {
  test("produces byte-identical output for equal inputs regardless of item array order", () => {
    const items = [
      pickup("3", { priority: 3 }),
      pickup("1", { priority: 2 }),
      pickup("2", { priority: 2, blockedBy: ["1"] }),
    ];
    const inputA: EligibilityInput = {
      nowMs: NOW,
      repos: [repo()],
      items,
      limits: { offerTtlMs: 60_000 },
    };
    const inputB: EligibilityInput = {
      nowMs: NOW,
      repos: [repo()],
      items: [...items].reverse(),
      limits: { offerTtlMs: 60_000 },
    };
    expect(JSON.stringify(evaluateEligibility(inputA))).toBe(
      JSON.stringify(evaluateEligibility(inputB)),
    );
  });

  test("rejects late evaluations with older evaluationGeneration or evidenceRevision without mutating offers", () => {
    expect(
      isEvaluationCurrent({
        currentGeneration: 5,
        incomingGeneration: 4,
        currentEvidenceRevision: 2,
        incomingEvidenceRevision: 2,
      }),
    ).toBe(false);
    expect(
      isEvaluationCurrent({
        currentGeneration: 5,
        incomingGeneration: 5,
        currentEvidenceRevision: 3,
        incomingEvidenceRevision: 2,
      }),
    ).toBe(false);
    expect(
      isEvaluationCurrent({
        currentGeneration: 5,
        incomingGeneration: 6,
        currentEvidenceRevision: 3,
        incomingEvidenceRevision: 3,
      }),
    ).toBe(true);

    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repo()],
      items: [
        pickup("10", {
          evaluationGeneration: 5,
          incomingEvaluationGeneration: 4,
          evidenceRevision: 3,
        }),
      ],
    });
    expect(res.offers).toHaveLength(0);
    expect(res.waiting).toEqual([
      {
        workId: "acme/app#10",
        repo: "acme/app",
        status: "blocked",
        reasons: [
          {
            code: "stale-evaluation",
            currentGeneration: 5,
            incomingGeneration: 4,
          },
        ],
        nextDeadlineMs: null,
      },
    ]);
    expect(res.nextDeadlineMs).toBeNull();
  });

  test("preserves durable pending offers across restart until expiry and re-offers once expired", () => {
    const live = evaluateEligibility({
      nowMs: NOW,
      repos: [repo()],
      items: [
        pickup("1", {
          evaluationGeneration: 2,
          evidenceRevision: 4,
          pendingOffer: {
            offerId: "0123456789abcdef0123456789abcdef",
            evaluationGeneration: 2,
            evidenceRevision: 4,
            expiresAtMs: NOW + 25_000,
          },
        }),
      ],
    });
    expect(live.offers).toHaveLength(0);
    expect(live.waiting[0]?.status).toBe("active");
    expect(live.waiting[0]?.reasons[0]?.code).toBe("pending-offer");
    expect(live.nextDeadlineMs).toBe(NOW + 25_000);

    const expired = evaluateEligibility({
      nowMs: NOW + 25_000,
      repos: [repo()],
      items: [
        pickup("1", {
          evaluationGeneration: 2,
          evidenceRevision: 4,
          pendingOffer: {
            offerId: "0123456789abcdef0123456789abcdef",
            evaluationGeneration: 2,
            evidenceRevision: 4,
            expiresAtMs: NOW + 25_000,
          },
        }),
      ],
      limits: { offerTtlMs: 60_000 },
    });
    expect(expired.offers).toHaveLength(1);
    expect(expired.offers[0]?.evaluationGeneration).toBe(3);
    expect(expired.offers[0]?.expiresAtMs).toBe(NOW + 85_000);
    expect(expired.nextDeadlineMs).toBe(NOW + 85_000);
  });

  test("enforces lease + drain margin, hold expiry, stalled pickup retry/notice and red-base holds", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", { redBase: true }),
        repo("acme/other", { hold: true, holdUntilMs: NOW + 5_000 }),
      ],
      items: [
        pickup("red-normal", { repo: "acme/app", priority: 3 }),
        pickup("red-urgent", { repo: "acme/app", priority: 1 }),
        pickup("leased", {
          repo: "acme/app",
          priority: 1,
          activeLease: {
            attempt: 1,
            leaseId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            expiresAtMs: NOW + 10_000,
            drainMarginMs: 60_000,
          },
        }),
        pickup("stalling", {
          repo: "acme/app",
          priority: 1,
          stall: {
            idleSinceMs: NOW - 30_000,
            stalledAfterMs: 120_000,
            retryAllowed: true,
          },
        }),
        pickup("stalled-notice", {
          repo: "acme/app",
          priority: 1,
          stall: {
            idleSinceMs: NOW - 200_000,
            stalledAfterMs: 120_000,
            retryAllowed: false,
          },
        }),
        pickup("other-held", { repo: "acme/other", priority: 2 }),
      ],
      limits: { offerTtlMs: 60_000 },
    });

    // Only urgent pickup bypasses red-base hold.
    expect(res.offers.map((o) => o.workId)).toEqual(["acme/app#red-urgent"]);
    // Red-base check duty + stalled pickup notice duty emitted.
    expect(res.duties.map((d) => d.dutyKind)).toEqual([
      "red-base-check",
      "notice",
    ]);
    const waitById = new Map(res.waiting.map((w) => [w.workId, w]));
    expect(waitById.get("acme/app#red-normal")?.reasons).toEqual([
      { code: "red-base" },
    ]);
    expect(waitById.get("acme/app#leased")?.nextDeadlineMs).toBe(NOW + 70_000);
    expect(waitById.get("acme/app#stalling")?.nextDeadlineMs).toBe(
      NOW + 90_000,
    );
    expect(waitById.get("acme/app#stalled-notice")?.reasons).toEqual([
      { code: "stalled-notice-pending" },
    ]);
    expect(waitById.get("acme/other#other-held")?.nextDeadlineMs).toBe(
      NOW + 5_000,
    );
    // Earliest deadline across all items and offers is acme/other's hold expiry (NOW + 5_000).
    expect(res.nextDeadlineMs).toBe(NOW + 5_000);
  });

  test("groups batch pickups with shared tracker-item exclusivity and emits multi-item target.subjects", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          batch: {
            enabled: true,
            maxItems: 3,
            pointBudget: 4,
            sizePoints: { xs: 1, small: 2 },
          },
        }),
      ],
      items: [
        pickup("13", { priority: 3, size: "xs", areas: ["hub"] }),
        pickup("14", { priority: 3, size: "xs", areas: ["hub"] }),
      ],
    });
    expect(res.offers).toHaveLength(1);
    const batchOffer = res.offers[0];
    expect(batchOffer?.target).toEqual({
      targetKind: "pickup",
      itemId: "13",
      subjects: ["13", "14"],
      baseSha: SHA,
    });
    expect(batchOffer?.memberWorkIds).toEqual(["acme/app#13", "acme/app#14"]);
    expect(batchOffer?.exclusiveTargets).toHaveLength(2);
    expect(res.waiting).toEqual([
      {
        workId: "acme/app#14",
        repo: "acme/app",
        status: "batched",
        reasons: [{ code: "batched-with", leadWorkId: "acme/app#13" }],
        nextDeadlineMs: null,
      },
    ]);
  });

  test("enforces per-repo and global capacity limits and emits overlap-bound promotion deadlines", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/a", {
          maxOffers: 1,
          overlap: { maxPerFile: 1, holdTier3: true, boundPatienceMs: 10_000 },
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
        repo("acme/b"),
      ],
      items: [
        pickup("over", {
          repo: "acme/a",
          priority: 2,
          footprint: { known: true, files: ["hot.ts"], dirs: [], areas: [] },
        }),
        pickup("ok1", {
          repo: "acme/a",
          priority: 2,
          footprint: { known: true, files: ["a1.ts"], dirs: [], areas: [] },
        }),
        pickup("ok2", {
          repo: "acme/a",
          priority: 3,
          footprint: { known: true, files: ["a2.ts"], dirs: [], areas: [] },
        }),
        pickup("b1", {
          repo: "acme/b",
          priority: 2,
          footprint: { known: true, files: ["b1.ts"], dirs: [], areas: [] },
        }),
        pickup("b2", {
          repo: "acme/b",
          priority: 3,
          footprint: { known: true, files: ["b2.ts"], dirs: [], areas: [] },
        }),
      ],
      limits: { maxOffers: 2, offerTtlMs: 60_000 },
    });

    // Global cap of 2 gives 1 to acme/a and 1 to acme/b fairly.
    expect(res.offers.map((o) => o.workId)).toEqual([
      "acme/a#ok1",
      "acme/b#b1",
    ]);
    const waitById = new Map(res.waiting.map((w) => [w.workId, w]));
    expect(waitById.get("acme/a#over")?.reasons[0]?.code).toBe("overlap-bound");
    expect(waitById.get("acme/a#over")?.nextDeadlineMs).toBe(NOW + 10_001);
    expect(waitById.get("acme/a#ok2")?.reasons).toEqual([
      { code: "capacity-limit", scope: "repo" },
    ]);
    expect(waitById.get("acme/b#b2")?.reasons).toEqual([
      { code: "capacity-limit", scope: "global" },
    ]);
    expect(res.nextDeadlineMs).toBe(NOW + 10_001);
  });

  test("affectedWorkIds refreshes only affected work in the same repo and never unrelated repositories", () => {
    const state: Pick<
      EligibilityInput,
      "items" | "repos" | "overlapWaits" | "limits"
    > = {
      repos: [repo("acme/a"), repo("acme/b")],
      items: [
        pickup("1", { repo: "acme/a", areas: ["hub"] }),
        pickup("2", { repo: "acme/a", blockedBy: ["1"], areas: ["docs"] }),
        pickup("3", { repo: "acme/a", areas: ["hub"] }),
        pickup("4", { repo: "acme/a", areas: ["other"] }),
        pickup("1", { repo: "acme/b", areas: ["hub"] }),
      ],
    };

    const affected = affectedWorkIds(state, {
      kind: "tracker-changed",
      repo: "acme/a",
      workId: "acme/a#1",
      itemId: "1",
    });
    // Refreshes #1, dependent #2, and same-area sibling #3; leaves acme/a#4 and acme/b#1 untouched.
    expect(affected).toEqual(["acme/a#1", "acme/a#2", "acme/a#3"]);

    // PR change affecting a file only refreshes overlapping pickups in the same repo.
    const prState: Pick<
      EligibilityInput,
      "items" | "repos" | "overlapWaits" | "limits"
    > = {
      repos: [repo("acme/a"), repo("acme/b")],
      items: [
        pickup("p1", {
          repo: "acme/a",
          footprint: {
            known: true,
            files: ["src/hot.ts"],
            dirs: [],
            areas: [],
          },
        }),
        pickup("p2", {
          repo: "acme/a",
          footprint: {
            known: true,
            files: ["src/cold.ts"],
            dirs: [],
            areas: [],
          },
        }),
        pickup("p3", {
          repo: "acme/b",
          footprint: {
            known: true,
            files: ["src/hot.ts"],
            dirs: [],
            areas: [],
          },
        }),
      ],
    };
    expect(
      affectedWorkIds(prState, {
        kind: "pr-changed",
        repo: "acme/a",
        workId: "acme/a#pr-9",
        prNumber: 9,
        footprint: { known: true, files: ["src/hot.ts"], dirs: [], areas: [] },
      }),
    ).toEqual(["acme/a#p1", "acme/a#pr-9"]);

    // Deadline-reached refreshes only items whose deadline is <= nowMs.
    const deadlineState: Pick<
      EligibilityInput,
      "items" | "repos" | "overlapWaits" | "limits"
    > = {
      repos: [repo("acme/a")],
      items: [
        pickup("due", { repo: "acme/a", hold: true, holdUntilMs: NOW }),
        pickup("future", {
          repo: "acme/a",
          hold: true,
          holdUntilMs: NOW + 10_000,
        }),
      ],
    };
    expect(
      affectedWorkIds(deadlineState, { kind: "deadline-reached", nowMs: NOW }),
    ).toEqual(["acme/a#due"]);
  });

  test("serializes conflicting exclusive targets across offers in the same evaluation", () => {
    const sharedBranch = {
      kind: "branch" as const,
      sourceInstanceId: "gh",
      repositoryId: "acme/app",
      ref: "refs/heads/feat-1",
    };
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repo()],
      items: [
        pickup("1", { priority: 2, exclusiveTargets: [sharedBranch] }),
        pickup("2", { priority: 3, exclusiveTargets: [sharedBranch] }),
      ],
    });
    expect(res.offers.map((o) => o.workId)).toEqual(["acme/app#1"]);
    expect(res.waiting).toEqual([
      {
        workId: "acme/app#2",
        repo: "acme/app",
        status: "blocked",
        reasons: [{ code: "exclusivity-held", holderWorkId: "acme/app#1" }],
        nextDeadlineMs: null,
      },
    ]);
  });

  test("emits tier-2 overlap patience deadline when capacity holds back an overlapping pickup", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          maxOffers: 1,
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
              kind: "pull-request",
              ref: "#5",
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
      ],
      items: [
        pickup("clean", {
          priority: 3,
          footprint: { known: true, files: ["clean.ts"], dirs: [], areas: [] },
        }),
        pickup("overlapping", {
          priority: 2,
          footprint: { known: true, files: ["shared.ts"], dirs: [], areas: [] },
        }),
      ],
      limits: { offerTtlMs: 60_000 },
    });
    expect(res.offers.map((o) => o.workId)).toEqual(["acme/app#clean"]);
    // Overlapping pickup has cost 0.5 * high patience 10_000ms = 5_000ms -> patienceEndsAtMs = NOW + 5_000.
    expect(res.waiting[0]?.workId).toBe("acme/app#overlapping");
    expect(res.waiting[0]?.nextDeadlineMs).toBe(NOW + 5_000);
    expect(res.nextDeadlineMs).toBe(NOW + 5_000);
  });

  test("returns null nextDeadlineMs when idle with no pending time-based transitions (no discovery timer)", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repo()],
      items: [
        pickup("1", { state: "done" }),
        pickup("2", { state: "waiting" }),
        pickup("3", { hold: true }),
      ],
    });
    expect(res.offers).toHaveLength(0);
    expect(res.duties).toHaveLength(0);
    expect(res.nextDeadlineMs).toBeNull();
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
    // Item 1 passes self-exclusivity but fails closed because repo has an invalid serialized-area glob.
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
    // Transient fleet stop must preserve existing overlapWaits for non-done items.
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

    // Incoming higher generation & evidenceRevision advance the emitted offer;
    // tier-3 promotesAtMs survives under holdTier3: false + capacity-limit.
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

  test("leaves no orphaned batched-with records when batch lead is held or blocked, and propagates hostRanking paused lanes", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo("acme/app", {
          maxOffers: 0,
          batch: {
            enabled: true,
            maxItems: 2,
            pointBudget: 4,
            sizePoints: { small: 2 },
          },
        }),
      ],
      items: [
        pickup("1", {
          size: "small",
          areas: ["core"],
          lane: "tactical",
          footprint: {
            known: true,
            files: ["a.ts"],
            dirs: [],
            areas: ["core"],
          },
        }),
        pickup("2", {
          size: "small",
          areas: ["core"],
          lane: "tactical",
          footprint: {
            known: true,
            files: ["a.ts"],
            dirs: [],
            areas: ["core"],
          },
        }),
      ],
      hostRanking: {
        enforce: true,
        weights: { core: 100, tactical: 0, peripheral: 0, "bug-other": 0 },
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
      },
    });
    expect(res.offers).toHaveLength(0);
    // Neither member should carry an orphaned `batched-with` wait record.
    for (const w of res.waiting) {
      expect(w.status).toBe("blocked");
      expect(w.reasons).toEqual([
        expect.objectContaining({ code: "lane-paused", lane: "tactical" }),
      ]);
    }
    expect(res.waiting.map((w) => w.workId).sort()).toEqual([
      "acme/app#1",
      "acme/app#2",
    ]);
  });

  test("handles stall precedence over live lease, execution deadlines under blockers, and duplicate itemIds", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app", { hold: true, holdUntilMs: NOW + 120_000 })],
      items: [
        // Execution deadline (pendingOffer expires at NOW + 5_000) is preserved despite longer repo hold.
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

    // Active lease does not shadow a stalled pickup that has crossed stalledAfterMs.
    const stalled = evaluateEligibility({
      nowMs: NOW + 20_000,
      repos: [repo("acme/app")],
      items: [
        pickup("stalled-with-lease", {
          activeLease: {
            leaseId: "L-1",
            expiresAtMs: NOW + 60_000,
            attempt: 1,
          },
          stall: {
            idleSinceMs: NOW,
            stalledAfterMs: 10_000,
            retryAllowed: true,
          },
        }),
      ],
    });
    expect(stalled.offers.map((o) => o.workId)).toEqual([
      "acme/app#stalled-with-lease",
    ]);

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

  test("affectedWorkIds checks exact overlap deadlines, cross-repo lease targets, and unknown PR footprints", () => {
    const state = {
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

    // Patience ends at NOW + 5_000 (0.5 * 10_000): not due at +4_000, due at +5_000.
    expect(
      affectedWorkIds(state, { kind: "deadline-reached", nowMs: NOW + 4_000 }),
    ).toEqual([]);
    expect(
      affectedWorkIds(state, { kind: "deadline-reached", nowMs: NOW + 5_000 }),
    ).toEqual(["acme/a#a1"]);

    // Lease change on acme/a#a1 refreshes cross-repo item sharing default exclusive target `acme/a#a1`.
    expect(
      affectedWorkIds(state, {
        kind: "lease-changed",
        repo: "acme/a",
        workId: "acme/a#a1",
      }),
    ).toContain("acme/b#shared-target");

    // PR change with undefined footprint in a repo with serialized areas conservatively refreshes pickups.
    expect(
      affectedWorkIds(state, {
        kind: "pr-changed",
        repo: "acme/a",
        workId: "acme/a#pr-99",
        prNumber: 99,
      }),
    ).toContain("acme/a#a2");

    // Incomplete footprints with known overlapping files still refresh when serializedAreas is empty.
    const incompleteState = {
      repos: [repo("acme/plain")],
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
    };
    const incAffected = affectedWorkIds(incompleteState, {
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
    });
    expect(incAffected).toContain("acme/plain#inc");
    expect(incAffected).not.toContain("acme/plain#unrelated");

    // Invalid configured globs in affectedWorkIds fail closed by refreshing open repo pickups.
    const badGlobAffected = affectedWorkIds(
      {
        repos: [
          repo("acme/bad", {
            serializedAreas: ["schema"],
            areaGlobs: { schema: ["db/{unclosed"] },
          }),
        ],
        items: [
          pickup("b1", {
            repo: "acme/bad",
            footprint: {
              known: true,
              files: ["db/a.sql"],
              dirs: [],
              areas: [],
            },
          }),
        ],
      },
      {
        kind: "pr-changed",
        repo: "acme/bad",
        workId: "acme/bad#pr-1",
        prNumber: 1,
        footprint: { known: true, files: ["db/b.sql"], dirs: [], areas: [] },
      },
    );
    expect(badGlobAffected).toContain("acme/bad#b1");
  });

  test("alreadyApplied beats stall notice and live activeLease stays active before future stallAtMs", () => {
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repo("acme/app")],
      items: [
        // Already applied must never emit a stalled notice duty or stalled-waiting.
        pickup("applied-stalled", {
          alreadyApplied: true,
          stall: {
            idleSinceMs: NOW - 30_000,
            stalledAfterMs: 10_000,
            retryAllowed: false,
          },
        }),
        // Live lease with a future stallAtMs remains `active-lease` while surfacing the earlier stall deadline.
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
});
