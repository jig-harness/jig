/**
 * Deterministic, unlabeled grading packets for independent assessment.
 *
 * Simplification findings from distinct arms with matching location, burden,
 * alternative and guarantee-check statuses are merged; findings with
 * disagreeing guarantee checks or duplicate findings from the same arm stay
 * separate so no guarantee-dropping shortcut can ever be overwritten.
 *
 * The grader-facing view uses opaque item tokens (`item-...`) and strips
 * raw case IDs, arm labels, controlKind and readerKind. Simplified-variant
 * comprehension checks pair with the simplified artifact's established facts.
 */
import { createHash } from "node:crypto";
import type { FrozenCase, Guarantees } from "./cases.ts";
import type {
  GuaranteeChecks,
  ReaderExplanation,
  ReaderKind,
  ReaderVariant,
  ReviewArm,
  SimplificationFinding,
} from "./findings.ts";
import {
  COMPREHENSION_QUESTIONS,
  type ComprehensionQuestionKey,
} from "./packet.ts";

export interface SimplificationGradingEntry {
  id: string;
  kind: "simplification";
  /** Opaque item token — never the raw case id or controlKind. */
  item: string;
  file: string;
  line: number | null;
  burden: string;
  alternative: string;
  evidence: string[];
  guaranteeChecks: GuaranteeChecks;
  guarantees: Guarantees;
  diffDeltaLines: number | null;
}

export interface SimplificationOwnership {
  id: string;
  case: string;
  arms: ReviewArm[];
  findingsByArm: Partial<Record<ReviewArm, SimplificationFinding>>;
}

export interface ComprehensionGradingEntry {
  id: string;
  kind: "comprehension";
  /** Opaque item token — never the raw case id or controlKind. */
  item: string;
  question: ComprehensionQuestionKey;
  answer: string;
  evidence: string[];
  establishedFact: string;
  establishedEvidence: string[];
}

export interface ComprehensionOwnership {
  id: string;
  case: string;
  question: ComprehensionQuestionKey;
  variant: ReaderVariant;
  readerKind: ReaderKind;
  readerId: string;
}

export interface GradingPacket {
  seed: number;
  simplifications: SimplificationGradingEntry[];
  simplificationOwners: Map<string, SimplificationOwnership>;
  comprehensions: ComprehensionGradingEntry[];
  comprehensionOwners: Map<string, ComprehensionOwnership>;
}

/** The grader-facing view: strictly omits raw case IDs, arm, controlKind and readerKind. */
export interface GraderView {
  seed: number;
  simplifications: SimplificationGradingEntry[];
  comprehensions: ComprehensionGradingEntry[];
}

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function statusSignature(checks: GuaranteeChecks): string {
  return [
    checks.behaviour.status,
    checks.recovery.status,
    checks.observability.status,
    checks.performance.status,
  ].join("|");
}

function digestOf(parts: readonly string[]): string {
  return createHash("sha256")
    .update(parts.join("\0"))
    .digest("hex")
    .slice(0, 16);
}

