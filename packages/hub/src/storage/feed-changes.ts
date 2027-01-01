// Scope: which work a decision changed, read from the rows it wrote. One entry
// is kept for all viewers. It names work and carries none of its text, so a
// deleted item leaves nothing behind here and each reader's scope applies when
// the feed is read. Replaying a decision writes the same entry again.
import { unplacedReason } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { READINESS_ATTEMPT } from "./readiness-attempt.ts";
import { REPO_PROVIDER_POLICY } from "./repo-provider-policy.ts";
import { REPAIR_PLACE_WAIT } from "./round-waits.ts";
import { AWAITED_ISSUE } from "./awaited-issue.ts";
import { ROUND_HELD_BACK } from "./held-back.ts";
import { STANDING_WAIT } from "./standing-waits.ts";
import { ATTEMPT_CONTACT } from "./attempt-contact.ts";
import { first, type Queries } from "./connection.ts";
import { lastReports } from "./host-reports.ts";
import { kindOf } from "./measurement/model.ts";
import type { PickupRecord } from "./offers.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RowWrite, StoredCells } from "./row-changes.ts";
import { DECISION_CLOCK } from "./recovery-position.ts";
import { workIdOf } from "./work-id.ts";

export interface FeedChange {
  /** Work whose source facts or links changed. */
  readonly items: readonly string[];
  /** Pull requests whose row changed only in what a review moves, or in how long
   * something on it holds. Such changes are sent together. */
  readonly waiting?: readonly string[];
  /** Repository scope entries in the old or the new grant of a host. */
  readonly hostGrantScopes?: readonly string[];
  /** Repository scope entries whose observed dispatch policy changed. */
  readonly providerPolicyScopes?: readonly string[];
  /** Repository scope entries whose runner routes a host report changed. */
  readonly hostRouteScopes?: readonly string[];
  /** Work whose review measurements alone changed. */
  readonly rounds?: readonly string[];
  /** Work whose order, offer or attempt changed. */
  readonly work: readonly string[];
  /** What a hold or a stop names: work, or the target of some. */
  readonly targets: readonly string[];
  /** The orders that waited for one of those targets at the decision. An entry
   * of an earlier version does not say. */
  readonly held?: readonly string[];
  /** Only existing issue observations changed. The Inbox may reuse its read
   * if none of its subjects changed. */
  readonly onlyIssueReads?: true;
  /** The issue reads also preserved the facts Work grouping uses. */
  readonly sameWorkGroups?: true;
  /** The repository some work belonged to before and does not any more. */
  readonly left: Readonly<Record<string, string>>;
  /** The items some work linked to before and does not any more. */
  readonly unlinked: Readonly<Record<string, readonly string[]>>;
}

/** Decisions a feed position stays valid for. */
export const FEED_DECISIONS = 20_000;

/** The columns a work row shows. A new evaluation of the same facts is none. */
const ORDER_COLUMNS = ["target", "evidence_rev", "remaining", "next_due"];

/** What a review read leaves, apart from the read of the pull itself. */
const REVIEW_SOURCES: ReadonlySet<string> = new Set([
  "forge-review-page",
  "forge-thread",
  "forge-finding",
  "forge-landed",
]);

const moved = ({ before, after }: RowWrite, columns: readonly string[]) =>
  !before ||
  !after ||
  columns.some((column) => before[column] !== after[column]);

const orderFacts = (eligibility: unknown) => {
  const value = parseStoredJson(
    String(eligibility ?? "null"),
  ) as PickupRecord | null;
  return JSON.stringify([
    // Work says of an issue without a record that only a person starts it.
    !value || Object.keys(value).length === 0,
    value?.waitingStage,
    value?.pickupPosition,
    value?.baseRefusal,
    value?.dispatchBaseRefusal,
    value?.waiting?.reasons?.find((reason) => reason.code === "lane-paused")
      ?.lane,
  ]);
};

function eligibilityMoved({ before, after }: RowWrite) {
  return (
    before?.eligibility !== after?.eligibility &&
    orderFacts(before?.eligibility) !== orderFacts(after?.eligibility)
  );
}

/** What a review moves on the row of a pull request. */
const REVIEW_COLUMNS: ReadonlySet<string> = new Set(["unresolved", "comments"]);
/** What each read of a pull request moves although it found nothing new. No
 * request about a pull that the Hub does not judge rests on them, and each
 * judgment has a new deadline. */
