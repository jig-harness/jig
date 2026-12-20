/**
 * Whitelisted fresh-reader packets (for both baseline and optional simplified
 * artifacts), ordinary review views, and review-lens simplification views.
 *
 * The fresh-reader packet strictly withholds the author's narrative, prior
 * reviewer conclusions, issue text, control labels, raw case identifiers and
 * ground-truth facts. Its content digest depends solely on the artifact,
 * local explanation and fixed questions.
 *
 * The simplification self-review arm reuses Jig's review-lens contract
 * (`parseLens`, `selectLens`, `lensBrief`) where it fits: challenging
 * concrete complexity as an advisory, comment-only check.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lensBrief } from "../../packages/harness/src/skills/review/lens-brief.ts";
import {
  type Lens,
  parseLens,
} from "../../packages/harness/src/shared/review-lenses/lens-file.ts";
import {
  type LensConfig,
  type LensResult,
  selectLens,
} from "../../packages/harness/src/shared/review-lenses/lens-selection.ts";
import type { ChangedFile } from "../blind-reading/diff.ts";
import {
  type ContextFile,
  type FrozenCase,
  type IssueContext,
  type SimplifiedArtifact,
  extractFileLines,
} from "./cases.ts";

export interface PacketOptions {
  contextLines: number;
  contextBytes: number;
}

export const DEFAULT_PACKET_OPTIONS: PacketOptions = {
  contextLines: 10,
  contextBytes: 40_000,
};

export const COMPREHENSION_QUESTIONS = [
  {
    key: "ownership",
    prompt:
      "Who or what owns the state, resource or boundary touched by this change?",
  },
  {
    key: "criticalStateTransition",
    prompt:
      "What is the critical state transition in this mechanism and what invariant must hold across it?",
  },
  {
    key: "failureRecovery",
    prompt:
      "How does the mechanism recover if a failure or interruption occurs mid-operation?",
  },
] as const;

export type ComprehensionQuestionKey =
  (typeof COMPREHENSION_QUESTIONS)[number]["key"];

export const FRESH_READER_EXCLUDED = [
  "rawCaseId",
  "authorNarrative",
  "priorConclusions",
  "issueText",
  "controlKind",
  "guarantees",
  "establishedFacts",
  "simplificationFindings",
] as const;

export interface ContextLine {
  number: number;
  text: string;
}

export interface ContextChunk {
  path: string;
  from: number;
  to: number;
  lines: ContextLine[];
}

export interface FreshReaderPacket {
  /** Opaque item token so descriptive case IDs cannot leak controlKind. */
  item: string;
  head: string;
  artifact: {
    diff: string;
    context: ContextChunk[];
  };
  localExplanation: ContextFile[];
  questions: readonly { key: ComprehensionQuestionKey; prompt: string }[];
  excluded: readonly string[];
  missing: string[];
  /** SHA-256 digest over item, head, artifact, localExplanation and questions. */
  id: string;
}

export interface CasePackets {
  case: string;
  baseline: FreshReaderPacket;
  simplified: FreshReaderPacket | null;
}

export interface OrdinaryReviewView {
  item: string;
  head: string;
  diff: string;
  context: ContextChunk[];
  localExplanation: ContextFile[];
  missing: string[];
  authorNarrative: string;
  issue: IssueContext;
}

export interface SelfReviewLensView {
  case: string;
  item: string;
  head: string;
  ordinary: OrdinaryReviewView;
  lensId: string;
  lensVersion: number;
  lensSelected: boolean;
  selection: LensResult;
  brief: string | null;
}

export const DEFAULT_LENS_PATH = resolve(
  import.meta.dir,
  "lenses",
  "LENS-001-simplification.md",
);

const EMPTY_LENS_CONFIG: LensConfig = { dir: null, off: [], triggers: {} };

/** Load and validate the experimental simplification lens via Jig's lens contract. */
export function loadStudyLens(lensPath: string = DEFAULT_LENS_PATH): {
  lens: Lens;
  text: string;
} {
  const text = readFileSync(lensPath, "utf8");
  const lens = parseLens(text, lensPath, "repository");
  return { lens, text };
}

