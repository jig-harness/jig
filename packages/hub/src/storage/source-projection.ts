// Scope: fold one recorded observation into the item it describes. A fact
// family keeps the revision that decided it; a trusted value yields only to a
// newer trusted one, and a connector fills what no trusted read has settled.
import type { ForgeObservation } from "@jig/protocol/contract";
import { compactApprovalReceipt } from "./approval-receipt.ts";
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { reconcileDisputes } from "./connector-disputes.ts";
import { canonicalJson } from "./records.ts";
import { decidingRevision, latestEvent } from "./source-events.ts";
import {
  APPROVAL_FAMILY,
  type Cell,
  CHECKS_FAMILY,
  type FactColumn,
  type FactColumns,
  type FactFamily,
  forgeFacts,
  type FactSource,
  HISTORY_FAMILY,
  type ItemFacet,
  presenceOf,
  REPOSITORY_FAMILY,
  trackerFactFamilies,
} from "./source-facts.ts";
import { keepRepository } from "./measurement/boundary.ts";
import { itemMoved } from "./measurement/item-moved.ts";
import { commitOf, headChecks } from "./source-checks.ts";
import { foldHistory, foldLanded } from "./source-history.ts";
import { replaceAssertions } from "./source-links.ts";
import type {
  FamilyRevision,
  SourceItemRef,
  SourceTarget,
  SourceTrust,
} from "./source-model.ts";
import type { RecordedObservation } from "./source.ts";
import { emptyRow, type ItemRow, readRow, writeRow } from "./source-row.ts";

/** What a fence-bound trusted read carries beside its answers. */
interface ReadBinding {
  /** Null leaves an issue unbound. */
  readonly repositoryId: string | null;
  /** When the first thing the read rests on expires. */
  readonly evidenceExpiresAtMs?: number;
}

interface Decided {
  readonly trust: SourceTrust;
  readonly revision: number;
}

/** The fact families a judgment about merging a pull rests on. */
const READINESS_FAMILIES = [
  "comparison",
  "state",
  "isDraft",
  "unresolvedThreadCount",
  "mergeableState",
  "pullLabels",
  CHECKS_FAMILY,
  APPROVAL_FAMILY,
];

/** A change to any of these can change whether a pull may merge. */
const READINESS_COLUMNS = [
  "source_state",
  "draft",
  "unresolved",
  "mergeable_state",
  "ci_status",
  "head_sha",
  "base_sha",
  "approval_base_ref",
  "approval_coverage",
  "forge_decision",
] as const satisfies readonly FactColumn[];

const APPROVAL_COLUMNS = [
  "approval_base_ref",
  "approval_rev",
  "approval_observed_ms",
  "approval_expires",
  "approval_coverage",
  "forge_decision",
] as const satisfies readonly FactColumn[];

