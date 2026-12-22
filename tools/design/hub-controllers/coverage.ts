/**
 * Reads the reviewed coverage map (design/hub-controllers/coverage.md): one
 * row for each operation and suboperation, and a table of the later batches
 * that build them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tableRows } from "../hub-freeze-checks.ts";

export const COVERAGE_FILE = "design/hub-controllers/coverage.md";

/** One row of the map, as written. */
export interface CoverageRow {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly boundary: string;
  readonly status: string;
  readonly endpoints: readonly string[];
  /** What the endpoints cell holds that is not an endpoint span. */
  readonly endpointIssues: readonly string[];
  readonly owner: string;
  readonly batch: string;
  readonly storage: string;
  readonly cases: string;
  readonly proof: string;
  readonly replay: string;
}

/** A batch of the later implementation work, as the map's batch table lists it. */
export interface Batch {
  readonly id: string;
  readonly issue: string;
  readonly subject: string;
  readonly merged: boolean;
}

export interface Coverage {
  readonly rows: readonly CoverageRow[];
  readonly batches: readonly Batch[];
  /** What the batch table's rows do not spell as its format requires. */
  readonly issues: readonly string[];
}

/** The text of every backtick span in a cell. */
export const ticks = (cell: string): string[] =>
  [...cell.matchAll(/`([^`]+)`/gu)].map((m) => m[1] ?? "");

/** A cell without the backticks around the whole of it. */
export const plain = (cell: string): string =>
  cell.replace(/^`([^`]+)`$/u, "$1").trim();

/** The row key the storage map and this map share. */
export const rowKey = (id: string, name: string): string => `${id} ${name}`;

export interface EndpointCell {
  readonly endpoints: string[];
  /** Unparsed text, an empty span or an unclosed span in the cell. */
  readonly issues: string[];
}

interface CellStep {
  readonly endpoint?: string;
  readonly issues: readonly string[];
  readonly rest: string;
}

function plainTextStep(rest: string): CellStep {
  const end = rest.indexOf("`");
  const text = (end < 0 ? rest : rest.slice(0, end)).trim();
  return {
    issues: [`unparsed endpoint text "${text}"`],
    rest: end < 0 ? "" : rest.slice(end),
  };
}

function trailingText(value: string): { text: string; rest: string } {
  const next = value.search(/[`\s]/u);
  return {
    text: (next < 0 ? value : value.slice(0, next)).trim(),
    rest: next < 0 ? "" : value.slice(next),
  };
}

function spanStep(rest: string): CellStep {
  const end = rest.indexOf("`", 1);
  if (end < 0)
    return {
      issues: [`malformed endpoint span "${rest.trim()}"`],
      rest: "",
    };
  const span = rest.slice(1, end);
  let after = rest.slice(end + 1);
  const issues: string[] = [];
  const empty = span.trim() === "";
  if (empty) issues.push("empty endpoint span");
  if (after.length > 0 && !/^\s/u.test(after)) {
    const trailing = trailingText(after);
    issues.push(`unparsed endpoint text "${trailing.text}"`);
    after = trailing.rest;
  }
  return {
    ...(empty ? {} : { endpoint: span }),
    issues,
    rest: after,
  };
}

/**
 * The endpoints cell: one or more backtick spans, each a whole endpoint,
 * separated by white space. Any other text, empty span or unclosed backtick is
 * reported rather than quietly skipped.
 */
export function parseEndpointCell(cell: string): EndpointCell {
  const endpoints: string[] = [];
  const issues: string[] = [];
  let rest = cell.trim();
  while (rest.length > 0) {
    rest = rest.trimStart();
    if (rest.length === 0) break;
    const step = rest.startsWith("`") ? spanStep(rest) : plainTextStep(rest);
    if (step.endpoint !== undefined) endpoints.push(step.endpoint);
    issues.push(...step.issues);
    rest = step.rest;
  }
  return { endpoints, issues };
}

function toRow(cells: readonly string[]): CoverageRow {
  const at = (i: number): string => cells[i] ?? "";
  const endpointCell = parseEndpointCell(at(5));
  return {
    id: plain(at(0)),
    name: plain(at(1)),
    version: plain(at(2)),
    boundary: plain(at(3)),
    status: plain(at(4)),
    endpoints: endpointCell.endpoints,
    endpointIssues: endpointCell.issues,
    owner: plain(at(6)),
    batch: plain(at(7)),
    storage: plain(at(8)),
    cases: at(9).trim(),
    proof: plain(at(10)),
    replay: plain(at(11)),
  };
}

/** The case ids a row's cell names; none when it says `owed` or `n/a`. */
export const claimedCases = (cell: string): string[] => ticks(cell);

const LINK = /^\[#([1-9]\d*)\]\((https?:\/\/[^)\s]+)\)$/u;
const ISSUE_TARGET = /\/issues\/([1-9]\d*)(?:[?#].*)?$/u;

/** Why a batch row's issue cell is not the `[#N](…/issues/N)` link it must be. */
function issueCellProblem(id: string, cell: string): string | undefined {
  const shown = plain(cell);
  if (!shown.includes("#")) return `batch ${id}: no issue number`;
  const match = LINK.exec(shown);
  if (!match) return `batch ${id}: issue must be a [#N](url) link to its issue`;
  const target = match[2] ?? "";
  if (ISSUE_TARGET.exec(target)?.[1] !== match[1])
    return `batch ${id}: issue link target does not name issue #${match[1]}`;
  return undefined;
}

function toBatches(
  rows: readonly (readonly string[])[],
  issues: string[],
): Batch[] {
  const batches: Batch[] = [];
  rows.forEach((cells, index) => {
    const id = plain(cells[0] ?? "");
    if (id === "") {
      issues.push(`batch table row ${index + 1}: no batch id`);
      return;
    }
    const issue = plain(cells[1] ?? "");
    const subjectCell = plain(cells[2] ?? "");
    const problem = issueCellProblem(id, issue);
    if (problem !== undefined) issues.push(problem);
    if (subjectCell === "") issues.push(`batch ${id}: no subject`);
    const status = plain(cells[3] ?? "");
    if (status !== "merged" && status !== "open")
      issues.push(`batch ${id}: status must be merged or open`);
    batches.push({
      id,
      issue,
      subject: subjectCell,
      merged: status === "merged",
    });
  });
  return batches;
}

export function parseCoverage(text: string): Coverage {
  const issues: string[] = [];
  return {
    rows: tableRows(text, "ID").map(toRow),
    batches: toBatches(tableRows(text, "Batch"), issues),
    issues,
  };
}

export function readCoverage(root: string): Coverage {
  return parseCoverage(readFileSync(join(root, COVERAGE_FILE), "utf8"));
}