const READ_COLUMNS: ReadonlySet<string> = new Set([
  "evidence_rev",
  "approval_rev",
  "approval_observed_ms",
]);
/** An approval holds for ten minutes from its read. An open page learns of a
 * later end once per step, and so before the end it knows. */
const APPROVAL_STEP_MS = 300_000;

/** Records of a pull request whose every change shows on its row. */
const ROW_EVENTS: ReadonlySet<string> = new Set([
  "pull-takeover",
  "pull-settlement",
  "mergeability-attempt",
  REPAIR_PLACE_WAIT,
  ROUND_HELD_BACK,
  STANDING_WAIT,
  AWAITED_ISSUE,
]);

/** Whether each group of facts is confirmed, without the read that did it. */
const confirmed = (families: unknown) =>
  canonicalJson(
    Object.entries(
      parseStoredJson(String(families)) as Record<
        string,
        { trust: string; coverage: string }
      >,
    ).map(([name, { trust, coverage }]) => [name, trust, coverage]),
  );

type Moved = "nothing" | "waits" | "row";

function columnMoved(column: string, before: unknown, after: unknown): Moved {
  if (before === after || READ_COLUMNS.has(column)) return "nothing";
  if (REVIEW_COLUMNS.has(column)) return "waits";
  if (column === "family_revision")
    return confirmed(before) === confirmed(after) ? "nothing" : "row";
  // Something that starts or stops to hold is a change of the row.
  if (before === null || after === null) return "row";
  if (column === "readiness_expires") return "waits";
  if (column === "approval_expires") {
    const step = (ms: unknown) => Math.floor(Number(ms) / APPROVAL_STEP_MS);
    return step(before) === step(after) ? "nothing" : "waits";
  }
  return "row";
}

/** What a write of an item changes on its row. */
function rowMoved({ before, after }: RowWrite): Moved {
  if (!before || !after || after.source_kind !== "pull") return "row";
  const found = Object.keys(after).map((column) =>
    columnMoved(column, before[column], after[column]),
  );
  if (found.includes("row")) return "row";
  return found.includes("waits") ? "waits" : "nothing";
}

const idOf = (partition: unknown, item: unknown) =>
  workIdOf({ partition: String(partition), item: String(item) });

const statusMoved = ({ before, after }: RowWrite) =>
  before?.status !== after?.status;

const escalatedMoved = (write: RowWrite) =>
  (write.before?.status === "escalated" ||
    write.after?.status === "escalated") &&
  statusMoved(write);

const ORDINARY_ISSUE_EVENTS: ReadonlySet<string> = new Set([
  "trusted-confirmation",
  DECISION_CLOCK,
]);

function isOrdinaryIssueRead({ table, before, after }: RowWrite) {
  switch (table) {
    case "source_item":
      return (
        before?.source_kind === "issue" &&
        after?.source_kind === "issue" &&
        before.repo === after.repo
      );
    case "work_input":
    case "source_fence":
    case "invalidation":
    case "observation":
    case "event_record":
      return (
        String((after ?? before)?.p ?? "").startsWith("tracker:") &&
        (table !== "event_record" ||
          ORDINARY_ISSUE_EVENTS.has(String((after ?? before)?.family)))
      );
    default:
      return false;
  }
}

const GROUP_INPUTS = [
  "source_state",
  "closed_ms",
  "workflow",
  "assignee",
  "assignee_id",
];

/** A legacy external assignment can still come from an observation rather
 * than the item row. Recheck those assignments when their issue is read. */
function preservesWorkGroups(write: RowWrite) {
  if (write.table !== "source_item") return true;
  const item = write.after;
  return (
    !!item &&
    !moved(write, GROUP_INPUTS) &&
    (item.p === "tracker:github.com" ||
      item.assignee === null ||
      item.assignee_id !== null)
  );
}

function issueReadFlags(writes: readonly RowWrite[]) {
  if (!writes.every(isOrdinaryIssueRead)) return {};
  return writes.every(preservesWorkGroups)
    ? { onlyIssueReads: true as const, sameWorkGroups: true as const }
    : { onlyIssueReads: true as const };
}

