/**
 * Joins the hosted Hub's signatures (from the registry) to the reviewed
 * coverage map and to the evidence behind each row, and names every
 * mismatch: an omitted, extra or duplicate row; a wrong version, listener,
 * direction, route, tool, boundary, status, owner or storage class; an
 * unknown batch or a cutover row without one; and a case, proof or replay
 * the row claims that does not exist, or that exists and is not claimed.
 */
import { agreementIssues } from "./agreement.ts";
import {
  readCoverage,
  claimedCases,
  type Coverage,
  type CoverageRow,
  rowKey,
} from "./coverage.ts";
import { type Evidence, readEvidence } from "./controller-evidence.ts";
import {
  type Endpoint,
  formatEndpoint,
  parseEndpoint,
  readSignatures,
  type Signature,
} from "./signatures.ts";

export const PROOF = {
  lean: "lean: hub-admission",
  owed: "owed",
  notRequired: "not required",
  deferred: "deferred",
  replayed: "replayed",
} as const;

/** What a row must say, from the registry and the evidence. */
export interface Expected {
  readonly owner: string;
  readonly storage: string;
  readonly cases: readonly string[];
  readonly casesCell: string;
  readonly proof: string;
  readonly replay: string;
}

export function expectedFor(s: Signature, ev: Evidence): Expected {
  const risk = ev.riskClass.get(s.opId);
  const cases = ev.cases.get(s.key) ?? [];
  return {
    owner: ev.owners.get(s.opId) ?? "",
    storage: ev.storage.get(s.key) ?? "",
    cases,
    casesCell: casesCell(s, cases),
    proof: proofFor(s, risk, ev),
    replay:
      risk === "D"
        ? PROOF.deferred
        : ev.replayed.has(s.key)
          ? PROOF.replayed
          : PROOF.owed,
  };
}

const WATCH_CASE_EXCEPTION =
  "exception: CLI JSON Lines output; snapshot and changes carry the Hub traffic";

function casesCell(s: Signature, cases: readonly string[]): string {
  if (cases.length > 0) return cases.map((id) => `\`${id}\``).join(", ");
  if (s.opId === "OP-VIEW-06" && s.status === "cutover")
    return WATCH_CASE_EXCEPTION;
  return s.boundary === "hub" && s.status === "cutover" ? "owed" : "n/a";
}

function proofFor(
  s: Signature,
  risk: string | undefined,
  ev: Evidence,
): string {
  if (risk === "D") return PROOF.deferred;
  if (risk === "C") return PROOF.notRequired;
  return ev.lean.has(s.opId) ? PROOF.lean : PROOF.owed;
}

const sameRoute = (a: Endpoint, b: Endpoint): boolean =>
  a.route === b.route && a.mcpTool === b.mcpTool;
const sameEndpoint = (a: Endpoint, b: Endpoint): boolean =>
  sameRoute(a, b) && a.listener === b.listener && a.direction === b.direction;

/** How a row's endpoint list departs from the registry's, one issue per difference. */
export function endpointIssues(
  label: string,
  expected: readonly Endpoint[],
  listed: readonly string[],
): string[] {
  const parsed = listed.map((t) => ({ text: t, endpoint: parseEndpoint(t) }));
  const unreadable = parsed
    .filter((p) => p.endpoint === undefined)
    .map((p) => `${label}: unreadable endpoint "${p.text}"`);
  const actual = parsed.flatMap((p) => (p.endpoint ? [p.endpoint] : []));
  const expectedLeft = [...expected];
  const remaining: Endpoint[] = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const a of actual) {
    const key = formatEndpoint(a);
    if (seen.has(key)) {
      duplicates.push(`${label}: endpoint listed twice: ${key}`);
      continue;
    }
    seen.add(key);
    const at = expectedLeft.findIndex((e) => sameEndpoint(a, e));
    if (at >= 0) expectedLeft.splice(at, 1);
    else remaining.push(a);
  }
  const issues = [...unreadable, ...duplicates];
  for (const e of expectedLeft) {
    const twin = remaining.findIndex((a) => sameRoute(a, e));
    if (twin >= 0) {
      const [a] = remaining.splice(twin, 1);
      if (a !== undefined) issues.push(...departures(label, e, a));
    } else issues.push(`${label}: endpoint missing: ${formatEndpoint(e)}`);
  }
  for (const a of remaining)
    issues.push(
      `${label}: endpoint the registry does not give: ${formatEndpoint(a)}`,
    );
  return issues;
}

