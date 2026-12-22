/**
 * Frozen pre-PR change cases for the simplification and fresh-reader study.
 * Validates each candidate (including optional simplified artifact snapshots),
 * keeps the four control kinds separate from ordinary changes, records missing
 * or malformed evidence explicitly, and extracts added/removed diff lines for
 * review-lens trigger selection.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../../plugin/shared/guards.ts";
import { parseMs } from "../../plugin/shared/time.ts";
import type { FileLines } from "../../packages/harness/src/shared/review-lenses/diff-lines.ts";
import {
  type ChangedFile,
  DiffError,
  diffSize,
  parseDiff,
  unquote,
} from "../blind-reading/diff.ts";

export const CONTROL_KINDS = [
  "ordinary",
  "redundant-state",
  "avoidable-abstraction",
  "necessary-complexity",
  "style-only",
] as const;

export type ControlKind = (typeof CONTROL_KINDS)[number];

export const POSITIVE_CONTROLS: readonly ControlKind[] = [
  "redundant-state",
  "avoidable-abstraction",
];

export const NEGATIVE_CONTROLS: readonly ControlKind[] = [
  "necessary-complexity",
  "style-only",
];

export type SizeBand = "xs" | "small" | "medium" | "large";

export interface ContextFile {
  path: string;
  text: string;
}

export interface PriorConclusion {
  reviewer: string;
  body: string;
  atMs: number;
}

export interface IssueContext {
  text: string;
  acceptanceCriteria: string[];
}

export interface Guarantees {
  behaviour: string[];
  recovery: string[];
  observability: string[];
  performance: string[];
}

export interface EstablishedFacts {
  ownership: string;
  criticalStateTransition: string;
  failureRecovery: string;
  evidence: string[];
}

/** Optional frozen snapshot of the simplified mechanism for comprehension checks. */
export interface SimplifiedArtifact {
  head: string;
  diff: string;
  files: ChangedFile[];
  context: ContextFile[];
  localExplanation: ContextFile[];
  establishedFacts: EstablishedFacts;
}

export interface FrozenCase {
  id: string;
  /** Deterministic opaque identifier used in reader packets and grader views. */
  opaqueId: string;
  head: string;
  base: string;
  frozenAtMs: number;
  controlKind: ControlKind;
  diff: string;
  files: ChangedFile[];
  size: number;
  band: SizeBand;
  context: ContextFile[];
  localExplanation: ContextFile[];
  authorNarrative: string;
  priorConclusions: PriorConclusion[];
  issue: IssueContext;
  guarantees: Guarantees;
  establishedFacts: EstablishedFacts;
  simplified: SimplifiedArtifact | null;
}

export interface MissingEvidence {
  case: string;
  code: string;
  detail: string;
}

export interface SampleCounts {
  candidates: number;
  included: number;
  excluded: number;
  ordinary: number;
  controls: number;
  byControl: Record<ControlKind, number>;
}

export interface Sample {
  cases: FrozenCase[];
  missing: MissingEvidence[];
  counts: SampleCounts;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseFiniteTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = parseMs(value);
  return Number.isFinite(ms) ? ms : null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((entry) => typeof entry === "string")) return null;
  return value;
}

function nonEmptyStringArray(value: unknown): string[] | null {
  const list = stringArray(value);
  if (list === null) return null;
  return list.every((entry) => entry.trim() !== "") ? list : null;
}

export function sizeBandOf(size: number): SizeBand {
  if (size <= 10) return "xs";
  if (size <= 50) return "small";
  if (size <= 200) return "medium";
  return "large";
}

function isControlKind(value: unknown): value is ControlKind {
  return (
    typeof value === "string" &&
    (CONTROL_KINDS as readonly string[]).includes(value)
  );
}

function parseContextFiles(value: unknown): ContextFile[] | null {
  if (!Array.isArray(value)) return null;
  const out: ContextFile[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isNonEmptyString(item.path) ||
      typeof item.text !== "string"
    ) {
      return null;
    }
    out.push({ path: item.path, text: item.text });
  }
  return out;
}

