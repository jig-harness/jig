// Scope: seeded comparison of incremental refresh with full evaluation. After
// each random event and clock move, every offer and duty that differs from the
// previous state's full evaluation, or that expired on the way, must belong to
// `affectedWorkIds`. A failure prints the mode and seed, which replay it.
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
const HOUR_MS = 3_600_000;
const OFFER_TTL_MS = 60_000;
const DRAIN_MS = 60_000;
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

/** An instant shortly or long after `from`. */
function later(r: Random, from: number): number {
  return from + 1 + r.int(r.chance(0.5) ? 100_000 : 40 * HOUR_MS);
}

function lease(r: Random, from: number) {
  return { attempt: 1, leaseId: "l", expiresAtMs: later(r, from) };
}

function pendingOffer(expiresAtMs: number) {
  return {
    offerId: "o",
    evaluationGeneration: 0,
    evidenceRevision: 1,
    expiresAtMs,
  };
}

function stall(r: Random, from: number) {
  return {
    idleSinceMs: from,
    stalledAfterMs: later(r, from) - from,
    retryAllowed: r.chance(0.5),
  };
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
    ...(r.chance(0.3)
      ? { overlap: { holdTier3: true, maxPerFile: 1 } }
      : r.chance(0.3)
        ? { overlap: { maxPerFile: 3 } }
        : {}),
    ...(r.chance(0.15) ? { redBase: true } : {}),
    ...(r.chance(0.1) ? { hold: true, holdUntilMs: later(r, T0) } : {}),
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
    ...(r.chance(0.1) ? { hold: true, holdUntilMs: later(r, T0) } : {}),
    ...(r.chance(0.1) ? { activeLease: lease(r, T0) } : {}),
    ...(r.chance(0.1) ? { pendingOffer: pendingOffer(later(r, T0)) } : {}),
    ...(pickup && r.chance(0.1) ? { stall: stall(r, T0) } : {}),
    ...(r.chance(0.08) ? { question: "which?" } : {}),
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
  const leased = { kind: "lease-changed", repo, workId } as const;
  const tracker = { kind: "tracker-changed", repo, workId, itemId } as const;
  const control = { kind: "control-changed", repo } as const;
  switch (r.int(22)) {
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
          expiresAtMs: later(r, s.nowMs),
        };
      return leased;
    case 11:
      if (item.pendingOffer) delete item.pendingOffer;
      else item.pendingOffer = pendingOffer(later(r, s.nowMs));
      return leased;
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
      return leased;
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
      return leased;
    }
    case 16:
      item.hold = true;
      item.holdUntilMs = later(r, s.nowMs);
      return tracker;
    case 17:
      rp.hold = true;
      rp.holdUntilMs = later(r, s.nowMs);
      return control;
    case 18:
      if (item.question === undefined) item.question = "which?";
      else delete item.question;
      return tracker;
    case 19:
      if (item.actionKind === "pickup") item.stall = stall(r, s.nowMs);
      return leased;
    case 20:
      rp.redBaseCheckActive = !rp.redBaseCheckActive;
      return { kind: "ci-changed", repo, defaultBranch: true };
    default:
      advance(s, r);
      return { kind: "deadline-reached", nowMs: s.nowMs };
  }
}

/** Every instant at which this state's clock-read values change. */
function boundaries(s: State): number[] {
  const out: (number | undefined)[] = [];
  for (const rp of s.repos) out.push(rp.holdUntilMs);
  for (const item of s.items) {
    out.push(item.holdUntilMs, item.pendingOffer?.expiresAtMs);
    if (item.activeLease) out.push(item.activeLease.expiresAtMs + DRAIN_MS);
    if (item.stall) {
      out.push(item.stall.idleSinceMs + item.stall.stalledAfterMs);
    }
  }
  for (const wait of Object.values(s.overlapWaits ?? {})) {
    out.push(wait.sinceMs + 1_800_000, wait.sinceMs + HOUR_MS);
    if (wait.tier3SinceMs !== null) {
      out.push(wait.tier3SinceMs + 24 * HOUR_MS + 1);
    }
  }
  return out.filter((t): t is number => t !== undefined && t > s.nowMs);
}