function departures(label: string, e: Endpoint, a: Endpoint): string[] {
  const out: string[] = [];
  if (e.listener !== a.listener)
    out.push(
      `${label}: wrong listener: the registry serves ${formatEndpoint(e)}, the map says ${a.listener}`,
    );
  if (e.direction !== a.direction)
    out.push(
      `${label}: wrong direction: the registry serves ${formatEndpoint(e)}, the map says ${a.direction}`,
    );
  return out;
}

function mismatch(
  label: string,
  what: string,
  expected: string,
  said: string,
): string[] {
  return expected === said
    ? []
    : [
        `${label}: wrong ${what}: expected ${expected || "(none)"}, the map says ${said || "(none)"}`,
      ];
}

function rowFacts(s: Signature, row: CoverageRow, ex: Expected): string[] {
  return [
    ...mismatch(s.label, "version", String(s.version), row.version),
    ...mismatch(s.label, "boundary", s.boundary, row.boundary),
    ...mismatch(s.label, "status", s.status, row.status),
    ...mismatch(s.label, "owner", ex.owner, row.owner),
    ...mismatch(s.label, "storage class", ex.storage, row.storage),
    ...row.endpointIssues.map((issue) => `${s.label}: ${issue}`),
    ...endpointIssues(s.label, s.endpoints, row.endpoints),
  ];
}

function batchIssues(
  s: Signature,
  row: CoverageRow,
  known: ReadonlySet<string>,
): string[] {
  if (s.status === "retired")
    return row.batch === "none"
      ? []
      : [`${s.label}: a retired row has no batch, the map says ${row.batch}`];
  if (row.batch === "none" || row.batch === "")
    return [`${s.label}: a ${s.status} ${s.boundary} row needs a batch`];
  return known.has(row.batch) ? [] : [`${s.label}: unknown batch ${row.batch}`];
}

function caseIssues(
  s: Signature,
  row: CoverageRow,
  ex: Expected,
  ev: Evidence,
): string[] {
  const all = new Set([...ev.cases.values()].flat());
  const claimed = claimedCases(row.cases);
  const phantom = claimed
    .filter((id) => !all.has(id))
    .map((id) => `${s.label}: claims case ${id}, which does not exist`);
  const unclaimed = ex.cases
    .filter((id) => !claimed.includes(id))
    .map(
      (id) => `${s.label}: case ${id} exists, but the row does not claim it`,
    );
  if (phantom.length + unclaimed.length > 0) return [...phantom, ...unclaimed];
  return mismatch(s.label, "cases", ex.casesCell, row.cases);
}

function proofIssues(s: Signature, row: CoverageRow, ex: Expected): string[] {
  if (row.proof === ex.proof) return [];
  if (row.proof === PROOF.lean)
    return [
      `${s.label}: claims proof "${row.proof}", but the Lean model does not cover ${s.opId}`,
    ];
  if (ex.proof === PROOF.lean)
    return [
      `${s.label}: proof "${ex.proof}" exists, but the row does not claim it`,
    ];
  return mismatch(s.label, "proof", ex.proof, row.proof);
}

function replayIssues(s: Signature, row: CoverageRow, ex: Expected): string[] {
  if (row.replay === ex.replay) return [];
  if (
    row.replay !== PROOF.owed &&
    row.replay !== PROOF.deferred &&
    row.replay !== PROOF.replayed
  )
    return [
      `${s.label}: claims replay "${row.replay}", but no replay evidence exists`,
    ];
  if (row.replay === PROOF.replayed && ex.replay !== PROOF.replayed)
    return [
      `${s.label}: claims replay "${row.replay}", but no replay evidence exists`,
    ];
  return mismatch(s.label, "replay", ex.replay, row.replay);
}

