// Scope: seeded comparison of incremental refresh with full evaluation. After
// each random event, only `affectedWorkIds` are refreshed in a cached offer
// view; the view must still match a full evaluation. A failure prints the mode
// and seed, which replay the exact sequence.
import { describe, expect, test } from "bun:test";
import { affectedWorkIds, type SourceChangeEvent } from "../affected.ts";
import { evaluateEligibility } from "../evaluator.ts";
import { defaultExclusiveTargets } from "../targets.ts";
import type {
  EligibilityInput,
  Footprint,
  RepoState,
  WorkItemState,
} from "../types.ts";

const SHA = "a".repeat(40);
const T0 = 1_700_000_000_000;
const SEQUENCES = 1_500;
const STEPS = 6;

type Mode = "no cap" | "repository cap" | "global cap";
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Repo = Mutable<RepoState>;
type Item = Mutable<WorkItemState>;
type State = Mutable<EligibilityInput> & { repos: Repo[]; items: Item[] };

interface Random {
  chance(p: number): boolean;
  int(n: number): number;
  pick<T>(values: readonly T[]): T;
}

/** mulberry32: small, seedable and identical on every runtime. */
function random(seed: number): Random {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return {
    chance: (p) => next() < p,
    int,
    pick: <T>(values: readonly T[]) => values[int(values.length)] as T,
  };
}

function footprint(r: Random): Footprint {
  const file = r.pick(["db/a", "db/b", "src/x", "src/y"]);
  return { known: true, files: [file], dirs: [], areas: [] };
}

/** A target any repository can list, linking their work. */
function assignment(r: Random) {
  return {
    kind: "tracker-assignment" as const,
    sourceInstanceId: "x",
    workspaceId: "x",
    itemId: r.pick(["k1", "k2", "k3"]),
  };
}

function buildRepo(r: Random, repo: string, mode: Mode): Repo {
  return {
    repo,
    enrolled: true,
    coordinatorGranted: true,
    defaultBranchSha: SHA,
    ...(mode === "repository cap" ? { maxOffers: 1 + r.int(2) } : {}),
    ...(r.chance(0.1) ? { turnWeight: 2 + r.int(2) } : {}),
    ...(r.chance(0.4)
      ? { serializedAreas: ["schema"], areaGlobs: { schema: ["db/**"] } }
      : {}),
    ...(r.chance(0.4)
      ? {
          batch: {
            enabled: true,
            maxItems: 3,
            pointBudget: 6,
            sizePoints: { s: 1 },
          },
        }
      : {}),
    ...(r.chance(0.3) ? { overlap: { holdTier3: true, maxPerFile: 1 } } : {}),
    inFlight: [],
  };
}

function buildItem(r: Random, repo: string, i: number, count: number): Item {
  const itemId = `${i}`;
  const pickup = r.chance(0.75);
  return {
    workId: `${repo}#${itemId}`,
    repo,
    itemId,
    actionKind: pickup ? "pickup" : "ci.repair",
    target: pickup
      ? { targetKind: "pickup", itemId, baseSha: SHA }
      : {
          targetKind: "pr-branch",
          prNumber: 100 + i,
          branch: `b${r.int(2)}`,
          headSha: SHA,
          baseSha: SHA,
        },
    state: "ready",
    evidenceRevision: 1,
    evaluationGeneration: 0,
    stableId: `s-${repo}-${itemId}`,
    priority: 1 + r.int(4),
    lane: r.pick(["core", "tactical", "peripheral", "bug-other"]),
    size: "S",
    areas: r.chance(0.5) ? ["schema"] : [],
    ...(r.chance(0.85) ? { footprint: footprint(r) } : {}),
    ...(r.chance(0.3) ? { blockedBy: [`${r.int(count)}`] } : {}),
    // Shared across repositories, so competitors chain from one to the next.
    ...(pickup && r.chance(0.3)
      ? {
          exclusiveTargets: [assignment(r)],
        }
      : {}),
  };
}

function build(r: Random, mode: Mode): State {
  const repos = ["acme/app", "beta/lib", "core/kit"].map((name) =>
    buildRepo(r, name, mode),
  );
  const items = repos.flatMap(({ repo }) => {
    const count = 2 + r.int(3);
    return Array.from({ length: count }, (_, i) =>
      buildItem(r, repo, i, count),
    );
  });
  const overlapWaits = Object.fromEntries(
    items
      .filter(() => r.chance(0.15))
      .map((item) => [
        item.workId,
        {
          sinceMs: T0 - r.int(100_000),
          tier3SinceMs: r.chance(0.5) ? T0 - r.int(100_000) : null,
          promotedMs: null,
        },
      ]),
  );
  return {
    nowMs: T0,
    repos,
    items,
    overlapWaits,
    heldTargets: [],
    turnState: {
      turnIndex: r.int(6),
      repoLaunchCount: { "acme/app": r.int(4), "beta/lib": r.int(4) },
    },
    ...(r.chance(0.1)
      ? {
          hostRanking: {
            enforce: true,
            weights: {
              core: 50,
              tactical: 30,
              peripheral: r.pick([0, 20]),
              "bug-other": 10,
            },
            week: { d0: 0, charges: [] },
            epochs: { startN: {} },
          },
        }
      : {}),
    ...(mode === "global cap" ? { limits: { maxOffers: 1 + r.int(3) } } : {}),
  };
}