/** Deterministic PRNG (mulberry32) so shuffle order is replayable. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  const rand = mulberry32(seed);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const current = copy[i];
    const swap = copy[j];
    if (current !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = current;
    }
  }
  return copy;
}

function allocateGroupId(
  baseKey: string,
  arm: ReviewArm,
  grouped: ReadonlyMap<
    string,
    { entry: SimplificationGradingEntry; owner: SimplificationOwnership }
  >,
): string {
  for (let slot = 0; ; slot++) {
    const id =
      slot === 0
        ? `simp-${digestOf([baseKey])}`
        : `simp-${digestOf([baseKey, `dup-${slot}`])}`;
    const existing = grouped.get(id);
    if (
      existing === undefined ||
      existing.owner.findingsByArm[arm] === undefined
    ) {
      return id;
    }
  }
}

function buildSimplificationEntries(
  findings: readonly SimplificationFinding[],
  cases: ReadonlyMap<string, FrozenCase>,
  seed: number,
): {
  entries: SimplificationGradingEntry[];
  owners: Map<string, SimplificationOwnership>;
} {
  const grouped = new Map<
    string,
    {
      entry: SimplificationGradingEntry;
      owner: SimplificationOwnership;
    }
  >();

  for (const f of findings) {
    const c = cases.get(f.case);
    if (c === undefined) continue;
    const baseKey = [
      f.case,
      f.file,
      String(f.line ?? ""),
      normalizeText(f.burden),
      normalizeText(f.alternative),
      statusSignature(f.guaranteeChecks),
    ].join("\0");
    const id = allocateGroupId(baseKey, f.arm, grouped);
    const existing = grouped.get(id);
    if (existing !== undefined) {
      existing.owner.arms.push(f.arm);
      existing.owner.findingsByArm[f.arm] = f;
      existing.entry.evidence = [
        ...new Set([...existing.entry.evidence, ...f.evidence]),
      ].sort((a, b) => a.localeCompare(b));
      continue;
    }
    const entry: SimplificationGradingEntry = {
      id,
      kind: "simplification",
      item: c.opaqueId,
      file: f.file,
      line: f.line,
      burden: f.burden,
      alternative: f.alternative,
      evidence: [...new Set(f.evidence)].sort((a, b) => a.localeCompare(b)),
      guaranteeChecks: f.guaranteeChecks,
      guarantees: c.guarantees,
      diffDeltaLines: f.diffDeltaLines,
    };
    const owner: SimplificationOwnership = {
      id,
      case: f.case,
      arms: [f.arm],
      findingsByArm: { [f.arm]: f },
    };
    grouped.set(id, { entry, owner });
  }

  const ordered = [...grouped.values()].sort((a, b) =>
    a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0,
  );
  const shuffled = shuffleWithSeed(
    ordered.map((item) => item.entry),
    seed,
  );
  const owners = new Map(ordered.map((item) => [item.owner.id, item.owner]));
  return { entries: shuffled, owners };
}

function buildComprehensionEntries(
  explanations: readonly ReaderExplanation[],
  cases: ReadonlyMap<string, FrozenCase>,
  seed: number,
): {
  entries: ComprehensionGradingEntry[];
  owners: Map<string, ComprehensionOwnership>;
} {
  const entries: ComprehensionGradingEntry[] = [];
  const owners = new Map<string, ComprehensionOwnership>();

  for (const exp of explanations) {
    const c = cases.get(exp.case);
    if (c === undefined) continue;
    const facts =
      exp.variant === "simplified"
        ? c.simplified?.establishedFacts
        : c.establishedFacts;
    if (facts === undefined) continue;
    for (const q of COMPREHENSION_QUESTIONS) {
      const answer = exp.answers[q.key];
      const id = `comp-${digestOf([
        exp.case,
        exp.variant,
        exp.readerKind,
        exp.readerId,
        q.key,
        normalizeText(answer.explanation),
      ])}`;
      if (owners.has(id)) continue;
      entries.push({
        id,
        kind: "comprehension",
        item: c.opaqueId,
        question: q.key,
        answer: answer.explanation,
        evidence: [...answer.evidence],
        establishedFact: facts[q.key],
        establishedEvidence: [...facts.evidence],
      });
      owners.set(id, {
        id,
        case: exp.case,
        question: q.key,
        variant: exp.variant,
        readerKind: exp.readerKind,
        readerId: exp.readerId,
      });
    }
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { entries: shuffleWithSeed(entries, seed + 17), owners };
}

/** Build the full grading packet (including hidden ownership maps for post-grading attribution). */
export function buildGradingPacket(
  findings: readonly SimplificationFinding[],
  explanations: readonly ReaderExplanation[],
  cases: ReadonlyMap<string, FrozenCase>,
  seed = 1,
): GradingPacket {
  const simp = buildSimplificationEntries(findings, cases, seed);
  const comp = buildComprehensionEntries(explanations, cases, seed);
  return {
    seed,
    simplifications: simp.entries,
    simplificationOwners: simp.owners,
    comprehensions: comp.entries,
    comprehensionOwners: comp.owners,
  };
}

/** Strip ownership maps so the independent grader sees no raw case IDs, arm, controlKind or readerKind. */
export function graderView(packet: GradingPacket): GraderView {
  return {
    seed: packet.seed,
    simplifications: packet.simplifications,
    comprehensions: packet.comprehensions,
  };
}