function parsePriorConclusions(value: unknown): PriorConclusion[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: PriorConclusion[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isNonEmptyString(item.reviewer) ||
      !isNonEmptyString(item.body)
    ) {
      return null;
    }
    const atMs = parseFiniteTimestamp(item.at);
    if (atMs === null) return null;
    out.push({ reviewer: item.reviewer, body: item.body, atMs });
  }
  return out;
}

function parseIssue(value: unknown): IssueContext | null {
  if (!isRecord(value) || !isNonEmptyString(value.text)) return null;
  const criteria = nonEmptyStringArray(value.acceptanceCriteria);
  if (criteria === null) return null;
  return { text: value.text, acceptanceCriteria: criteria };
}

function parseGuarantees(value: unknown): Guarantees | null {
  if (!isRecord(value)) return null;
  const behaviour = nonEmptyStringArray(value.behaviour);
  const recovery = nonEmptyStringArray(value.recovery);
  const observability = nonEmptyStringArray(value.observability);
  const performance = nonEmptyStringArray(value.performance);
  if (
    behaviour === null ||
    recovery === null ||
    observability === null ||
    performance === null
  ) {
    return null;
  }
  return { behaviour, recovery, observability, performance };
}

function parseEstablishedFacts(value: unknown): EstablishedFacts | null {
  if (!isRecord(value)) return null;
  if (
    !isNonEmptyString(value.ownership) ||
    !isNonEmptyString(value.criticalStateTransition) ||
    !isNonEmptyString(value.failureRecovery)
  ) {
    return null;
  }
  const evidence = nonEmptyStringArray(value.evidence);
  if (evidence === null) return null;
  return {
    ownership: value.ownership,
    criticalStateTransition: value.criticalStateTransition,
    failureRecovery: value.failureRecovery,
    evidence,
  };
}

function parseDiffSafe(
  diff: string,
): { files: ChangedFile[] } | { detail: string } {
  try {
    const files = parseDiff(diff);
    return files.length > 0
      ? { files }
      : { detail: "diff contains no changed files" };
  } catch (error) {
    if (!(error instanceof DiffError)) throw error;
    return { detail: error.message };
  }
}

function parseSimplifiedArtifact(
  raw: unknown,
): { value: SimplifiedArtifact | null } | { detail: string } {
  if (raw === undefined || raw === null) return { value: null };
  if (!isRecord(raw) || !isNonEmptyString(raw.head)) {
    return { detail: "simplified artifact requires a non-empty head revision" };
  }
  if (!isNonEmptyString(raw.diff)) {
    return { detail: "simplified artifact diff is empty or missing" };
  }
  const parsed = parseDiffSafe(raw.diff);
  if ("detail" in parsed) {
    return { detail: `simplified artifact diff: ${parsed.detail}` };
  }
  const context = parseContextFiles(raw.context ?? []);
  const localExplanation = parseContextFiles(raw.localExplanation ?? []);
  const establishedFacts = parseEstablishedFacts(raw.establishedFacts);
  if (
    context === null ||
    localExplanation === null ||
    establishedFacts === null
  ) {
    return {
      detail:
        "simplified artifact requires valid context, localExplanation and establishedFacts",
    };
  }
  return {
    value: {
      head: raw.head,
      diff: raw.diff,
      files: parsed.files,
      context,
      localExplanation,
      establishedFacts,
    },
  };
}

type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; missing: MissingEvidence };

function missingOf(
  id: string,
  code: string,
  detail: string,
): ValidationResult<never> {
  return { ok: false, missing: { case: id, code, detail } };
}