/** Apply one random change to `s` and return the event that announces it. */
function step(s: State, r: Random): SourceChangeEvent {
  const item = r.pick(s.items);
  const rp = s.repos.find((x) => x.repo === item.repo) as Repo;
  const { repo } = rp;
  const { workId, itemId } = item;
  const lease = { kind: "lease-changed", repo, workId } as const;
  const tracker = { kind: "tracker-changed", repo, workId, itemId } as const;
  const control = { kind: "control-changed", repo } as const;
  switch (r.int(17)) {
    case 0:
      item.state = r.pick(["ready", "waiting", "done"] as const);
      return tracker;
    case 1:
      item.hold = !item.hold;
      return tracker;
    case 2: {
      const changed = item.footprint ?? footprint(r);
      const others = (rp.inFlight ?? []).filter((x) => x.workId !== workId);
      rp.inFlight =
        others.length < (rp.inFlight ?? []).length
          ? others
          : [
              ...others,
              {
                kind: "pull-request",
                ref: workId,
                workId,
                footprint: changed,
                quiet: false,
              },
            ];
      return {
        kind: "pr-changed",
        repo,
        workId,
        prNumber: 1,
        footprint: changed,
      };
    }
    case 3:
      rp.redBase = !rp.redBase;
      return { kind: "ci-changed", repo, defaultBranch: true };
    case 4:
      item.stopped = !item.stopped;
      return { ...control, targetId: workId };
    case 5: {
      const stableId = item.stableId as string;
      const stopped = rp.stoppedStableIds ?? [];
      rp.stoppedStableIds = stopped.includes(stableId)
        ? stopped.filter((id) => id !== stableId)
        : [...stopped, stableId];
      return { ...control, targetId: stableId };
    }
    case 6:
      rp.stopped = !rp.stopped;
      return control;
    case 7:
      rp.coordinatorGranted = !rp.coordinatorGranted;
      return { kind: "grant-changed", repo };
    case 8:
      rp.unfencedPriorWriters = rp.unfencedPriorWriters?.length ? [] : ["w"];
      return { kind: "fence-changed", repo };
    case 9:
      rp.enrolled = !rp.enrolled;
      return { kind: "policy-changed", repo };
    case 10:
      if (item.activeLease) delete item.activeLease;
      else
        item.activeLease = {
          attempt: 1,
          leaseId: "l",
          expiresAtMs: s.nowMs + 30_000,
        };
      return lease;
    case 11:
      if (item.pendingOffer) delete item.pendingOffer;
      else
        item.pendingOffer = {
          offerId: "o",
          evaluationGeneration: 0,
          evidenceRevision: 1,
          expiresAtMs: s.nowMs + 45_000,
        };
      return lease;
    case 12: {
      const held = s.heldTargets ?? [];
      const others = held.filter((h) => h.holderWorkId !== workId);
      s.heldTargets =
        others.length < held.length
          ? others
          : [
              ...others,
              ...defaultExclusiveTargets(item).map((target) => ({
                target,
                holderWorkId: workId,
              })),
            ];
      return lease;
    }
    case 13:
      // The tracker moved the item to another target: the old link is gone.
      item.exclusiveTargets = r.chance(0.5) ? [] : [assignment(r)];
      return tracker;
    case 14:
      if (s.items.length > 1) s.items = s.items.filter((x) => x !== item);
      return tracker;
    case 15: {
      // A reserved effect holds or releases a target its item does not list.
      const held = s.heldTargets ?? [];
      const others = held.filter((h) => h.holderWorkId !== workId);
      s.heldTargets =
        others.length < held.length
          ? others
          : [...others, { target: assignment(r), holderWorkId: workId }];
      return lease;
    }
    default:
      s.nowMs += 50_000;
      return { kind: "deadline-reached", nowMs: s.nowMs };
  }
}

/** The offer (its members), if any, that covers each work ID. */
function view(s: State): Map<string, string> {
  const covered = new Map(s.items.map((item) => [item.workId, "-"]));
  for (const offer of evaluateEligibility(s).offers) {
    for (const id of offer.memberWorkIds) {
      covered.set(id, offer.memberWorkIds.join("+"));
    }
  }
  return covered;
}

/** The first stale entry of one sequence, or `undefined`. */
function replay(seed: number, mode: Mode): string | undefined {
  const r = random(seed);
  const s = build(r, mode);
  let cache = view(s);
  const events: SourceChangeEvent[] = [];
  for (let i = 0; i < STEPS; i++) {
    const previous = structuredClone(s);
    const event = step(s, r);
    events.push(event);
    const full = view(s);
    const affected = new Set(affectedWorkIds(s, event, previous));
    for (const [id, offer] of full) {
      if (!affected.has(id) && cache.get(id) !== offer) {
        return `${mode}, seed ${seed}: ${id} cached ${cache.get(id)}, full ${offer}, events ${JSON.stringify(events)}`;
      }
    }
    cache = full;
  }
  return undefined;
}

describe("incremental refresh equals full evaluation", () => {
  for (const mode of ["no cap", "repository cap", "global cap"] as const) {
    test(mode, () => {
      const failures: string[] = [];
      for (let seed = 1; seed <= SEQUENCES; seed++) {
        const failure = replay(seed, mode);
        if (failure !== undefined) failures.push(failure);
      }
      expect({ count: failures.length, first: failures[0] }).toEqual({
        count: 0,
        first: undefined,
      });
    }, 30_000);
  }
});