function cell(value: unknown): Cell {
  if (typeof value === "boolean") return Number(value);
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function supersedes(next: Decided, prior: Decided | undefined): boolean {
  if (!prior) return true;
  return next.trust === prior.trust
    ? next.revision > prior.revision
    : next.trust === "trusted";
}

/** Whether what the source left out still holds beside what it reported. */
function keepsOmitted(row: ItemRow, facts: FactFamily, next: Decided): boolean {
  if (row.families[facts.family]?.trust !== next.trust) return false;
  const anchor = facts.fields.find(({ column }) => column === facts.anchor);
  return (
    facts.anchor === undefined ||
    anchor?.value === undefined ||
    row.columns[facts.anchor] === cell(anchor.value)
  );
}

export function mergeFamily(
  row: ItemRow,
  facts: FactFamily,
  next: Decided,
): boolean {
  if (!supersedes(next, row.families[facts.family])) return false;
  const keep = keepsOmitted(row, facts, next);
  for (const { field, column, value } of facts.fields) {
    if (value === undefined && keep) continue;
    if (column) row.columns[column] = cell(value);
    const presence = presenceOf(value);
    if (presence === "absent") delete row.presence[field];
    else row.presence[field] = presence;
  }
  row.families[facts.family] = { ...next, coverage: facts.coverage };
  return true;
}

/** Families another read or the binding decides, never the item's own read. */
const DECIDED_ELSEWHERE: readonly string[] = [
  CHECKS_FAMILY,
  APPROVAL_FAMILY,
  REPOSITORY_FAMILY,
];

/** A confirmed read that missed something may have missed what it left out, so
 * such a fact keeps its last value and is no longer shown as confirmed whole. */
function doubtOmitted(
  row: ItemRow,
  stated: readonly FactFamily[],
  { trust, coverage }: Pick<FactSource, "trust" | "coverage">,
) {
  if (trust !== "trusted" || coverage === "complete") return;
  const settled = [...DECIDED_ELSEWHERE, ...stated.map(({ family }) => family)];
  for (const [name, family] of Object.entries(row.families))
    if (family.trust === "trusted" && !settled.includes(name))
      row.families[name] = { ...family, coverage: "unknown" };
}

export function forgetFamily(
  row: ItemRow,
  family: string,
  columns: readonly FactColumn[],
) {
  for (const column of columns) row.columns[column] = null;
  delete row.families[family];
  delete row.presence[family];
}

export function replaceFacet(
  tx: Queries,
  { partition, item }: SourceItemRef,
  name: ItemFacet,
  values: readonly string[],
) {
  const kept = JSON.stringify(values);
  tx.run(sql`DELETE FROM item_facet WHERE p=${partition} AND item=${item} AND facet=${name}
    AND value_text NOT IN (SELECT value FROM json_each(${kept}))`);
  for (const value of new Set(values))
    tx.run(sql`INSERT INTO item_facet (p,item,facet,value_text)
      VALUES (${partition},${item},${name},${value}) ON CONFLICT DO NOTHING`);
}

/** Facets and edges of the families this observation decided. A list it states
 * is whole, whatever else the read missed; one it leaves out is not decided. */
function writeMembers(
  tx: Queries,
  row: ItemRow,
  families: readonly FactFamily[],
  recorded: RecordedObservation,
) {
  const { sourceRevision, observedAtMs } = recorded.input.observation;
  for (const { family, facet, blockedBy } of families) {
    if (facet) replaceFacet(tx, row, facet.name, facet.values);
    if (blockedBy)
      replaceAssertions(
        tx,
        {
          partition: row.partition,
          item: row.item,
          sourceRevision,
          observedAtMs,
        },
        [
          {
            producer: "observation",
            scope: row.partition,
            factFamily: family,
            relation: "blocked-by",
            peers: blockedBy,
          },
        ],
      );
  }
}

function sameComparison(columns: FactColumns, o: ForgeObservation): boolean {
  return columns.head_sha === o.headSha && columns.base_sha === o.baseSha;
}

/** An approval belongs to one head and base, and to nothing after a move. */
function mergePull(
  row: ItemRow,
  families: readonly FactFamily[],
  next: Decided,
  o: ForgeObservation,
): readonly FactFamily[] {
  const same = sameComparison(row.columns, o);
  const merged = families.filter(
    (facts) =>
      facts.family !== APPROVAL_FAMILY && mergeFamily(row, facts, next),
  );
  const current = sameComparison(row.columns, o);
  if (current && !same) forgetFamily(row, APPROVAL_FAMILY, APPROVAL_COLUMNS);
  const approval = families.find(({ family }) => family === APPROVAL_FAMILY);
  // An unconfirmed claim about another comparison retires the cached judgment
  // and leaves the confirmed facts alone. So does a confirmed read that says
  // nothing of a live approval: what it left out may no longer hold.
  const silent = next.trust === "trusted" && !approval;
  if (!current || (silent && row.columns.approval_expires !== null))
    retireJudgment(row.columns);
  return approval && current && mergeFamily(row, approval, next)
    ? [...merged, approval]
    : merged;
}

function retireJudgment(columns: FactColumns) {
  columns.readiness_expires = null;
  columns.approval_expires = null;
}

function judgmentRetired(before: FactColumns, after: FactColumns): boolean {
  return (
    before.readiness_expires !== after.readiness_expires ||
    before.approval_expires !== after.approval_expires
  );
}

function sameDecision(
  prior: FamilyRevision | undefined,
  next: FamilyRevision,
): boolean {
  return (
    prior?.revision === next.revision &&
    prior.trust === next.trust &&
    prior.coverage === next.coverage
  );
}

/** Copy the head's check state onto a pull, unless it already shows it. */
function mergeChecks(tx: Queries, row: ItemRow): boolean {
  const { head_sha: head, ci_status: shown } = row.columns;
  const checks =
    typeof head === "string" ? headChecks(tx, row.partition, head) : undefined;
  const prior = row.families[CHECKS_FAMILY];
  if (!checks) {
    if (!prior) return false;
    forgetFamily(row, CHECKS_FAMILY, ["ci_status"]);
    return true;
  }
  if (shown === checks.status && sameDecision(prior, checks.decided))
    return false;
  row.columns.ci_status = checks.status;
  row.families[CHECKS_FAMILY] = checks.decided;
  row.presence[CHECKS_FAMILY] = checks.status === null ? "empty" : "value";
  return true;
}

/** What a cached judgment rests on: the facts, and how far each is confirmed. */
function readinessBasis({ columns, families }: ItemRow): string {
  return canonicalJson([
    ...READINESS_COLUMNS.map((name) => columns[name]),
    ...READINESS_FAMILIES.map((name) => {
      const family = families[name];
      return family ? [family.trust, family.coverage] : null;
    }),
  ]);
}

/** Whether the decided label set is another one than the row keeps. */
function labelsMoved(
  tx: Queries,
  { partition, item }: SourceItemRef,
  decided: readonly FactFamily[],
): boolean {
  const labels = decided.find(({ facet }) => facet?.name === "pull-label");
  if (!labels?.facet) return false;
  const next = new Set(labels.facet.values);
  const kept = tx.all<{ value_text: string }>(
    sql`SELECT value_text FROM item_facet
      WHERE p=${partition} AND item=${item} AND facet='pull-label'`,
  );
  return (
    kept.length !== next.size ||
    kept.some(({ value_text }) => !next.has(value_text))
  );
}

/** An unconfirmed claim observed no later than a confirmed deletion cannot
 * bring the item back. */
function claimsDeletedItem(
  tx: Queries,
  { partition, target, input }: RecordedObservation,
): boolean {
  const deletion = latestEvent(tx, partition, "inventory-deletion", target);
  return !!deletion && input.observation.observedAtMs <= deletion.occurredAtMs;
}

/** Whether the confirmed approval evidence differs in any part from the last,
 * also in what no column shows, such as a requirement or a second review. */
function approvalChanged(
  tx: Queries,
  { partition, target, input }: RecordedObservation,
): boolean {
  if (input.kind !== "forge" || input.trust !== "trusted") return false;
  if (!input.observation.approvalEvidence) return false;
  const [latest, prior] = tx.all<{ body: string }>(
    sql`SELECT body FROM event_record
      WHERE p=${partition} AND family='approval' AND entity=${`trusted:${target}`}
      ORDER BY revision DESC LIMIT 2`,
  );
  return (
    !!latest &&
    (!prior ||
      compactApprovalReceipt(latest.body) !==
        compactApprovalReceipt(prior.body))
  );
}

/** Fold the families one observation reported, and return those it decided. */
function mergeObservation(
  tx: Queries,
  row: ItemRow,
  recorded: RecordedObservation,
  binding: ReadBinding | undefined,
): readonly FactFamily[] {
  const { input } = recorded;
  const { trust, coverage } = input;
  const next: Decided = { trust, revision: input.observation.sourceRevision };
  const disputed = reconcileDisputes(tx, recorded, foldHistory(tx, recorded));
  const source: FactSource = {
    trust,
    coverage,
    disputed,
    ...(binding?.evidenceExpiresAtMs === undefined
      ? {}
      : { evidenceExpiresAtMs: binding.evidenceExpiresAtMs }),
  };
  if (input.kind === "tracker") {
    if (binding) bindRepository(row, next, binding);
    const stated = trackerFactFamilies(input.observation, source);
    doubtOmitted(row, stated, source);
    return stated.filter((facts) => mergeFamily(row, facts, next));
  }
  if (input.kind === "ci") return [];
  foldLanded(tx, recorded);
  if (approvalChanged(tx, recorded)) row.columns.readiness_expires = null;
  const stated = forgeFacts(input.observation, source);
  doubtOmitted(row, stated, source);
  const merged = mergePull(row, stated, next, input.observation);
  mergeChecks(tx, row);
  return merged;
}

function bindRepository(row: ItemRow, next: Decided, binding: ReadBinding) {
  row.columns.repo = binding.repositoryId;
  if (binding.repositoryId === null) delete row.families[REPOSITORY_FAMILY];
  else row.families[REPOSITORY_FAMILY] = { ...next, coverage: "complete" };
}

/** Fold an observation, and end the cached judgment if its basis moved. */
function foldItem(
  tx: Queries,
  row: ItemRow,
  recorded: RecordedObservation,
  binding: ReadBinding | undefined,
): readonly FactFamily[] {
  const basis = readinessBasis(row);
  const decided = mergeObservation(tx, row, recorded, binding);
  if (basis !== readinessBasis(row) || labelsMoved(tx, row, decided))
    row.columns.readiness_expires = null;
  return decided;
}

/** Give an issue its repository before its history is read, which is counted
 * for that repository. The kept history follows it. `previous` is the one its
 * row held, undefined when it had no row. */
function rebind(
  tx: Queries,
  { columns, ...row }: ItemRow,
  { partition, input }: RecordedObservation,
  { repositoryId }: ReadBinding,
  previous: unknown,
) {
  if (input.kind !== "tracker" || previous === repositoryId) return;
  const state = columns.source_state ?? input.observation.state;
  const bound = {
    ...row,
    columns: { ...columns, repo: repositoryId, source_state: state },
  };
  if (repositoryId === null) keepRepository(tx, partition, row.item);
  writeRow(tx, bound, decidingRevision(tx, partition));
  itemMoved(tx, bound, previous, input.observation.observedAtMs);
}

function projectItem(
  tx: Queries,
  recorded: RecordedObservation,
  fresh: () => ItemRow,
  binding: ReadBinding | undefined,
) {
  const { partition, target, input } = recorded;
  const stored = readRow(tx, partition, target);
  if (!stored && !binding && claimsDeletedItem(tx, recorded)) return;
  const row = stored ?? fresh();
  const before = { ...row.columns };
  if (binding) rebind(tx, row, recorded, binding, stored?.columns.repo);
  const decided = foldItem(tx, row, recorded, binding);
  // Only a trusted read settles that an item a scan missed still exists.
  const trusted = input.trust === "trusted";
  if (trusted) row.unverified = false;
  if (trusted || decided.length > 0 || judgmentRetired(before, row.columns)) {
    writeRow(tx, row, decidingRevision(tx, partition));
  }
  writeMembers(tx, row, decided, recorded);
}

/** Show a commit's checks on every pull whose head it is. */
export function projectChecks(tx: Queries, partition: string, headSha: string) {
  const pulls = tx.all<{ item: string }>(
    sql`SELECT item FROM source_item
      WHERE p=${partition} AND source_kind='pull' AND head_sha=${headSha} ORDER BY item`,
  );
  for (const { item } of pulls) {
    const row = readRow(tx, partition, item);
    if (!row) continue;
    const basis = readinessBasis(row);
    if (!mergeChecks(tx, row)) continue;
    if (basis !== readinessBasis(row)) row.columns.readiness_expires = null;
    writeRow(tx, row, decidingRevision(tx, partition));
  }
}

export function projectObservation(
  tx: Queries,
  recorded: RecordedObservation,
  binding?: ReadBinding,
) {
  const { partition, target, input } = recorded;
  const ref = { partition, item: target };
  switch (input.kind) {
    case "tracker":
      projectItem(tx, recorded, () => emptyRow(ref, "issue", null), binding);
      return;
    case "forge": {
      const { prNumber } = input.observation;
      projectItem(
        tx,
        recorded,
        () => {
          const row = emptyRow(ref, "pull", prNumber);
          row.columns.repo = input.repositoryId;
          return row;
        },
        binding,
      );
      return;
    }
    case "ci":
      projectChecks(tx, partition, input.observation.headSha);
  }
}

/** Withhold a disputed history and retire its expiry. Keep the facts and
 * the revision of the read or report that supplied them. */
export function projectDisputedHistory(
  tx: Queries,
  { partition, target }: SourceTarget,
) {
  const row = readRow(tx, partition, target);
  if (!row) return;
  const family = row.kind === "pull" ? APPROVAL_FAMILY : HISTORY_FAMILY;
  const prior = row.families[family];
  if (!prior) return;
  row.families[family] = { ...prior, coverage: "unknown" };
  if (row.kind === "pull") {
    row.columns.approval_coverage = "unknown";
    retireJudgment(row.columns);
  }
  writeRow(tx, row, decidingRevision(tx, partition));
}

/** A signed change retires the judgment. For a commit, return the open pulls
 * with readiness evidence so the delivery also moves each one's read fence.
 * The others are not polled, and one without a read yet is already due. */
export function retireJudgments(
  tx: Queries,
  partition: string,
  target: string,
): readonly string[] {
  const headSha = commitOf(target);
  if (headSha) {
    tx.run(sql`UPDATE source_item SET readiness_expires=NULL
      WHERE p=${partition} AND head_sha=${headSha} AND readiness_expires IS NOT NULL`);
    return tx
      .all<{ item: string }>(sql`SELECT item FROM source_item
      WHERE p=${partition} AND head_sha=${headSha} AND source_state='open'
      AND EXISTS (SELECT 1 FROM event_record AS r
        WHERE r.p=${partition} AND r.entity=source_item.item AND r.family='pull-readiness')`)
      .map(({ item }) => item);
  }
  tx.run(sql`UPDATE source_item SET readiness_expires=NULL,approval_expires=NULL
    WHERE p=${partition} AND item=${target}
      AND (readiness_expires IS NOT NULL OR approval_expires IS NOT NULL)`);
  return [];
}
