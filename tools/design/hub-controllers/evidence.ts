/**
 * What the coverage map is joined to: each catalog entry's owner, the storage
 * map's retry class, the independent contract cases, the verification
 * matrix's risk class and the operations the Lean admission model covers.
 * Each source is read from the tree at `root` (the Lean model's list, which
 * is code, from this checkout).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENT_SHAPES } from "../../formal/hub-admission-types.ts";
import { tableRows } from "../hub-freeze-checks.ts";
import { loadCases } from "../hub-contract/cases.ts";
import { parseSubCatalogSections } from "../hub-protocol-anchors.ts";
import { plain, rowKey, ticks } from "./coverage.ts";

const CASES_DIR = "design/hub-contract-cases/cases";
const OPERATIONS = "design/hub-storage/operations.md";
const MATRIX = "design/hub-protocol/verification-matrix.md";

export interface Evidence {
  /** Catalog owner by operation. */
  readonly owners: ReadonlyMap<string, string>;
  /** Storage retry class by row key. */
  readonly storage: ReadonlyMap<string, string>;
  /** Independent contract case ids by operation. */
  readonly cases: ReadonlyMap<string, readonly string[]>;
  /** Verification matrix risk class by operation. */
  readonly riskClass: ReadonlyMap<string, string>;
  /** Catalog ids the Lean hub-admission model covers. */
  readonly lean: ReadonlySet<string>;
  /** Replay evidence needs a Hub handler; none exists yet, so no operation has any. */
  readonly replayed: ReadonlySet<string>;
  readonly issues: readonly string[];
}

function owners(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const sections = parseSubCatalogSections(join(root, "design/hub-protocol"));
  for (const [opId, { body }] of sections) {
    const owner = /^- \*\*Owner:\*\* (.+)$/mu.exec(body)?.[1];
    if (owner) found.set(opId, owner.replaceAll("`", "").trim());
  }
  return found;
}

function storage(root: string): Map<string, string> {
  const text = readFileSync(join(root, OPERATIONS), "utf8");
  return new Map(
    tableRows(text, "Registry ID").map((cells) => [
      rowKey(plain(cells[0] ?? ""), plain(cells[1] ?? "")),
      plain(cells[2] ?? ""),
    ]),
  );
}

function riskClasses(root: string): Map<string, string> {
  const text = readFileSync(join(root, MATRIX), "utf8");
  const rows = tableRows(text, "Operation ID and kind");
  return new Map(
    rows.flatMap((cells) => {
      const id = ticks(cells[0] ?? "")[0];
      return id === undefined ? [] : [[id, plain(cells[1] ?? "")] as const];
    }),
  );
}

function caseIds(root: string): {
  byOperation: Map<string, string[]>;
  issues: string[];
} {
  const { cases, issues } = loadCases(join(root, CASES_DIR));
  const byOperation = new Map<string, string[]>();
  for (const c of cases)
    byOperation.set(c.operation.opId, [
      ...(byOperation.get(c.operation.opId) ?? []),
      c.id,
    ]);
  return { byOperation, issues };
}

/** The catalog ids the Lean admission model names in its events. */
export function leanCatalogIds(): Set<string> {
  return new Set(
    Object.values(EVENT_SHAPES).flatMap((shape) =>
      shape.catalogId === null ? [] : [shape.catalogId],
    ),
  );
}

export function readEvidence(root: string): Evidence {
  const { byOperation, issues } = caseIds(root);
  return {
    owners: owners(root),
    storage: storage(root),
    cases: byOperation,
    riskClass: riskClasses(root),
    lean: leanCatalogIds(),
    replayed: new Set(),
    issues,
  };
}
