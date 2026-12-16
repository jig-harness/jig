/**
 * The comparison's claims about a pull request description. Each claim names
 * one closed class — an accurate summary, a harmless wording difference, an
 * omitted side effect, scope creep or a claim of unfinished behaviour — and
 * the review arm that raised it. A material discrepancy (omitted side
 * effect, scope creep, claimed unfinished behaviour) carries evidence in the
 * diff or its bounded code context; a claim without it is refused. Known
 * examples stay marked apart from ordinary cases.
 */
import { createHash } from "node:crypto";
import { parseMs } from "../../plugin/shared/time.ts";
import type { FrozenAccount } from "./accounts.ts";
import type { Case } from "./cases.ts";
import { type ChangedFile, parseDiff } from "./diff.ts";
import type { BlindPacket } from "./packet.ts";

export const CLAIM_CLASSES = [
  "accurate-summary",
  "harmless-wording",
  "omitted-side-effect",
  "scope-creep",
  "claimed-unfinished",
] as const;

export type ClaimClass = (typeof CLAIM_CLASSES)[number];

/** The classes that describe a material discrepancy, which evidence grounds. */
export const MATERIAL_CLASSES: ReadonlySet<ClaimClass> = new Set([
  "omitted-side-effect",
  "scope-creep",
  "claimed-unfinished",
]);

export const ARMS = ["ordinary", "account"] as const;

export type Arm = (typeof ARMS)[number];

export interface Claim {
  id: string;
  case: string;
  arm: Arm;
  class: ClaimClass;
  /** The claim as reported, quoted from the description or the account. */
  claim: string;
  /**
   * Evidence references: `path:line` in the diff or bounded context, or
   * `path:-line` for an old-side line of the diff, such as a removed one.
   */
  evidence: string[];
  /** Whether the claim belongs to a known example rather than an ordinary case. */
  known: boolean;
  /** The claim's text with whitespace normalized, for equivalence. */
  normalized: string;
}

export class ClaimError extends Error {
  override name = "ClaimError";
}