function optionalFeedItems(
  waiting: ReadonlySet<string>,
  rounds: ReadonlySet<string>,
  routeScopes: ReadonlySet<string>,
) {
  return {
    ...(waiting.size ? { waiting: [...waiting] } : {}),
    ...(rounds.size ? { rounds: [...rounds] } : {}),
    ...(routeScopes.size ? { hostRouteScopes: [...routeScopes] } : {}),
  };
}

/** The parts of a host status report that a Work row shows beside an open
 * offer: the runners its account limits hold back, and why it places no
 * runner for a particular work. */
interface HostWordStatus {
  readonly runnerProviderRoutes?: readonly { readonly repo: string }[];
  readonly accountWalls?: readonly {
    readonly provider: string;
    readonly state: string;
    readonly resetsAtMs?: number | null;
  }[];
  readonly unplacedWork?: readonly {
    readonly workId: string;
    readonly reason: string;
  }[];
}

function hostWordStatus(details: unknown): HostWordStatus | undefined {
  if (typeof details !== "string") return undefined;
  const stored = parseStoredJson(details) as {
    payload?: HostWordStatus;
  } | null;
  return stored && typeof stored === "object" ? stored.payload : undefined;
}

const skippedRunners = (status: HostWordStatus | undefined) =>
  canonicalJson(
    (status?.accountWalls ?? [])
      .filter(({ state }) => state === "exhausted")
      .map(({ provider, resetsAtMs }) => [provider, resetsAtMs ?? null]),
  );

/** Why the host places no runner for each work, by the first entry of a work
 * as `hostWord` reads it. */
const unplacedWords = (status: HostWordStatus | undefined) => {
  const words = new Map<string, string>();
  for (const { workId, reason } of status?.unplacedWork ?? [])
    if (!words.has(workId)) words.set(workId, unplacedReason(reason));
  return words;
};

/** The report that `hostWord` shows: the newest of each process's last ones.
 * With `without`, the one it showed before that report was written. A live
 * decision has written the report already, and so has a replay, which applies
 * an entry before it reads its writes. */
function shownHostStatus(
  db: Queries,
  hostId: string,
  without?: { readonly eventId: string; readonly revision: number },
): HostWordStatus | undefined {
  const found = first<{ details: string }>(
    db,
    sql`SELECT o.details FROM ${lastReports(hostId, without)}
      ORDER BY o.observed_ms DESC,o.revision DESC LIMIT 1`,
  );
  return found && hostWordStatus(found.details);
}

/** Offers a host status report changes in Work: an offered row shows that
 * host's skipped runners, and its unplaced reason for that work. Only work
 * that has an open offer to this host has a row those words appear in. */
function hostStatusWork(db: Queries, row: StoredCells): readonly string[] {
  const hostId = typeof row.host_id === "string" ? row.host_id : undefined;
  if (!hostId || typeof row.event_id !== "string") return [];
  const next = shownHostStatus(db, hostId);
  const previous = shownHostStatus(db, hostId, {
    eventId: row.event_id,
    revision: Number(row.revision ?? 0),
  });
  const skippedChanged = skippedRunners(previous) !== skippedRunners(next);
  const before = unplacedWords(previous);
  const after = unplacedWords(next);
  const changedWords = [...new Set([...before.keys(), ...after.keys()])].filter(
    (workId) => before.get(workId) !== after.get(workId),
  );
  if (!skippedChanged && !changedWords.length) return [];
  const offered = db.all<{ work_id: string }>(
    sql`SELECT DISTINCT work_id FROM offer
      WHERE p='work' AND host_id=${hostId} AND status='pending'`,
  );
  const changed = new Set(changedWords);
  return offered
    .map(({ work_id }) => work_id)
    .filter((workId) => skippedChanged || changed.has(workId));
}

/** Repositories whose runner routes this report of a host process states
 * otherwise than its report before: a repair place reads the newest report of
 * the host's present process, and the first report of a process states all. */
