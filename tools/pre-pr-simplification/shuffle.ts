/**
 * Deterministic, unlabeled grading packets for independent assessment.
 *
 * Simplification findings from both arms are normalized, deduplicated when
 * equivalent, stripped of arm and control-kind labels, and shuffled by a
 * recorded seed. Fresh-reader explanations are paired with the case's
 * independently established facts, with readerKind and controlKind stripped
 * from the grader-facing view.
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
  case: string;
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
  case: string;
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

/** The grader-facing view: strictly omits arm, controlKind and readerKind. */
export interface GraderView {
  seed: number;
  simplifications: SimplificationGradingEntry[];
  comprehensions: ComprehensionGradingEntry[];
}

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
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
    const key = [
      f.case,
      normalizeText(f.burden),
      normalizeText(f.alternative),
    ].join("\0");
    const id = `simp-${digestOf([key])}`;
    const existing = grouped.get(id);
    if (existing !== undefined) {
      if (!existing.owner.arms.includes(f.arm)) {
        existing.owner.arms.push(f.arm);
      }
      existing.owner.findingsByArm[f.arm] = f;
      const mergedEvidence = new Set([
        ...existing.entry.evidence,
        ...f.evidence,
      ]);
      existing.entry.evidence = [...mergedEvidence].sort();
      continue;
    }
    const entry: SimplificationGradingEntry = {
      id,
      kind: "simplification",
      case: f.case,
      file: f.file,
      line: f.line,
      burden: f.burden,
      alternative: f.alternative,
      evidence: [...new Set(f.evidence)].sort(),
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
        case: exp.case,
        question: q.key,
        answer: answer.explanation,
        evidence: [...answer.evidence],
        establishedFact: c.establishedFacts[q.key],
        establishedEvidence: [...c.establishedFacts.evidence],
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

/** Strip ownership maps so the independent grader sees no arm, controlKind or readerKind. */
export function graderView(packet: GradingPacket): GraderView {
  return {
    seed: packet.seed,
    simplifications: packet.simplifications,
    comprehensions: packet.comprehensions,
  };
}