function oneRow(
  s: Signature,
  row: CoverageRow,
  ev: Evidence,
  batches: ReadonlySet<string>,
): string[] {
  const ex = expectedFor(s, ev);
  return [
    ...rowFacts(s, row, ex),
    ...batchIssues(s, row, batches),
    ...caseIssues(s, row, ex, ev),
    ...proofIssues(s, row, ex),
    ...replayIssues(s, row, ex),
  ];
}

/** Rows by key, with the keys written twice. */
function indexRows(rows: readonly CoverageRow[]): {
  byKey: Map<string, CoverageRow>;
  duplicates: string[];
} {
  const byKey = new Map<string, CoverageRow>();
  const duplicates: string[] = [];
  for (const row of rows) {
    const key = rowKey(row.id, row.name);
    if (byKey.has(key)) duplicates.push(key);
    byKey.set(key, row);
  }
  return { byKey, duplicates };
}

/** Batches the map lists but no row uses, and rows naming a batch nobody lists. */
function batchTableIssues(coverage: Coverage): string[] {
  const used = new Set(coverage.rows.map((r) => r.batch));
  const ids = coverage.batches.map((b) => b.id);
  const twice = ids
    .filter((id, i) => ids.indexOf(id) !== i)
    .map((id) => `batch ${id}: listed twice`);
  const unused = ids
    .filter((id) => !used.has(id))
    .map((id) => `batch ${id}: no row uses it`);
  return [...twice, ...unused];
}

/** Cases are due when a batch finishes. Partial batches still report their backlog. */
export function owedCaseRows(coverage: Coverage): CoverageRow[] {
  return coverage.rows.filter(
    (row) =>
      row.boundary === "hub" &&
      row.status === "cutover" &&
      row.cases === "owed",
  );
}

function mergedCaseIssues(coverage: Coverage): string[] {
  const merged = new Set(
    coverage.batches.filter((batch) => batch.merged).map((batch) => batch.id),
  );
  return owedCaseRows(coverage)
    .filter((row) => merged.has(row.batch))
    .map(
      (row) =>
        `${rowKey(row.id, row.name)}: merged batch ${row.batch} still owes independent contract cases`,
    );
}

export interface Inventory {
  readonly signatures: readonly Signature[];
  readonly coverage: Coverage;
  readonly evidence: Evidence;
  readonly issues: readonly string[];
}

/** Joins the registry, the coverage map and the evidence under `root`. */
export function readInventory(root: string): Inventory {
  const { signatures, issues: placing } = readSignatures(root);
  const coverage = readCoverage(root);
  const evidence = readEvidence(root, signatures);
  const { byKey, duplicates } = indexRows(coverage.rows);
  const batches = new Set(coverage.batches.map((b) => b.id));
  const issues = [
    ...placing,
    ...coverage.issues,
    ...evidence.issues,
    ...agreementIssues(root, signatures, evidence),
  ];
  for (const s of signatures) {
    const row = byKey.get(s.key);
    if (row) issues.push(...oneRow(s, row, evidence, batches));
    else issues.push(`${s.label}: missing from the map (omission)`);
  }
  const known = new Set(signatures.map((s) => s.key));
  for (const [key, row] of byKey)
    if (!known.has(key))
      issues.push(
        `${row.id} ${row.name}: row names no registry signature (extra row)`,
      );
  for (const key of duplicates) issues.push(`${key}: duplicate row`);
  issues.push(...batchTableIssues(coverage), ...mergedCaseIssues(coverage));
  return { signatures, coverage, evidence, issues };
}

/** What each batch still owes, from the map's rows: cases, proof and replay not yet written. */
export function owedByBatch(
  coverage: Coverage,
): Map<string, { rows: number; cases: number; proof: number; replay: number }> {
  const owed = new Map<
    string,
    { rows: number; cases: number; proof: number; replay: number }
  >();
  for (const row of coverage.rows) {
    const entry = owed.get(row.batch) ?? {
      rows: 0,
      cases: 0,
      proof: 0,
      replay: 0,
    };
    entry.rows += 1;
    if (row.cases === "owed") entry.cases += 1;
    if (row.proof === PROOF.owed) entry.proof += 1;
    if (row.replay === PROOF.owed) entry.replay += 1;
    owed.set(row.batch, entry);
  }
  return owed;
}