function hostRouteScopes(db: Queries, row: StoredCells): readonly string[] {
  if (typeof row.p !== "string" || typeof row.event_id !== "string") return [];
  const earlier = first<{ details: string }>(
    db,
    sql`SELECT details FROM observation WHERE p=${row.p} AND source='host-status'
      AND event_id=${row.event_id} AND revision<${Number(row.revision ?? 0)}
      ORDER BY revision DESC LIMIT 1`,
  );
  // A repository named twice is served by its first route, as `runsStage` reads.
  const routes = (details: unknown) => {
    const found = new Map<string, string>();
    for (const route of hostWordStatus(details)?.runnerProviderRoutes ?? []) {
      const scope = `repository:${route.repo.toLowerCase()}`;
      if (!found.has(scope)) found.set(scope, canonicalJson(route));
    }
    return found;
  };
  const before = routes(earlier?.details);
  const after = routes(row.details);
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (scope) => before.get(scope) !== after.get(scope),
  );
}

function hostRepositoryScopes(row: StoredCells | null): readonly string[] {
  if (
    typeof row?.incarnation !== "string" ||
    typeof row.scope_body !== "string"
  )
    return [];
  const body = parseStoredJson(row.scope_body) as
    | { scope?: string[] }
    | undefined;
  return body?.scope?.filter((entry) => entry.startsWith("repository:")) ?? [];
}

/** The orders that wait for one of these targets now. */
export function ordersOn(db: Queries, targets: ReadonlySet<string>) {
  if (!targets.size) return [];
  return db.all<{ workId: string; target: string }>(
    sql`SELECT work_id AS "workId",target FROM work_order WHERE p='work'
      AND target IN (SELECT value FROM json_each(${JSON.stringify([...targets])}))`,
  );
}

/** The orders that a decision on these targets holds, also when there are none. */
const heldOrders = (db: Queries, targets: ReadonlySet<string>) =>
  targets.size
    ? { held: ordersOn(db, targets).map(({ workId }) => workId) }
    : {};