interface Span {
  start: number;
  end: number;
}

function sourceSpans(file: ChangedFile, margin: number): Span[] {
  const spans = file.hunks
    .map((hunk) => {
      const origin = file.deleted ? hunk.oldStart : hunk.newStart;
      const count = file.deleted ? hunk.oldLines : hunk.newLines;
      return {
        start: Math.max(1, origin - margin),
        end: origin + Math.max(count, 1) - 1 + margin,
      };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const coalesced: Span[] = [];
  for (const span of spans) {
    const prev = coalesced.at(-1);
    if (prev && span.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      coalesced.push({ ...span });
    }
  }
  return coalesced;
}

function takeChunkLines(
  sourceLines: readonly string[],
  span: Span,
  budget: { remaining: number },
): { lines: ContextLine[]; truncated: boolean } {
  const limit = Math.min(span.end, sourceLines.length);
  const lines: ContextLine[] = [];
  for (let num = span.start; num <= limit; num++) {
    const text = sourceLines[num - 1] ?? "";
    const cost = Buffer.byteLength(text, "utf8") + 1;
    if (cost > budget.remaining) {
      return { lines, truncated: true };
    }
    budget.remaining -= cost;
    lines.push({ number: num, text });
  }
  return { lines, truncated: false };
}

function collectFileContext(
  file: ChangedFile,
  rawText: string | undefined,
  options: PacketOptions,
  budget: { remaining: number },
): { chunks: ContextChunk[]; missing: string[] } {
  if (rawText === undefined) {
    return { chunks: [], missing: [`context: ${file.path} (not supplied)`] };
  }
  const sourceLines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (sourceLines.at(-1) === "") sourceLines.pop();
  if (sourceLines.length === 0) {
    return { chunks: [], missing: [`context: ${file.path} (empty)`] };
  }

  const chunks: ContextChunk[] = [];
  const missing: string[] = [];
  for (const span of sourceSpans(file, options.contextLines)) {
    if (span.start > sourceLines.length) {
      missing.push(`context: ${file.path} (hunk starts past supplied text)`);
      continue;
    }
    const taken = takeChunkLines(sourceLines, span, budget);
    if (taken.lines.length > 0) {
      chunks.push({
        path: file.path,
        from: span.start,
        to: taken.lines.at(-1)?.number ?? span.start,
        lines: taken.lines,
      });
    }
    if (taken.truncated) {
      missing.push(
        `context: ${file.path} (truncated at ${options.contextBytes} bytes)`,
      );
      break;
    }
  }
  return { chunks, missing };
}

function buildArtifactContext(
  files: readonly ChangedFile[],
  contextFiles: readonly ContextFile[],
  options: PacketOptions,
): { context: ContextChunk[]; missing: string[] } {
  const byPath = new Map(contextFiles.map((entry) => [entry.path, entry.text]));
  const budget = { remaining: options.contextBytes };
  const context: ContextChunk[] = [];
  const missing: string[] = [];
  for (const file of files) {
    const collected = collectFileContext(
      file,
      byPath.get(file.path),
      options,
      budget,
    );
    context.push(...collected.chunks);
    missing.push(...collected.missing);
  }
  return { context, missing };
}

function boundLocalExplanations(
  explanations: readonly ContextFile[],
  maxBytes: number,
): { kept: ContextFile[]; missing: string[] } {
  const kept: ContextFile[] = [];
  const missing: string[] = [];
  let remaining = maxBytes;
  for (const item of explanations) {
    const bytes = Buffer.byteLength(item.text, "utf8");
    if (bytes <= remaining) {
      remaining -= bytes;
      kept.push({ path: item.path, text: item.text });
    } else {
      missing.push(
        `localExplanation: ${item.path} (truncated at ${maxBytes} bytes)`,
      );
    }
  }
  return { kept, missing };
}

function buildPacketFromSnapshot(
  opaqueItem: string,
  snapshot: {
    head: string;
    diff: string;
    files: readonly ChangedFile[];
    context: readonly ContextFile[];
    localExplanation: readonly ContextFile[];
  },
  options: PacketOptions,
): FreshReaderPacket {
  const ctx = buildArtifactContext(snapshot.files, snapshot.context, options);
  const exp = boundLocalExplanations(
    snapshot.localExplanation,
    options.contextBytes,
  );
  const body = {
    item: opaqueItem,
    head: snapshot.head,
    artifact: { diff: snapshot.diff, context: ctx.context },
    localExplanation: exp.kept,
    questions: COMPREHENSION_QUESTIONS,
  };
  const id = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return {
    ...body,
    excluded: FRESH_READER_EXCLUDED,
    missing: [...ctx.missing, ...exp.missing],
    id,
  };
}

/** Build the whitelisted baseline fresh-reader packet with a SHA-256 digest. */
export function freshReaderPacket(
  c: FrozenCase,
  options: PacketOptions = DEFAULT_PACKET_OPTIONS,
): FreshReaderPacket {
  return buildPacketFromSnapshot(c.opaqueId, c, options);
}

/** Build the whitelisted simplified fresh-reader packet, when the case provides one. */
export function simplifiedReaderPacket(
  c: FrozenCase,
  options: PacketOptions = DEFAULT_PACKET_OPTIONS,
): FreshReaderPacket | null {
  if (c.simplified === null) return null;
  const simplified: SimplifiedArtifact = c.simplified;
  return buildPacketFromSnapshot(c.opaqueId, simplified, options);
}

/** Build baseline and optional simplified fresh-reader packets for one case. */
export function buildCasePackets(
  c: FrozenCase,
  options: PacketOptions = DEFAULT_PACKET_OPTIONS,
): CasePackets {
  return {
    case: c.id,
    baseline: freshReaderPacket(c, options),
    simplified: simplifiedReaderPacket(c, options),
  };
}

/** Build the ordinary semantic review input (sees narrative and issue, not ground truth). */
export function ordinaryReviewView(
  c: FrozenCase,
  options: PacketOptions = DEFAULT_PACKET_OPTIONS,
): OrdinaryReviewView {
  const ctx = buildArtifactContext(c.files, c.context, options);
  const exp = boundLocalExplanations(c.localExplanation, options.contextBytes);
  return {
    item: c.opaqueId,
    head: c.head,
    diff: c.diff,
    context: ctx.context,
    localExplanation: exp.kept,
    missing: [...ctx.missing, ...exp.missing],
    authorNarrative: c.authorNarrative,
    issue: {
      text: c.issue.text,
      acceptanceCriteria: [...c.issue.acceptanceCriteria],
    },
  };
}

/**
 * Build the advisory pre-PR simplification view using Jig's review-lens
 * contract (`selectLens` + `lensBrief`), using opaque item identifiers.
 */
export function selfReviewLensView(
  c: FrozenCase,
  lens: Lens,
  lensText: string,
  options: PacketOptions = DEFAULT_PACKET_OPTIONS,
): SelfReviewLensView {
  const ordinary = ordinaryReviewView(c, options);
  const paths = c.files.map((f) => f.path);
  const lineMap = extractFileLines(c.diff);
  const selection = selectLens(lens, EMPTY_LENS_CONFIG, false, paths, lineMap);
  const label = `${lens.id}@${lens.version}`;
  const brief = selection.runs
    ? lensBrief({
        label,
        lensText,
        evidence: lens.evidence,
        reviewedRoot: `<frozen-snapshot:${c.head}>`,
        touched: paths,
        instructions: [],
        diff: c.diff,
        completeDiff: `<frozen-diff:${c.opaqueId}>`,
        earlier: null,
      })
    : null;
  return {
    case: c.id,
    item: c.opaqueId,
    head: c.head,
    ordinary,
    lensId: lens.id,
    lensVersion: lens.version,
    lensSelected: selection.runs,
    selection,
    brief,
  };
}
