/**
 * The findings a review case names, and the complete reference reading of a
 * source inventory: every finding once, in order, with no page and no
 * interruption. The replay never uses this reading; the judge does.
 */
import type { ReviewCase } from "./review-types.ts";

/** The replay itself is broken, whatever the case says. */
export class ReplayError extends Error {}

export interface Finding {
  kind: "thread" | "review-body" | "summary-comment";
  /** The forge thread, review or comment. */
  source: string;
  /** The finding inside a review body or summary comment; empty for a thread. */
  finding: string;
  revision: number;
}

const THREAD = /^thread ([\w:-]+)@([1-9]\d*)$/;
const THREAD_RUN = /^thread (\d+)\.\.(\d+)@([1-9]\d*)$/;
const SUMMARY =
  /^(review-body|summary-comment) ([\w:-]+)\/([\w:-]+)@([1-9]\d*)$/;

function threadRun(text: string): Finding[] | null {
  const [, first = "", last = "", revision] = THREAD_RUN.exec(text) ?? [];
  const count = Number(last) - Number(first) + 1;
  // A run whose numbers grow a digit would not be in byte order.
  if (!revision || first.length !== last.length || count < 1) return null;
  return Array.from({ length: count }, (_, i) => ({
    kind: "thread",
    source: String(Number(first) + i).padStart(first.length, "0"),
    finding: "",
    revision: Number(revision),
  }));
}

/** The findings one line of a case names, or null when it names none. */
export function parseFindings(text: string): Finding[] | null {
  const thread = THREAD.exec(text);
  if (thread?.[1])
    return [
      {
        kind: "thread",
        source: thread[1],
        finding: "",
        revision: Number(thread[2]),
      },
    ];
  const summary = SUMMARY.exec(text);
  if (summary?.[2] && summary[3])
    return [
      {
        kind: summary[1] === "review-body" ? "review-body" : "summary-comment",
        source: summary[2],
        finding: summary[3],
        revision: Number(summary[4]),
      },
    ];
  return threadRun(text);
}

/** Every finding the lines name. A line that names none is an error, never a shorter list. */
export const expand = (lines: readonly string[]): Finding[] =>
  lines.flatMap((line) => {
    const named = parseFindings(line);
    if (!named) throw new ReplayError(`"${line}" names no finding`);
    return named;
  });

/** One finding in the notation of the cases. */
export function nameOf(f: Finding): string {
  return f.kind === "thread"
    ? `thread ${f.source}@${f.revision}`
    : `${f.kind} ${f.source}/${f.finding}@${f.revision}`;
}

export interface Reading {
  findings: string[];
  /** The offset and count of each page the source may serve. */
  pages: { offset: number; count: number }[];
}

const KIND_ORDER = ["thread", "review-body", "summary-comment"];
const before = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);

export function completeReading(
  lines: readonly string[],
  counts: readonly number[],
): Reading {
  const findings = expand(lines).sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      before(a.source, b.source) ||
      before(a.finding, b.finding),
  );
  let offset = 0;
  const pages = counts.map((count) => {
    const page = { offset, count };
    offset += count;
    return page;
  });
  return { findings: findings.map(nameOf), pages };
}

/** The complete reading of every inventory a case's source holds, by digest. */
export function referenceReadings(c: ReviewCase): Map<string, Reading> {
  let { findings, pages } = c.inventory;
  let digest = c.binding.inventoryDigest;
  const readings = new Map([[digest, completeReading(findings, pages)]]);
  for (const step of c.steps) {
    if (step.do !== "change") continue;
    findings = step.findings ?? findings;
    pages = step.pages ?? pages;
    digest = step.inventoryDigest ?? digest;
    readings.set(digest, completeReading(findings, pages));
  }
  return readings;
}
