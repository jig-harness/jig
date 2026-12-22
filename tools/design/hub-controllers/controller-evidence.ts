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
import {
  deliveryIssues,
  loadCases,
  loadProtocol,
  maintenanceDuties,
} from "../hub-contract/cases.ts";
import { parseSubCatalogSections } from "../hub-protocol-anchors.ts";
import { isRecord } from "../../../lib/record.ts";
import { plain, rowKey, ticks } from "./coverage.ts";
import type { Signature } from "./signatures.ts";

const CASES_DIR = "design/hub-contract-cases/cases";
const OPERATIONS = "design/hub-storage/operations.md";
const MATRIX = "design/hub-protocol/verification-matrix.md";
const RISK_CLASSES = new Set(["A", "B", "C", "D"]);

export interface Evidence {
  /** Catalog owner by operation. */
  readonly owners: ReadonlyMap<string, string>;
  /** Storage retry class by row key. */
  readonly storage: ReadonlyMap<string, string>;
  /** Independent contract case ids by resolved signature key. */
  readonly cases: ReadonlyMap<string, readonly string[]>;
  /** Verification matrix risk class by operation. */
  readonly riskClass: ReadonlyMap<string, string>;
  /** Catalog ids the Lean hub-admission model covers. */
  readonly lean: ReadonlySet<string>;
  /** Handler replay evidence is pending a reader. */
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

function riskClasses(root: string): {
  map: Map<string, string>;
  issues: string[];
} {
  const text = readFileSync(join(root, MATRIX), "utf8");
  const rows = tableRows(text, "Operation ID and kind");
  const map = new Map<string, string>();
  const issues: string[] = [];
  rows.forEach((cells, index) => {
    const id = ticks(cells[0] ?? "")[0];
    if (id === undefined) {
      issues.push(
        `verification matrix row ${index + 1}: names no operation id`,
      );
      return;
    }
    const risk = plain(cells[1] ?? "");
    if (!RISK_CLASSES.has(risk)) {
      issues.push(
        `${id}: verification matrix risk class ${risk === "" ? "(blank)" : risk} is not A, B, C or D`,
      );
      return;
    }
    if (map.has(id)) {
      issues.push(`${id}: verification matrix lists it twice`);
      return;
    }
    map.set(id, risk);
  });
  return { map, issues };
}

type ResolvedCase =
  | { readonly signature: Signature; readonly issue?: undefined }
  | { readonly signature?: undefined; readonly issue: string };

interface CaseIdentity {
  readonly id: string;
  readonly operation: {
    readonly opId: string;
    readonly kind: string;
    readonly version: number;
    readonly audience: string;
  };
  readonly request: { readonly route?: string; readonly body: unknown };
}

const oneSignature = (list: readonly Signature[]): Signature | undefined =>
  list.length === 1 ? list[0] : undefined;

function matchesKind(
  s: Signature,
  kind: string,
  route: string | undefined,
): boolean {
  if (s.name === kind) return true;
  if (!s.suboperation) return false;
  return (
    s.routeName === kind ||
    (route !== undefined && s.name === `${kind} @ ${route}`)
  );
}

function servesRoute(
  s: Signature,
  route: string | undefined,
  audience: string,
): boolean {
  return s.endpoints.some(
    (e) =>
      e.listener === audience && (route === undefined || e.route === route),
  );
}

function chooseByDetail(
  candidates: readonly Signature[],
  c: CaseIdentity,
): Signature | undefined {
  const { route, body } = c.request;
  if (route !== undefined) {
    const atRoute = oneSignature(
      candidates.filter((s) => servesRoute(s, route, c.operation.audience)),
    );
    if (atRoute !== undefined) return atRoute;
  }
  const bodyKind = isRecord(body) ? body.kind : undefined;
  if (typeof bodyKind !== "string") return undefined;
  return oneSignature(candidates.filter((s) => s.routeName === bodyKind));
}

function chooseOrAmbiguous(
  candidates: readonly Signature[],
  c: CaseIdentity,
  kind: string,
): ResolvedCase {
  const chosen = chooseByDetail(candidates, c);
  if (chosen !== undefined) return { signature: chosen };
  return {
    issue: `${c.id}: ${c.operation.opId} ${kind}: matches more than one registry signature`,
  };
}

/**
 * Whether a case's supplied identity fields agree with a signature: its kind,
 * its audience and the route it names to. A retired signature's route is
 * absent on purpose, so a retired route-absence case names a route no
 * endpoint has.
 */
function identityAgrees(s: Signature, c: CaseIdentity): boolean {
  if (!matchesKind(s, c.operation.kind, c.request.route)) return false;
  if (!s.endpoints.some((e) => e.listener === c.operation.audience))
    return false;
  return (
    c.request.route === undefined ||
    s.boundary === "retired" ||
    servesRoute(s, c.request.route, c.operation.audience)
  );
}

/** The registry signature a contract case names, or why it names none. */
function signatureOfCase(
  signatures: readonly Signature[],
  c: CaseIdentity,
): ResolvedCase {
  const inOperation = signatures.filter(
    (s) => s.opId === c.operation.opId && s.version === c.operation.version,
  );
  if (inOperation.length === 0)
    return { issue: `${c.id}: ${c.operation.opId}: no registry signature` };
  const kind = c.operation.kind;
  const byKind = inOperation.filter((s) => identityAgrees(s, c));
  const chosenKind = oneSignature(byKind);
  if (chosenKind !== undefined) return { signature: chosenKind };
  if (byKind.length > 1) return chooseOrAmbiguous(byKind, c, kind);
  return {
    issue: `${c.id}: ${c.operation.opId} ${kind}: no registry signature matches`,
  };
}

function caseIds(
  root: string,
  signatures: readonly Signature[],
): {
  bySignature: Map<string, string[]>;
  issues: string[];
} {
  const { cases, issues: loadIssues } = loadCases(join(root, CASES_DIR));
  const maintenance = maintenanceDuties(root);
  const protocol = loadProtocol(root);
  const issues = [...loadIssues, ...maintenance.issues];
  const bySignature = new Map<string, string[]>();
  for (const c of cases) {
    const incomplete = deliveryIssues(c, maintenance.duties, protocol);
    if (incomplete.length > 0) {
      issues.push(...incomplete);
      continue;
    }
    const resolved = signatureOfCase(signatures, c);
    if (resolved.signature === undefined) {
      issues.push(resolved.issue);
      continue;
    }
    const key = resolved.signature.key;
    bySignature.set(key, [...(bySignature.get(key) ?? []), c.id]);
  }
  return { bySignature, issues };
}

/** The catalog ids the Lean admission model names in its events. */
export function leanCatalogIds(): Set<string> {
  return new Set(
    Object.values(EVENT_SHAPES).flatMap((shape) =>
      shape.catalogId === null ? [] : [shape.catalogId],
    ),
  );
}

export function readEvidence(
  root: string,
  signatures: readonly Signature[],
): Evidence {
  const { bySignature, issues } = caseIds(root, signatures);
  const risk = riskClasses(root);
  return {
    owners: owners(root),
    storage: storage(root),
    cases: bySignature,
    riskClass: risk.map,
    lean: leanCatalogIds(),
    replayed: new Set(),
    issues: [...issues, ...risk.issues],
  };
}