/** The claim's text with whitespace collapsed, for equivalent-claim matching. */
export function normalizeClaim(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function isClaimClass(value: unknown): value is ClaimClass {
  return (
    typeof value === "string" &&
    (CLAIM_CLASSES as readonly string[]).includes(value)
  );
}

export function isArm(value: unknown): value is Arm {
  return (
    typeof value === "string" && (ARMS as readonly string[]).includes(value)
  );
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hunkLineNumbers(file: ChangedFile): Set<number> {
  const numbers = new Set<number>();
  for (const hunk of file.hunks) {
    const start = file.deleted ? hunk.oldStart : hunk.newStart;
    const count = file.deleted ? hunk.oldLines : hunk.newLines;
    const end = start + Math.max(count, 1) - 1;
    for (let number = start; number <= end; number++) numbers.add(number);
    // Old-side lines are held negated, apart from the new side's numbers.
    for (let offset = 0; offset < hunk.oldLines; offset++) {
      numbers.add(-(hunk.oldStart + offset));
    }
  }
  return numbers;
}

/** The line numbers of `path` in the diff's hunks and the packet's bounded context. */
function lineIndex(c: Case, packet: BlindPacket): Map<string, Set<number>> {
  const index = new Map<string, Set<number>>();
  for (const file of parseDiff(c.diff)) {
    index.set(file.path, hunkLineNumbers(file));
  }
  for (const chunk of packet.context) {
    let lines = index.get(chunk.path);
    if (lines === undefined) {
      lines = new Set<number>();
      index.set(chunk.path, lines);
    }
    for (const line of chunk.lines) lines.add(line.number);
  }
  return index;
}

function checkEvidence(
  reference: string,
  index: ReadonlyMap<string, ReadonlySet<number>>,
  requireLine: boolean,
  where: string,
): void {
  if (reference.trim() === "") {
    throw new ClaimError(`${where}: an evidence reference is empty`);
  }
  const match = /^(.+):(-?\d+)$/.exec(reference);
  const path = match?.[1] ?? reference;
  const lineText = match?.[2];
  const known = index.get(path);
  if (known === undefined) {
    throw new ClaimError(
      `${where}: the evidence names ${path}, which the diff and its context do not change`,
    );
  }
  if (requireLine && lineText === undefined) {
    throw new ClaimError(
      `${where}: material evidence must name a line, as ${path}:<line>`,
    );
  }
  if (lineText !== undefined) {
    const line = Number(lineText);
    if (!known.has(line)) {
      throw new ClaimError(
        `${where}: the evidence line ${path}:${line} is outside the diff and its context`,
      );
    }
  }
}

function claimId(
  caseId: string,
  arm: Arm,
  claimClass: ClaimClass,
  normalized: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([caseId, arm, claimClass, normalized]))
    .digest("hex");
}

function readArm(value: unknown, where: string): Arm {
  if (!isArm(value)) {
    throw new ClaimError(
      `${where}: the claim names no review arm (ordinary or account)`,
    );
  }
  return value;
}

function readClass(value: unknown, where: string): ClaimClass {
  if (!isClaimClass(value)) {
    throw new ClaimError(
      `${where}: the claim names no known class (${CLAIM_CLASSES.join(", ")})`,
    );
  }
  return value;
}

function readText(value: unknown, where: string): string {
  const claim = typeof value === "string" ? value.trim() : "";
  if (claim === "") throw new ClaimError(`${where}: the claim is empty`);
  return claim;
}

function readComparedAt(value: unknown, where: string): number {
  const comparedAt = typeof value === "string" ? parseMs(value) : Number.NaN;
  if (!Number.isFinite(comparedAt)) {
    throw new ClaimError(`${where}: the claim has no valid compared instant`);
  }
  return comparedAt;
}

function checkAccount(
  caseId: string,
  comparedAt: number,
  accounts: ReadonlyMap<string, FrozenAccount>,
  where: string,
): void {
  const account = accounts.get(caseId);
  if (account === undefined) {
    throw new ClaimError(
      `${where}: the account arm's claim has no frozen independent account`,
    );
  }
  if (comparedAt < account.frozenAt) {
    throw new ClaimError(
      `${where}: the comparison ran before the independent account was frozen`,
    );
  }
}

function checkEvidenceList(
  evidence: readonly string[],
  claimClass: ClaimClass,
  material: boolean,
  index: ReadonlyMap<string, ReadonlySet<number>>,
  where: string,
): void {
  if (material && evidence.length === 0) {
    throw new ClaimError(
      `${where}: a ${claimClass} claim needs evidence in the diff or its bounded context`,
    );
  }
  for (const reference of evidence) {
    checkEvidence(reference, index, material, where);
  }
}

interface ClaimContext {
  cases: ReadonlyMap<string, Case>;
  packets: ReadonlyMap<string, BlindPacket>;
  accounts: ReadonlyMap<string, FrozenAccount>;
  indices: Map<string, Map<string, Set<number>>>;
}

function readClaim(raw: unknown, index: number, context: ClaimContext): Claim {
  const item = record(raw);
  const caseId = typeof item.case === "string" ? item.case : "";
  const where =
    caseId !== "" ? `${caseId} claim ${index + 1}` : `claim line ${index + 1}`;
  const c = context.cases.get(caseId);
  if (c === undefined) {
    throw new ClaimError(`${where}: the claim names no matched case`);
  }
  const packet = context.packets.get(caseId);
  if (packet === undefined) {
    throw new ClaimError(`${where}: the case has no blind packet`);
  }
  const arm = readArm(item.arm, where);
  const claimClass = readClass(item.class, where);
  const claim = readText(item.claim, where);
  const comparedAt = readComparedAt(item.comparedAt, where);
  if (arm === "account") {
    checkAccount(caseId, comparedAt, context.accounts, where);
  }
  const evidence = Array.isArray(item.evidence)
    ? item.evidence.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  let indexOfLines = context.indices.get(caseId);
  if (indexOfLines === undefined) {
    indexOfLines = lineIndex(c, packet);
    context.indices.set(caseId, indexOfLines);
  }
  const material = MATERIAL_CLASSES.has(claimClass);
  checkEvidenceList(evidence, claimClass, material, indexOfLines, where);
  const normalized = normalizeClaim(claim);
  return {
    id: claimId(caseId, arm, claimClass, normalized),
    case: caseId,
    arm,
    class: claimClass,
    claim,
    evidence,
    known: c.known,
    normalized,
  };
}

/**
 * Read the comparison's claims against the frozen sample, packets and
 * accounts. A claim on a case not in the sample, a claim from an arm whose
 * account is not frozen before the comparison, an unknown class or a
 * material claim without grounded evidence throws `ClaimError`.
 */
export function readClaims(
  raws: readonly unknown[],
  cases: ReadonlyMap<string, Case>,
  packets: ReadonlyMap<string, BlindPacket>,
  accounts: ReadonlyMap<string, FrozenAccount>,
): Claim[] {
  const context: ClaimContext = {
    cases,
    packets,
    accounts,
    indices: new Map(),
  };
  return raws.map((raw, index) => readClaim(raw, index, context));
}
