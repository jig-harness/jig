/**
 * The independent grader's packet: equivalent claims are normalized into one
 * entry, the arm labels are removed, and the entries are shuffled with a
 * recorded seed. The packet keeps no arm and no known-example membership;
 * mapping verdicts back to both arms happens only after grading.
 */
import { createHash } from "node:crypto";
import type { Case } from "./cases.ts";
import type { Arm, Claim, ClaimClass } from "./claims.ts";

/** One claim the grader assesses, with no arm label. */
export interface GradingEntry {
  id: string;
  case: string;
  class: ClaimClass;
  claim: string;
  evidence: string[];
}

/** An arm that raised an equivalent claim, kept outside the grader's packet. */
export interface ClaimOwner {
  case: string;
  arm: Arm;
  class: ClaimClass;
  claim: string;
  normalized: string;
  evidence: string[];
  known: boolean;
}

export interface GradingPacket {
  seed: number;
  entries: GradingEntry[];
  /** Which arms raised each entry, by the entry's id. */
  owners: Map<string, ClaimOwner[]>;
}

export interface GraderPacket {
  seed: number;
  entries: GradingEntry[];
  /** The matched description of each case the entries name, by case. */
  descriptions: Record<string, string>;
}

/**
 * The packet an independent grader reads: the entries, the seed and the
 * descriptions the claims are about, with no arm map.
 */
export function graderPacket(
  packet: GradingPacket,
  cases: ReadonlyMap<string, Case>,
): GraderPacket {
  const named = new Set(packet.entries.map((entry) => entry.case));
  const descriptions = Object.fromEntries(
    [...cases.values()]
      .filter((c) => named.has(c.id))
      .map((c) => [c.id, c.description.text]),
  );
  return { seed: packet.seed, entries: packet.entries, descriptions };
}

/** A deterministic generator, so the same seed shuffles the same way. */
export function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function entryId(
  caseId: string,
  claimClass: ClaimClass,
  normalized: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([caseId, claimClass, normalized]))
    .digest("hex");
}

interface Group {
  id: string;
  case: string;
  class: ClaimClass;
  normalized: string;
  evidence: string[];
  owners: Map<Arm, ClaimOwner>;
}

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  const next = generator(seed);
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const a = result[i];
    const b = result[j];
    if (a !== undefined && b !== undefined) {
      result[i] = b;
      result[j] = a;
    }
  }
  return result;
}

function mergeEvidence(target: string[], source: readonly string[]): void {
  for (const reference of source) {
    if (!target.includes(reference)) target.push(reference);
  }
}

function addOwner(group: Group, claim: Claim): void {
  const existing = group.owners.get(claim.arm);
  if (existing === undefined) {
    group.owners.set(claim.arm, {
      case: claim.case,
      arm: claim.arm,
      class: claim.class,
      claim: claim.claim,
      normalized: claim.normalized,
      evidence: [...claim.evidence],
      known: claim.known,
    });
    return;
  }
  mergeEvidence(existing.evidence, claim.evidence);
}

function groupFor(groups: Map<string, Group>, claim: Claim): void {
  const id = entryId(claim.case, claim.class, claim.normalized);
  let group = groups.get(id);
  if (group === undefined) {
    group = {
      id,
      case: claim.case,
      class: claim.class,
      normalized: claim.normalized,
      evidence: [],
      owners: new Map<Arm, ClaimOwner>(),
    };
    groups.set(id, group);
  }
  mergeEvidence(group.evidence, claim.evidence);
  addOwner(group, claim);
}

/**
 * Build the unlabeled shuffled grading packet from both arms' claims.
 * Equivalent claims (same case, class and normalized text) share one entry,
 * with evidence merged; the owners map keeps which arm raised it.
 */
export function gradingPacket(
  claims: readonly Claim[],
  seed: number,
): GradingPacket {
  const groups = new Map<string, Group>();
  for (const claim of claims) groupFor(groups, claim);
  const ordered = [...groups.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const entries: GradingEntry[] = shuffle(ordered, seed).map((group) => ({
    id: group.id,
    case: group.case,
    class: group.class,
    claim: group.normalized,
    evidence: group.evidence,
  }));
  const owners = new Map<string, ClaimOwner[]>();
  for (const group of groups.values()) {
    owners.set(group.id, [...group.owners.values()]);
  }
  return { seed, entries, owners };
}