/** Move the clock by a small or large step, or exactly onto a boundary. */
function advance(s: State, r: Random): void {
  const edges = boundaries(s);
  if (edges.length > 0 && r.chance(0.4)) s.nowMs = r.pick(edges);
  else if (r.chance(0.5)) s.nowMs += 1 + r.int(1_000);
  else s.nowMs += 1 + r.int(50 * HOUR_MS);
}

/**
 * What the Hub records after an evaluation: overlap waits, some offers as
 * `pendingOffer` on every member, and some duties as delivered.
 */
function commit(s: State, r: Random): void {
  const result = evaluateEligibility(s);
  s.overlapWaits = result.nextWaits;
  for (const offer of result.offers) {
    if (!r.chance(0.3)) continue;
    for (const item of s.items) {
      if (!offer.memberWorkIds.includes(item.workId)) continue;
      item.pendingOffer = {
        ...pendingOffer(offer.expiresAtMs),
        evaluationGeneration: item.evaluationGeneration,
      };
    }
  }
  for (const duty of result.duties) {
    if (!r.chance(0.2)) continue;
    const rp = s.repos.find((x) => x.repo === duty.repo) as Repo;
    const item = s.items.find((x) => x.workId === duty.workId);
    if (duty.dutyKind === "red-base-check") rp.redBaseCheckActive = true;
    else if (item?.question !== undefined) {
      Object.assign(item, { questionAlreadyAsked: true });
    } else if (item?.stall) {
      Object.assign(item, {
        stall: { ...item.stall, noticeAlreadySent: true },
      });
    }
  }
}

/** Offers by covered work ID and duties by duty work ID. */
function view(s: State) {
  const result = evaluateEligibility(s);
  const entries = new Map<string, { id: string; value: string }>();
  for (const { workId } of s.items) {
    entries.set(`offer ${workId}`, { id: workId, value: "-" });
  }
  for (const offer of result.offers) {
    const value = offer.memberWorkIds.join("+");
    for (const id of offer.memberWorkIds) {
      entries.set(`offer ${id}`, { id, value });
    }
  }
  for (const duty of result.duties) {
    const { workId: id, dutyKind: value } = duty;
    entries.set(`duty ${id}`, { id, value });
  }
  return entries;
}

/** Work whose stored offer, or emitted duty, lapsed between the two states. */
function expired(previous: State, s: State): string[] {
  const offers = previous.items.filter((item) => {
    const at = item.pendingOffer?.expiresAtMs;
    // The evaluator reads nothing of a done item.
    if (item.state === "done") return false;
    return at !== undefined && at > previous.nowMs && at <= s.nowMs;
  });
  const duties =
    s.nowMs >= previous.nowMs + OFFER_TTL_MS
      ? evaluateEligibility(previous).duties
      : [];
  return [...offers, ...duties].map((x) => x.workId);
}

/** The first missed refresh of one sequence, or `undefined`. */
function replay(seed: number, mode: Mode): string | undefined {
  const r = random(seed);
  const s = build(r, mode);
  const events: SourceChangeEvent[] = [];
  for (let i = 0; i < STEPS; i++) {
    commit(s, r);
    const previous = structuredClone(s);
    const event = step(s, r);
    // Time also passes while a source event is on its way.
    if (event.kind !== "deadline-reached" && r.chance(0.25)) advance(s, r);
    events.push(event);
    const cache = view(previous);
    const full = view(s);
    const affected = new Set(affectedWorkIds(s, event, previous));
    const missed = expired(previous, s).filter((id) => !affected.has(id));
    for (const key of new Set([...cache.keys(), ...full.keys()])) {
      const [before, after] = [cache.get(key), full.get(key)];
      const id = (after ?? before)?.id as string;
      if (!affected.has(id) && before?.value !== after?.value) missed.push(key);
    }
    if (missed.length > 0) {
      return `${mode}, seed ${seed}: missed ${missed} at ${previous.nowMs}..${s.nowMs}, events ${JSON.stringify(events)}`;
    }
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
