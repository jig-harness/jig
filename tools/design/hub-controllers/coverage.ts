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
}

export interface Coverage {
  readonly rows: readonly CoverageRow[];
  readonly batches: readonly Batch[];
}

/** The text of every backtick span in a cell. */
export const ticks = (cell: string): string[] =>
  [...cell.matchAll(/`([^`]+)`/gu)].map((m) => m[1] ?? "");

/** A cell without the backticks around the whole of it. */
export const plain = (cell: string): string =>
  cell.replace(/^`([^`]+)`$/u, "$1").trim();

/** The row key the storage map and this map share. */
export const rowKey = (id: string, name: string): string => `${id} ${name}`;

function toRow(cells: readonly string[]): CoverageRow {
  const at = (i: number): string => cells[i] ?? "";
  return {
    id: plain(at(0)),
    name: plain(at(1)),
    version: plain(at(2)),
    boundary: plain(at(3)),
    status: plain(at(4)),
    endpoints: ticks(at(5)),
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

export function parseCoverage(text: string): Coverage {
  return {
    rows: tableRows(text, "ID").map(toRow),
    batches: tableRows(text, "Batch").map((cells) => ({
      id: plain(cells[0] ?? ""),
      issue: plain(cells[1] ?? ""),
      subject: plain(cells[2] ?? ""),
    })),
  };
}

export function readCoverage(root: string): Coverage {
  return parseCoverage(readFileSync(join(root, COVERAGE_FILE), "utf8"));
}