function validateHeaderAndDiff(
  raw: Record<string, unknown>,
  id: string,
): ValidationResult<{
  head: string;
  base: string;
  frozenAtMs: number;
  controlKind: ControlKind;
  diff: string;
  files: ChangedFile[];
  authorNarrative: string;
}> {
  if (!isNonEmptyString(raw.head) || !isNonEmptyString(raw.base)) {
    return missingOf(
      id,
      "missing-revision",
      "head and base revisions are required",
    );
  }
  const frozenAtMs = parseFiniteTimestamp(raw.frozenAt);
  if (frozenAtMs === null) {
    return missingOf(
      id,
      "missing-frozen-at",
      "frozenAt must be a valid UTC timestamp",
    );
  }
  if (!isControlKind(raw.controlKind)) {
    return missingOf(
      id,
      "invalid-control-kind",
      `controlKind must be one of ${CONTROL_KINDS.join(", ")}`,
    );
  }
  if (!isNonEmptyString(raw.diff)) {
    return missingOf(id, "missing-diff", "diff text is empty or missing");
  }
  const parsed = parseDiffSafe(raw.diff);
  if ("detail" in parsed) {
    return missingOf(id, "malformed-diff", parsed.detail);
  }
  if (!isNonEmptyString(raw.authorNarrative)) {
    return missingOf(
      id,
      "missing-author-narrative",
      "authorNarrative is required",
    );
  }
  return {
    ok: true,
    value: {
      head: raw.head,
      base: raw.base,
      frozenAtMs,
      controlKind: raw.controlKind,
      diff: raw.diff,
      files: parsed.files,
      authorNarrative: raw.authorNarrative,
    },
  };
}

function validateStructuredEvidence(
  raw: Record<string, unknown>,
  id: string,
): ValidationResult<{
  issue: IssueContext;
  guarantees: Guarantees;
  establishedFacts: EstablishedFacts;
  context: ContextFile[];
  localExplanation: ContextFile[];
  priorConclusions: PriorConclusion[];
  simplified: SimplifiedArtifact | null;
}> {
  const issue = parseIssue(raw.issue);
  if (issue === null) {
    return missingOf(
      id,
      "missing-issue",
      "issue text and acceptanceCriteria required",
    );
  }
  const guarantees = parseGuarantees(raw.guarantees);
  if (guarantees === null) {
    return missingOf(
      id,
      "missing-guarantees",
      "guarantees record is missing or invalid",
    );
  }
  const establishedFacts = parseEstablishedFacts(raw.establishedFacts);
  if (establishedFacts === null) {
    return missingOf(
      id,
      "missing-established-facts",
      "establishedFacts (ownership, criticalStateTransition, failureRecovery, evidence) required",
    );
  }
  const context = parseContextFiles(raw.context ?? []);
  const localExplanation = parseContextFiles(raw.localExplanation ?? []);
  const priorConclusions = parsePriorConclusions(raw.priorConclusions);
  if (
    context === null ||
    localExplanation === null ||
    priorConclusions === null
  ) {
    return missingOf(
      id,
      "malformed-context",
      "context, localExplanation or priorConclusions entry is malformed",
    );
  }
  const simplified = parseSimplifiedArtifact(raw.simplified);
  if ("detail" in simplified) {
    return missingOf(id, "malformed-simplified-artifact", simplified.detail);
  }
  return {
    ok: true,
    value: {
      issue,
      guarantees,
      establishedFacts,
      context,
      localExplanation,
      priorConclusions,
      simplified: simplified.value,
    },
  };
}

function opaqueTokenOf(id: string, head: string): string {
  const hash = createHash("sha256")
    .update(`${id}\0${head}`)
    .digest("hex")
    .slice(0, 12);
  return `item-${hash}`;
}

function validateCase(
  raw: Record<string, unknown>,
  id: string,
): ValidationResult<FrozenCase> {
  const header = validateHeaderAndDiff(raw, id);
  if (!header.ok) return header;
  const details = validateStructuredEvidence(raw, id);
  if (!details.ok) return details;
  const size = diffSize(header.value.files);
  return {
    ok: true,
    value: {
      id,
      opaqueId: opaqueTokenOf(id, header.value.head),
      ...header.value,
      ...details.value,
      size,
      band: sizeBandOf(size),
    },
  };
}

function emptyByControl(): Record<ControlKind, number> {
  return {
    ordinary: 0,
    "redundant-state": 0,
    "avoidable-abstraction": 0,
    "necessary-complexity": 0,
    "style-only": 0,
  };
}

