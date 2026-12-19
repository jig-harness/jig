/**
 * Where the registry, the catalog, the storage map and the verification
 * matrix must agree with one another before the coverage map is joined to
 * them: every signature has an owner, a storage row and a risk class, no
 * source names an operation the registry lacks, and the catalog's kind,
 * scope and retry class equal the registry's.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCases } from "../hub-contract/cases.ts";
import {
  parseCatalogRows,
  parseSubCatalogSections,
} from "../hub-protocol-anchors.ts";
import type { Evidence } from "./controller-evidence.ts";
import type { Signature } from "./signatures.ts";

const CASES_DIR = "design/hub-contract-cases/cases";

const RETRY_LETTER: Readonly<Record<string, string>> = {
  "read-idempotent": "R",
  "state-idempotent": "S",
  "keyed-replay": "K",
  "at-most-once-no-retry": "A",
  "local-one-use-handoff": "L",
};

function missing(s: Signature, ev: Evidence): string[] {
  return [
    ...(ev.owners.has(s.opId)
      ? []
      : [`${s.label}: the catalog gives no owner`]),
    ...(ev.storage.has(s.key)
      ? []
      : [`${s.label}: the storage map has no row`]),
    ...(ev.riskClass.has(s.opId)
      ? []
      : [`${s.label}: the verification matrix gives no risk class`]),
  ];
}

function retryClass(s: Signature, ev: Evidence): string[] {
  const said = ev.storage.get(s.key);
  const letter = RETRY_LETTER[s.idempotencyClass];
  return said === undefined || said === letter
    ? []
    : [
        `${s.label}: the storage map says class ${said}, the registry says ${letter}`,
      ];
}

function unknownOperations(
  root: string,
  signatures: readonly Signature[],
  ev: Evidence,
): string[] {
  const keys = new Set(signatures.map((s) => s.key));
  const ids = new Set(signatures.map((s) => s.opId));
  const catalog = parseCatalogRows(
    readFileSync(join(root, "design/hub-protocol/catalog.md"), "utf8"),
  );
  const owners = parseSubCatalogSections(join(root, "design/hub-protocol"));
  const { cases } = loadCases(join(root, CASES_DIR));
  return [
    ...[...ev.storage.keys()]
      .filter((key) => !keys.has(key))
      .map((key) => `${key}: the storage map names no registry signature`),
    ...[...ev.riskClass.keys()]
      .filter((id) => !ids.has(id))
      .map(
        (id) => `${id}: the verification matrix names no registry operation`,
      ),
    ...[...catalog.keys()]
      .filter((id) => !ids.has(id))
      .map((id) => `${id}: the catalog names no registry operation`),
    ...[...owners.keys()]
      .filter((id) => !ids.has(id))
      .map((id) => `${id}: an owner section names no registry operation`),
    ...[...new Set(cases.map((c) => c.operation.opId))]
      .filter((id) => !ids.has(id))
      .map((id) => `${id}: a contract case names no registry operation`),
  ];
}

function catalogAgrees(
  s: Signature,
  rows: ReturnType<typeof parseCatalogRows>,
): string[] {
  if (s.suboperation) return [];
  const row = rows.get(s.opId);
  if (!row) return [`${s.label}: the catalog has no entry`];
  return [
    ...(row.kind === s.name
      ? []
      : [
          `${s.label}: the catalog says kind ${row.kind}, the registry says ${s.name}`,
        ]),
    ...(row.scope === s.scope
      ? []
      : [
          `${s.label}: the catalog says scope ${row.scope}, the registry says ${s.scope}`,
        ]),
    ...(row.idempotencyClass === s.idempotencyClass
      ? []
      : [
          `${s.label}: the catalog says ${row.idempotencyClass}, the registry says ${s.idempotencyClass}`,
        ]),
  ];
}

export function agreementIssues(
  root: string,
  signatures: readonly Signature[],
  ev: Evidence,
): string[] {
  const catalog = parseCatalogRows(
    readFileSync(join(root, "design/hub-protocol/catalog.md"), "utf8"),
  );
  return [
    ...signatures.flatMap((s) => [
      ...missing(s, ev),
      ...retryClass(s, ev),
      ...catalogAgrees(s, catalog),
    ]),
    ...unknownOperations(root, signatures, ev),
  ];
}
