/**
 * The blind reader's input and the review arms' views. A blind packet is
 * built from a whitelist: only the relevant diff and bounded code context,
 * with the case identifier and head to bind it. The description, title,
 * commit messages, issue text, prior reviews, check results and future fixes
 * never enter it, so a changed description cannot change the reader's input.
 * The blind packet's id is a digest of that content alone.
 */
import { createHash } from "node:crypto";
import { Defect } from "../../plugin/shared/errors.ts";
import type { Case } from "./cases.ts";
import { type ChangedFile, parseDiff } from "./diff.ts";

export interface PacketOptions {
  /** Context lines added on each side of a hunk, within the budget. */
  contextLines: number;
  /** The most bytes of code context a packet may carry. */
  contextBytes: number;
}

export const DEFAULT_PACKET_OPTIONS: PacketOptions = {
  contextLines: 10,
  contextBytes: 40_000,
};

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

export interface BlindPacket {
  case: string;
  head: string;
  diff: string;
  context: ContextChunk[];
  /** Changed paths whose context was absent, started past the text or was truncated. */
  missing: string[];
  /** SHA-256 over the packet's content, excluding this field. */
  id: string;
}

export interface IssueView {
  text: string;
  acceptanceCriteria: string[];
}

/** The input an ordinary or account-assisted semantic review receives. */
export interface ReviewView {
  case: string;
  head: string;
  diff: string;
  context: ContextChunk[];
  description: string;
  issue: IssueView;
  /** The frozen independent account; `null` for the ordinary arm. */
  account: string | null;
}

interface LineRange {
  from: number;
  to: number;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.replace(/\r$/, ""));
}

/** `ranges` sorted, with overlapping and adjacent ranges merged. */
function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: LineRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.from <= last.to + 1) {
      last.to = Math.max(last.to, range.to);
    } else {
      merged.push({ from: range.from, to: range.to });
    }
  }
  return merged;
}

/** The changed lines of `file` in the line numbers of the context source. */
function hunkRanges(file: ChangedFile): LineRange[] {
  const ranges: LineRange[] = [];
  for (const hunk of file.hunks) {
    const start = file.deleted ? hunk.oldStart : hunk.newStart;
    const count = file.deleted ? hunk.oldLines : hunk.newLines;
    const end = start + Math.max(count, 1) - 1;
    if (end >= start) ranges.push({ from: start, to: end });
  }
  return ranges;
}

interface ContextResult {
  context: ContextChunk[];
  missing: string[];
}

interface Budget {
  remaining: number;
  exhausted: boolean;
}

function contextRanges(file: ChangedFile, options: PacketOptions): LineRange[] {
  return mergeRanges(
    hunkRanges(file).map((range) => ({
      from: Math.max(1, range.from - options.contextLines),
      to: range.to + options.contextLines,
    })),
  );
}

interface Clipped {
  chunk: ContextChunk | null;
  notes: string[];
}

function clipRange(
  path: string,
  range: LineRange,
  text: readonly string[],
  options: PacketOptions,
  budget: Budget,
): Clipped {
  if (range.from > text.length) {
    return {
      chunk: null,
      notes: [`context: ${path} (hunk starts past the supplied text)`],
    };
  }
  const to = Math.min(range.to, text.length);
  const lines: ContextLine[] = [];
  const notes: string[] = [];
  for (let number = range.from; number <= to; number++) {
    const line = text[number - 1] ?? "";
    const cost = Buffer.byteLength(line, "utf8") + 1;
    if (cost > budget.remaining) {
      notes.push(
        `context: ${path} (truncated at ${options.contextBytes} bytes)`,
      );
      budget.exhausted = true;
      break;
    }
    budget.remaining -= cost;
    lines.push({ number, text: line });
  }
  if (lines.length === 0) return { chunk: null, notes };
  return {
    chunk: {
      path,
      from: lines[0]?.number ?? range.from,
      to: lines.at(-1)?.number ?? range.from,
      lines,
    },
    notes,
  };
}

interface FileContext {
  chunks: ContextChunk[];
  notes: string[];
}

function fileContext(
  path: string,
  ranges: readonly LineRange[],
  source: string,
  options: PacketOptions,
  budget: Budget,
): FileContext {
  const text = splitLines(source);
  if (text.length === 0) {
    return {
      chunks: [],
      notes: [`context: ${path} (the supplied text is empty)`],
    };
  }
  if (budget.exhausted) {
    return {
      chunks: [],
      notes: [`context: ${path} (budget exhausted)`],
    };
  }
  const chunks: ContextChunk[] = [];
  const notes: string[] = [];
  for (const range of ranges) {
    const clipped = clipRange(path, range, text, options, budget);
    if (clipped.chunk !== null) chunks.push(clipped.chunk);
    notes.push(...clipped.notes);
    if (budget.exhausted) break;
  }
  return { chunks, notes };
}

function boundedContext(
  c: Case,
  files: readonly ChangedFile[],
  options: PacketOptions,
): ContextResult {
  const byPath = new Map<string, string>();
  for (const source of c.context) {
    if (!byPath.has(source.path)) byPath.set(source.path, source.text);
  }
  const context: ContextChunk[] = [];
  const missing: string[] = [];
  const budget: Budget = { remaining: options.contextBytes, exhausted: false };
  for (const file of files) {
    const ranges = contextRanges(file, options);
    const source = byPath.get(file.path);
    if (source === undefined) {
      missing.push(`context: ${file.path} (not supplied)`);
      continue;
    }
    const result = fileContext(file.path, ranges, source, options, budget);
    context.push(...result.chunks);
    missing.push(...result.notes);
  }
  return { context, missing };
}

function packetDigest(content: Omit<BlindPacket, "id">): string {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

/** Build the blind packet for one matched case. */
export function blindPacket(
  c: Case,
  options: PacketOptions = DEFAULT_PACKET_OPTIONS,
): BlindPacket {
  const files = parseDiff(c.diff);
  const { context, missing } = boundedContext(c, files, options);
  const content = {
    case: c.id,
    head: c.head,
    diff: c.diff,
    context,
    missing,
  };
  return { ...content, id: packetDigest(content) };
}

/** The packet as one plain-text input for the blind reader. */
export function packetText(packet: BlindPacket): string {
  const lines = [
    `Case ${packet.case} at ${packet.head}`,
    "",
    packet.diff.trimEnd(),
    "",
  ];
  for (const chunk of packet.context) {
    lines.push(`--- context: ${chunk.path} lines ${chunk.from} to ${chunk.to}`);
    for (const line of chunk.lines) lines.push(`${line.number}: ${line.text}`);
    lines.push("");
  }
  for (const note of packet.missing) lines.push(`missing ${note}`);
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * The review arm's view of a case: the same diff and bounded context, the
 * description in effect at the matched head and time, and the issue with its
 * acceptance criteria. The account arm adds the frozen independent account;
 * the ordinary arm passes no account. Prior reviews, check results, titles,
 * commit messages and future fixes are never included.
 */
export function reviewView(
  c: Case,
  packet: BlindPacket,
  account: string | null,
): ReviewView {
  if (packet.case !== c.id || packet.head !== c.head) {
    throw new Defect("the blind packet belongs to another case or head");
  }
  return {
    case: c.id,
    head: c.head,
    diff: packet.diff,
    context: packet.context,
    description: c.description.text,
    issue: {
      text: c.issue.text,
      acceptanceCriteria: c.issue.acceptanceCriteria,
    },
    account,
  };
}

/** The digest that identifies a frozen independent account. */
export function accountId(packet: BlindPacket, text: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ case: packet.case, packet: packet.id, text }))
    .digest("hex");
}
