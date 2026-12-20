import { describe, expect, test } from "bun:test";
import { advanceMemberWait, createOverlapModel } from "../overlap.ts";
import { affectedWorkIds } from "../affected.ts";
import { type BatchCandidate, batchPickups } from "../batching.ts";
import { evaluateEligibility } from "../evaluator.ts";
import { globProblem, globReachesDir, globsMeet } from "../glob.ts";
import { evaluatePrReadiness } from "../readiness.ts";
import { defaultExclusiveTargets } from "../targets.ts";
import type {
  BatchPolicy,
  Footprint,
  RepoState,
  WorkItemState,
} from "../types.ts";

const SHA = "a".repeat(40);
const NOW = 1_700_000_000_000;

function repo(overrides: Partial<RepoState> = {}): RepoState {
  return {
    repo: "acme/app",
    enrolled: true,
    coordinatorGranted: true,
    defaultBranchSha: SHA,
    ...overrides,
  };
}

function fp(files: readonly string[]): Footprint {
  return { known: true, files, dirs: [], areas: [] };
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

describe("review regressions", () => {
  test("a serialized area is held only by offers actually admitted", () => {
    const shared = {
      kind: "tracker-assignment" as const,
      sourceInstanceId: "aaa/repo",
      workspaceId: "aaa/repo",
      itemId: "shared",
    };
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [
        repo({
          serializedAreas: ["schema"],
          areaGlobs: { schema: ["db/**"] },
        }),
        repo({ repo: "aaa/repo" }),
      ],
      items: [
        pickup("a", {
          priority: 3,
          footprint: fp(["db/a.sql"]),
          exclusiveTargets: [shared],
        }),
        pickup("b", { priority: 4, footprint: fp(["db/b.sql"]) }),
        pickup("first", {
          repo: "aaa/repo",
          priority: 2,
          exclusiveTargets: [shared],
        }),
      ],
    });
    const offered = res.offers.map((o) => o.workId);
    // `a` loses the exclusive target to `first`, so `b` must not stay held
    // behind an offer that was never emitted.
    expect(offered).toContain("aaa/repo#first");
    expect(offered).not.toContain("acme/app#a");
    expect(offered).toContain("acme/app#b");
  });

  test("an unknown changed footprint refreshes overlap waiters even without serialized areas", () => {
    const state = {
      nowMs: NOW,
      repos: [repo()],
      items: [
        pickup("a", { footprint: fp(["x.ts"]) }),
        pickup("b", { footprint: fp(["y.ts"]) }),
      ],
    };
    const ids = affectedWorkIds(
      state,
      {
        kind: "lease-changed",
        repo: "acme/app",
        workId: "acme/app#gone",
      },
      state,
    );
    expect(ids).toEqual(["acme/app#a", "acme/app#b", "acme/app#gone"]);
  });

  test("host and policy changes refresh the affected work", () => {
    const state = {
      nowMs: NOW,
      repos: [repo(), repo({ repo: "other/repo" })],
      items: [pickup("a"), pickup("z", { repo: "other/repo" })],
    };
    expect(affectedWorkIds(state, { kind: "host-changed" }, state)).toEqual([
      "acme/app#a",
      "other/repo#z",
    ]);
    expect(
      affectedWorkIds(
        state,
        { kind: "policy-changed", repo: "acme/app" },
        state,
      ),
    ).toEqual(["acme/app#a"]);
    expect(affectedWorkIds(state, { kind: "policy-changed" }, state)).toEqual([
      "acme/app#a",
      "other/repo#z",
    ]);
  });

  test("a follow-up offer carries exclusive targets", () => {
    const item = pickup("f", {
      actionKind: "followup.execute",
      target: {
        targetKind: "followup",
        prNumber: 5,
        mergeSha: SHA,
        owedArms: ["arm-1", "arm-2"],
      },
    });
    expect(defaultExclusiveTargets(item)).toHaveLength(2);
  });

  test("an incomplete listing yields an unknown readiness verdict", () => {
    const verdict = evaluatePrReadiness({
      pr: { number: 7 },
      drive: { state: "converged" },
      board: {
        ok: true,
        cards: [{ number: 7, place: "ready", lane: "Ready", says: "green" }],
        unread: [],
      },
      kept: null,
      nowMs: 10_000,
    });
    expect(verdict.verdict).toBe("unknown");
  });

  test("batching keeps forming batches from the remaining candidates", () => {
    const policy: BatchPolicy = {
      enabled: true,
      maxItems: 2,
      pointBudget: 10,
      sizePoints: { xs: 1 },
      ownPickupSizes: [],
      soloFlags: [],
    };
    const make = (id: string): BatchCandidate => ({
      workId: `acme/app#${id}`,
      itemId: id,
      lane: "core",
      priority: 3,
      size: "xs",
      areas: ["hub"],
      footprint: fp([`packages/hub/src/${id}.ts`]),
    });
    const groups = batchPickups(["1", "2", "3", "4"].map(make), { policy });
    expect(groups.map((g) => g.memberItemIds.length)).toEqual([2, 2]);
  });

  test("globs fail closed on an unclosed class and on oversized brace expansion", () => {
    expect(globProblem("src/[abc")).not.toBeNull();
    const many = `src/{${Array.from({ length: 70 }, (_, i) => `d${i}`).join(",")}}/x.ts`;
    expect(globReachesDir(many, "src/d69")).toBe(true);
    expect(globsMeet(many, "src/d69/**")).toBe(true);
  });

  test("the tier-3 timer resets when an item leaves tier 3", () => {
    const { settings } = createOverlapModel({});
    const bound = advanceMemberWait(undefined, 3, false, NOW, settings);
    expect(bound?.tier3SinceMs).toBe(NOW);
    const cleared = advanceMemberWait(
      bound ?? undefined,
      2,
      false,
      NOW + 10,
      settings,
    );
    expect(cleared?.tier3SinceMs).toBeNull();
    const later = NOW + settings.boundPatienceMs + 5_000;
    const again = advanceMemberWait(
      cleared ?? undefined,
      3,
      false,
      later,
      settings,
    );
    expect(again?.tier3SinceMs).toBe(later);
    expect(again?.promotedMs).toBeNull();
  });

  test("a stop follows the work to a replacement work ID", () => {
    const repoState = repo({ stoppedStableIds: ["drive-1"] });
    const res = evaluateEligibility({
      nowMs: NOW,
      repos: [repoState],
      items: [
        pickup("replacement", { stableId: "drive-1" }),
        pickup("other", { stableId: "drive-2" }),
      ],
    });
    expect(res.offers.map((o) => o.workId)).toEqual(["acme/app#other"]);
    expect(
      res.waiting.find((w) => w.workId === "acme/app#replacement")?.reasons,
    ).toEqual([{ code: "stopped", scope: "item" }]);
  });

  test("a stalled retry with one budget unit left is refused, with two it leads to a claim", () => {
    const stalled = (remainingAttempts: number) =>
      evaluateEligibility({
        nowMs: NOW + 20_000,
        repos: [repo()],
        items: [
          pickup("r", {
            remainingAttempts,
            stall: {
              idleSinceMs: NOW,
              stalledAfterMs: 10_000,
              retryAllowed: true,
            },
          } as Partial<WorkItemState>),
        ],
      });
    expect(stalled(1).offers).toEqual([]);
    expect(stalled(2).offers).toHaveLength(1);
  });

  test("a control change on a stable identity refreshes its replacement work", () => {
    const state = {
      nowMs: NOW,
      repos: [repo()],
      items: [pickup("new", { stableId: "drive-1" }), pickup("other")],
    };
    expect(
      affectedWorkIds(
        state,
        {
          kind: "control-changed",
          repo: "acme/app",
          targetId: "drive-1",
        },
        state,
      ),
    ).toEqual(["acme/app#new", "acme/app#other"]);
  });

  test("a stop on one batch member refreshes the whole batch's repository pickups", () => {
    const state = {
      nowMs: NOW,
      repos: [repo()],
      items: [
        pickup("lead"),
        pickup("member", { stableId: "drive-2" }),
        pickup("far"),
      ],
    };
    expect(
      affectedWorkIds(
        state,
        {
          kind: "control-changed",
          repo: "acme/app",
          targetId: "drive-2",
        },
        state,
      ),
    ).toEqual(["acme/app#far", "acme/app#lead", "acme/app#member"]);
  });

  test("repository-wide and non-pickup controls expand to competitors too", () => {
    const shared = {
      kind: "tracker-assignment" as const,
      sourceInstanceId: "acme/app",
      workspaceId: "acme/app",
      itemId: "shared",
    };
    const items = [
      pickup("r", {
        actionKind: "review.respond",
        stableId: "d",
        exclusiveTargets: [shared],
      }),
      pickup("rival", { repo: "zeta/other", exclusiveTargets: [shared] }),
      pickup("unrelated", { repo: "zeta/other" }),
    ];
    const repos = [repo(), repo({ repo: "zeta/other" })];
    const want = ["acme/app#r", "zeta/other#rival", "zeta/other#unrelated"];
    expect(
      affectedWorkIds(
        { nowMs: NOW, repos, items },
        { kind: "control-changed", repo: "acme/app", targetId: "d" },
        { nowMs: NOW, repos, items },
      ),
    ).toEqual(want);
    expect(
      affectedWorkIds(
        { nowMs: NOW, repos, items },
        { kind: "control-changed", repo: "acme/app" },
        { nowMs: NOW, repos, items },
      ),
    ).toEqual(want);
    expect(
      affectedWorkIds(
        {
          nowMs: NOW,
          repos: [...repos, repo({ repo: "far/away" })],
          items: [...items, pickup("f", { repo: "far/away" })],
          limits: { maxOffers: 1 },
        },
        { kind: "control-changed", repo: "acme/app" },
        {
          nowMs: NOW,
          repos: [...repos, repo({ repo: "far/away" })],
          items: [...items, pickup("f", { repo: "far/away" })],
          limits: { maxOffers: 1 },
        },
      ),
    ).toContain("far/away#f");
  });

  test("grant, fence, policy and default-branch changes expand to competitors", () => {
    const shared = {
      kind: "tracker-assignment" as const,
      sourceInstanceId: "acme/app",
      workspaceId: "acme/app",
      itemId: "shared",
    };
    const state = {
      nowMs: NOW,
      repos: [repo(), repo({ repo: "zeta/other" })],
      items: [
        pickup("p", { exclusiveTargets: [shared] }),
        pickup("rival", { repo: "zeta/other", exclusiveTargets: [shared] }),
        pickup("unrelated", { repo: "zeta/other" }),
      ],
    };
    const want = ["acme/app#p", "zeta/other#rival", "zeta/other#unrelated"];
    for (const event of [
      { kind: "grant-changed" as const, repo: "acme/app" },
      { kind: "fence-changed" as const, repo: "acme/app" },
      { kind: "policy-changed" as const, repo: "acme/app" },
      {
        kind: "ci-changed" as const,
        repo: "acme/app",
        defaultBranch: true,
      },
    ]) {
      expect(affectedWorkIds(state, event, state)).toEqual(want);
    }
  });

  test("a stop on a pickup refreshes its non-pickup, global-cap and exclusive-target competitors", () => {
    const shared = {
      kind: "tracker-assignment" as const,
      sourceInstanceId: "acme/app",
      workspaceId: "acme/app",
      itemId: "shared",
    };
    const items = [
      pickup("p", { stableId: "drive-3", exclusiveTargets: [shared] }),
      pickup("rival", { repo: "zeta/other", exclusiveTargets: [shared] }),
      pickup("unrelated", { repo: "zeta/other" }),
    ];
    const repos = [repo(), repo({ repo: "zeta/other" })];
    const event = {
      kind: "control-changed" as const,
      repo: "acme/app",
      targetId: "drive-3",
    };
    expect(
      affectedWorkIds({ nowMs: NOW, repos, items }, event, {
        nowMs: NOW,
        repos,
        items,
      }),
    ).toEqual(["acme/app#p", "zeta/other#rival", "zeta/other#unrelated"]);
    const capped = {
      nowMs: NOW,
      repos: [...repos, repo({ repo: "far/away" })],
      items: [...items, pickup("f", { repo: "far/away" })],
      limits: { maxOffers: 1 },
    };
    expect(affectedWorkIds(capped, event, capped)).toContain("far/away#f");
  });

  test("a CI change that names no work refreshes its repository", () => {
    const state = { nowMs: NOW, repos: [repo()], items: [pickup("a")] };
    expect(
      affectedWorkIds(
        state,
        { kind: "ci-changed", repo: "acme/app", defaultBranch: false },
        state,
      ),
    ).toEqual(["acme/app#a"]);
  });

  test("a moved head withdraws readiness despite another missing listing fact", () => {
    const verdict = evaluatePrReadiness({
      nowMs: NOW,
      pr: { number: 7, isDraft: false, headSha: "b".repeat(40) },
      kept: { headSha: SHA, atMs: NOW, grantedHeadSha: SHA },
    });
    expect(verdict.verdict).toBe("not-ready");
    expect(verdict.why).toContain("head moved");
  });

  test("releasing a target whose holder is no longer listed refreshes its competitor", () => {
    const shared = {
      kind: "tracker-assignment" as const,
      sourceInstanceId: "x",
      workspaceId: "x",
      itemId: "shared",
    };
    const after = {
      nowMs: NOW,
      repos: [repo(), repo({ repo: "zeta/other" })],
      items: [
        pickup("rival", { repo: "zeta/other", exclusiveTargets: [shared] }),
      ],
      heldTargets: [],
    };
    const before = {
      ...after,
      heldTargets: [{ target: shared, holderWorkId: "acme/app#gone" }],
    };
    expect(
      affectedWorkIds(
        after,
        { kind: "lease-changed", repo: "acme/app", workId: "acme/app#gone" },
        before,
      ),
    ).toContain("zeta/other#rival");
  });

  test("a patience deadline earned behind a provisional pickup refreshes it", () => {
    const input = {
      nowMs: NOW,
      repos: [repo({ maxOffers: 1, overlap: { maxPerFile: 3 } })],
      items: [
        pickup("a", { footprint: fp(["x.ts"]) }),
        pickup("b", { footprint: fp(["x.ts"]) }),
      ],
    };
    const first = evaluateEligibility(input);
    const deadline = first.waiting.find(
      (w) => w.workId === "acme/app#b",
    )?.nextDeadlineMs;
    expect(deadline).toBeGreaterThan(NOW);
    const state = { ...input, overlapWaits: first.nextWaits };
    expect(
      affectedWorkIds(
        state,
        { kind: "deadline-reached", nowMs: deadline as number },
        state,
      ),
    ).toContain("acme/app#b");
  });
});