export function feedChangeOf(
  writes: readonly RowWrite[],
  db: Queries,
): FeedChange | undefined {
  const items = new Set<string>();
  const waiting = new Set<string>();
  const rounds = new Set<string>();
  const providerPolicyScopes = new Set<string>();
  const routeScopes = new Set<string>();
  const work = new Set<string>();
  const targets = new Set<string>();
  const left = new Map<string, string>();
  const unlinked = new Map<string, readonly string[]>();

  function touch(partition: unknown, item: unknown) {
    const workId = idOf(partition, item);
    if (workId !== undefined) items.add(workId);
    return workId;
  }

  function add(found: Set<string>, partition: unknown, item: unknown) {
    const workId = idOf(partition, item);
    if (workId !== undefined) found.add(workId);
  }

  function source(write: RowWrite, row: StoredCells) {
    const { before, after } = write;
    const change = rowMoved(write);
    if (change === "waits") add(waiting, row.p, row.item);
    if (change !== "row") return;
    const workId = touch(row.p, row.item);
    if (workId === undefined || typeof before?.repo !== "string") return;
    if (before.repo !== after?.repo) left.set(workId, before.repo);
  }

  /** Only the item that states a link changes by it. Its peer is told when the
   * reader may see that item, which is known when the feed is read. */
  function link({ after }: RowWrite, row: StoredCells) {
    const workId = touch(row.p, row.item);
    const peer = idOf(row.peer_p, row.peer);
    if (after || workId === undefined || peer === undefined) return;
    unlinked.set(workId, [...(unlinked.get(workId) ?? []), peer]);
  }

  function attempt(workId: string) {
    // The row of an issue tells of work on the pull request it led to.
    (workId.startsWith("pull:") ? items : work).add(workId);
  }

  /** A pull request that was handed over links two items as well. A read
   * that failed or came back decides whether the present round is known. */
  function event(row: StoredCells) {
    if (row.family === REPO_PROVIDER_POLICY)
      providerPolicyScopes.add(`repository:${row.entity}`);
    if (row.family === ATTEMPT_CONTACT) attempt(String(row.entity));
    if (ROW_EVENTS.has(String(row.family))) touch(row.p, row.entity);
    if (row.family === READINESS_ATTEMPT) add(waiting, row.p, row.entity);
    const isPull = String(row.entity).startsWith('["pull",');
    if (row.family === "coverage-gap" && isPull) add(rounds, row.p, row.entity);
  }

  /** A row shows the review rounds of its pull request. A read that begins or
   * ends one changes its item as well, so of those only one that is trimmed
   * counts. What a run rested on decides who may see the rounds it fell in. The
   * detail of a pull request lists what reviewers did. */
  function observation({ after }: RowWrite, row: StoredCells) {
    const source = String(row.source);
    if (REVIEW_SOURCES.has(source) || (source === "forge" && !after)) {
      add(rounds, row.p, row.binding);
    }
    if (source === "forge-history") add(waiting, row.p, row.binding);
    if (
      row.p === "work" &&
      row.work_id !== null &&
      kindOf(source, String(row.event_id))
    )
      rounds.add(String(row.work_id));
    if (source === "host-status" && after) {
      for (const workId of hostStatusWork(db, after)) work.add(workId);
      for (const scope of hostRouteScopes(db, after)) routeScopes.add(scope);
    }
  }

  /** An admitted launch says which model runs, and its later steps when the
   * agent started and ended. The first write that is asked for ends the wait
   * for approval, and a pull request that was opened links two items. No other
   * step of an effect shows. */
  function effect(write: RowWrite, row: StoredCells) {
    const { before, after } = write;
    const asked = row.effect_kind !== "launch" && !before;
    const opened =
      row.effect_kind === "forge.write" &&
      ["confirmed-applied", "operator-resolved"].includes(
        String(after?.status),
      ) &&
      statusMoved(write);
    const launched =
      row.effect_kind === "launch" &&
      row.consumed_ms !== null &&
      statusMoved(write);
    if (asked || launched || escalatedMoved(write))
      work.add(String(row.work_id));
    if (row.effect_kind === "git.push" && statusMoved(write))
      items.add(String(row.work_id));
    if (opened) items.add(String(row.work_id));
  }

  for (const write of writes) {
    const row = write.after ?? write.before;
    if (!row) continue;
    switch (write.table) {
      case "source_item":
        source(write, row);
        break;
      case "observation":
        observation(write, row);
        break;
      case "merge_wish":
        items.add(String(row.pull_id));
        break;
      case "event_record":
        event(row);
        break;
      case "item_facet":
        touch(row.p, row.item);
        break;
      case "item_edge":
        link(write, row);
        break;
      case "work_order":
        if (moved(write, ORDER_COLUMNS) || eligibilityMoved(write))
          work.add(String(row.work_id));
        break;
      case "offer":
      case "attempt":
        attempt(String(row.work_id));
        break;
      case "effect":
        effect(write, row);
        break;
      case "control_request":
        targets.add(String(row.target));
    }
  }
  if (!writes.length) return undefined;
  const hostGrantScopes = new Set(
    writes
      .filter(({ table }) => table === "access_revision")
      .flatMap(({ before, after }) => [
        ...hostRepositoryScopes(before),
        ...hostRepositoryScopes(after),
      ]),
  );
  return {
    ...heldOrders(db, targets),
    ...(hostGrantScopes.size ? { hostGrantScopes: [...hostGrantScopes] } : {}),
    ...(providerPolicyScopes.size
      ? { providerPolicyScopes: [...providerPolicyScopes] }
      : {}),
    ...issueReadFlags(writes),
    items: [...items],
    ...optionalFeedItems(waiting, rounds, routeScopes),
    work: [...work],
    targets: [...targets],
    left: Object.fromEntries(left),
    unlinked: Object.fromEntries(unlinked),
  };
}

/** Store what the decision with this serial changed, in its own commit. These
 * rows are not in the recovery log, because they follow from what is. */
export function recordFeedChange(
  db: Queries,
  serial: number,
  change: FeedChange | undefined,
) {
  if (!change) return;
  db.run(sql`INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
    VALUES ('work','viewer',${serial},0,${serial},'',${canonicalJson({ ...change })})`);
  db.run(sql`DELETE FROM stream_delta WHERE p='work' AND audience='viewer'
    AND stream_seq<=${serial - FEED_DECISIONS}`);
  // A copied row may still have the text of an item that was deleted or moved,
  // so every snapshot that could show the item ends.
  db.run(sql`DELETE FROM query_snapshot WHERE p='work' AND EXISTS (
    SELECT 1 FROM json_each(stream_heads,'$.repositoryIds')
      WHERE value IN (SELECT value FROM json_each(${JSON.stringify(Object.values(change.left))})))`);
}