/** Freeze and validate candidate cases, excluding duplicates and missing evidence. */
export function selectSample(raws: readonly unknown[]): Sample {
  const idCounts = new Map<string, number>();
  for (const raw of raws) {
    if (isRecord(raw) && isNonEmptyString(raw.id)) {
      idCounts.set(raw.id, (idCounts.get(raw.id) ?? 0) + 1);
    }
  }
  const cases: FrozenCase[] = [];
  const missing: MissingEvidence[] = [];
  const byControl = emptyByControl();
  raws.forEach((raw, index) => {
    if (!isRecord(raw) || !isNonEmptyString(raw.id)) {
      missing.push({
        case: `row-${index + 1}`,
        code: "missing-id",
        detail: "case entry must be an object with a non-empty id",
      });
      return;
    }
    if ((idCounts.get(raw.id) ?? 0) > 1) {
      missing.push({
        case: raw.id,
        code: "duplicate-case",
        detail: "duplicate case id; all copies excluded",
      });
      return;
    }
    const result = validateCase(raw, raw.id);
    if (!result.ok) {
      missing.push(result.missing);
      return;
    }
    cases.push(result.value);
    byControl[result.value.controlKind] += 1;
  });
  const ordinary = byControl.ordinary;
  return {
    cases,
    missing,
    counts: {
      candidates: raws.length,
      included: cases.length,
      excluded: missing.length,
      ordinary,
      controls: cases.length - ordinary,
      byControl,
    },
  };
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripPrefix(raw: string, prefix: "a/" | "b/"): string | null {
  if (raw === "/dev/null") return null;
  const clean =
    raw.startsWith('"') && raw.endsWith('"')
      ? unquote(raw)
      : raw.replace(/\t$/, "");
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : null;
}

interface LineScanState {
  out: Map<string, FileLines>;
  current: FileLines | null;
  oldPath: string | null;
  oldLine: number;
  newLine: number;
  oldLeft: number;
  newLeft: number;
  inHunk: boolean;
}

function scanDiffHeader(line: string, state: LineScanState): boolean {
  if (line.startsWith("diff --git ")) {
    state.current = null;
    state.oldPath = null;
    state.inHunk = false;
    return true;
  }
  if (!state.inHunk && line.startsWith("--- ")) {
    state.oldPath = stripPrefix(line.slice(4), "a/");
    return true;
  }
  if (!state.inHunk && line.startsWith("+++ ")) {
    const path = stripPrefix(line.slice(4), "b/") ?? state.oldPath;
    if (path !== null) {
      state.current = state.out.get(path) ?? { added: [], removed: [] };
      state.out.set(path, state.current);
    }
    return true;
  }
  const match = HUNK_RE.exec(line);
  if (match && state.current !== null) {
    state.oldLine = Number(match[1]);
    state.oldLeft = Number(match[2] ?? 1);
    state.newLine = Number(match[3]);
    state.newLeft = Number(match[4] ?? 1);
    state.inHunk = state.oldLeft > 0 || state.newLeft > 0;
    return true;
  }
  return false;
}

function scanHunkBody(line: string, state: LineScanState): void {
  if (!state.inHunk || state.current === null) return;
  const prefix = line.charAt(0);
  if (prefix === "+") {
    state.current.added.push({ number: state.newLine++, text: line.slice(1) });
    state.newLeft -= 1;
  } else if (prefix === "-") {
    state.current.removed.push({
      number: state.oldLine++,
      text: line.slice(1),
    });
    state.oldLeft -= 1;
  } else if (prefix === " ") {
    state.oldLine += 1;
    state.newLine += 1;
    state.oldLeft -= 1;
    state.newLeft -= 1;
  } else if (prefix !== "\\") {
    state.inHunk = false;
    return;
  }
  if (state.oldLeft <= 0 && state.newLeft <= 0) {
    state.inHunk = false;
  }
}

/**
 * Extract added and removed line numbers from a unified diff (supporting both
 * `-U0` and diffs with context lines, with or without `diff --git` headers)
 * for Jig's review-lens trigger matcher.
 */
export function extractFileLines(diff: string): Map<string, FileLines> {
  const state: LineScanState = {
    out: new Map(),
    current: null,
    oldPath: null,
    oldLine: 0,
    newLine: 0,
    oldLeft: 0,
    newLeft: 0,
    inHunk: false,
  };
  for (const line of diff.split("\n")) {
    if (!scanDiffHeader(line, state)) {
      scanHunkBody(line, state);
    }
  }
  return state.out;
}
