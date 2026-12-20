import { describe, expect, test } from "bun:test";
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
      repos: [repo()],
      items: [
        pickup("a", { footprint: fp(["x.ts"]) }),
        pickup("b", { footprint: fp(["y.ts"]) }),
      ],
    };
    const ids = affectedWorkIds(state, {
      kind: "lease-changed",
      repo: "acme/app",
      workId: "acme/app#gone",
    });
    expect(ids).toEqual(["acme/app#a", "acme/app#b", "acme/app#gone"]);
  });

  test("host and policy changes refresh the affected work", () => {
    const state = {
      repos: [repo(), repo({ repo: "other/repo" })],
      items: [pickup("a"), pickup("z", { repo: "other/repo" })],
    };
    expect(affectedWorkIds(state, { kind: "host-changed" })).toEqual([
      "acme/app#a",
      "other/repo#z",
    ]);
    expect(
      affectedWorkIds(state, { kind: "policy-changed", repo: "acme/app" }),
    ).toEqual(["acme/app#a"]);
    expect(affectedWorkIds(state, { kind: "policy-changed" })).toEqual([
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
});
