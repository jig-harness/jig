// Scope: the decision that hands a pull request over to this Hub, which none of
// its attempts opened. It rests on the read right before it, and a refusal
// records nothing.
import { sql } from "drizzle-orm/sql";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import type { RepairPlace, RoundWait } from "../drives/round.ts";
import {
  changed,
  first,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import {
  AWAITED_ISSUE,
  awaitedKeys,
  awaitedRecord,
  type AwaitedUpdate,
  hasKeyPrefix,
  hasUnknownKey,
  issuesNamed,
  mergedByListed,
  namedKeys,
  type TrackerKeys,
  writeAwaitedRecord,
} from "./awaited-issue.ts";
import { adoptedMergeWhole, followupMayLaunch } from "./followup.ts";
import { newestConfirmation } from "./source-events.ts";
import { blockingControls } from "./controls-in-force.ts";
import { roundState } from "./drive-rounds.ts";
import type { RepairServing } from "./host-load.ts";
import { holdsWork } from "./lapse.ts";
import {
  mergeAuthorPolicyOperations,
  mergeAuthors,
  MERGE_LOOKBACK_MS,
} from "./merge-author-policy.ts";
import { openingRows, opensPull } from "./publication.ts";
import { readinessFacts } from "./pull-readiness.ts";
import {
  type EarlierLineHold,
  authoredNumbers,
  CONFIGURED_MERGE_ACTOR,
  earlierLineHold,
  isAuthor,
  recordTakeover,
  takenNumbers,
  type Takeover,
  takeoverOf,
  takeoverOfWork,
} from "./pull-takeover.ts";
import { quarantined, repoPartition } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type HeldSources, sourceId } from "./source-bindings.ts";
import { pullItem } from "./source-facts.ts";
import { completeMergeRead } from "./merge-evidence.ts";
import { readUpToDate } from "./source-reads.ts";
import { observedPlaceWait, recordPlaceWait } from "./round-waits.ts";
import { sourceItemOperations } from "./source-items.ts";
import { itemLinks } from "./source-links.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { targetKey } from "./exclusive-target.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

export interface TakeoverTerms {
  readonly trackerKeys?: TrackerKeys | undefined;
  readonly forgeId: string;
  readonly repositoryId: string;
  readonly number: number;
  /** `owner/name` in lower case. */
  readonly repo: string;
  /** Where the changes of this repository go. */
  readonly baseBranch: string;
  readonly defaultBranch: string;
  /** The issue behind it as a person named it: a number here, or a key. */
  readonly issue?: string;
  readonly actor: string;
  /** Only a pull request of one of these, and only once it needs work. */
  readonly authors?: readonly string[];
}

/** Why a pull request stays with whoever has it. */
export type TakeoverRefusal =
  | "closed"
  | "fork"
  | "base-branch"
  | "other-base"
  | "own-pull"
  | "other-author"
  | "no-work"
  | "held"
  | "issue-unknown"
  | "several-issues"
  | "issues-unread"
  | "already-claimed"
  | "publication-unsettled"
  | `earlier-line-${EarlierLineHold}`;

export type TakeoverAnswer =
  | { readonly refused: TakeoverRefusal; readonly issues?: readonly string[] }
  | { readonly taken: Takeover };

/** The issues that the pull request says it closes, and those whose tracker key
 * its title or its branch carries. */
function issuesStated(
  db: Queries,
  { partition, item, title, prNumber: pull }: SourceItemView,
  branch: string,
  {
    forgeId,
    repositoryId,
    trackerKeys: tk,
  }: Pick<TakeoverTerms, "forgeId" | "repositoryId" | "trackerKeys">,
): readonly string[] {
  // The ID names the repository, so the Hub need not have read the issue yet.
  const closed = itemLinks(db, partition, item)
    .filter(
      ({ relation, direction, producers }) =>
        relation === "closes" &&
        direction !== "incoming" &&
        producers.some(
          ({ producer, factFamily }) =>
            producer === forgeId && factFamily === "closing-references",
        ),
    )
    .flatMap(({ peer }) => workIdOf(peer) ?? [])
    .filter((id) => id.startsWith(`issue:${forgeId}:${repositoryId}:`));
  return [
    ...new Set([
      ...closed,
      ...namedKeys(
        title,
        branch,
        tk ? (p) => hasKeyPrefix(db, repositoryId, p, tk) : undefined,
      ).flatMap((k) => issuesNamed(db, repositoryId, k, tk, pull)),
    ]),
  ];
}

/** The work behind the pull request. Without an issue it stands for itself. */
function issueBehind(
  db: Queries,
  item: SourceItemView,
  branch: string,
  terms: Pick<
    TakeoverTerms,
    "forgeId" | "repositoryId" | "number" | "issue" | "trackerKeys"
  >,
  taken: Takeover | undefined,
): Extract<TakeoverAnswer, { refused: unknown }> | { readonly issue: string } {
  const { forgeId, repositoryId, number, issue: named, trackerKeys } = terms;
  if (named === undefined && taken) return { issue: taken.issue };
  const issues =
    named === undefined
      ? issuesStated(db, item, branch, terms)
      : issuesNamed(db, repositoryId, named, trackerKeys);
  if (issues.length > 1) return { refused: "several-issues", issues };
  const [issue] = issues;
  if (issue !== undefined) return { issue };
  return named === undefined
    ? { issue: `issue:${forgeId}:${repositoryId}:${number}` }
    : { refused: "issue-unknown" };
}

/** Whether rounds could push to the branch of this pull request, and only to
 * it. */
function unfitBranch(
  item: SourceItemView,
  { headBranch }: PullReadinessFacts,
  { repositoryId, baseBranch, defaultBranch }: TakeoverTerms,
): TakeoverRefusal | undefined {
  if (headBranch?.repositoryId !== repositoryId) return "fork";
  if ([baseBranch, defaultBranch].includes(headBranch.name))
    return "base-branch";
  return item.approval?.baseRef === baseBranch ? undefined : "other-base";
}

/** Work of this Hub that is under way on the pull request, on the issue or on
 * the branch. */
function busy(
  db: Queries,
  works: readonly string[],
  branch: string,
  {
    forgeId: sourceInstanceId,
    repositoryId,
  }: Pick<TakeoverTerms, "forgeId" | "repositoryId">,
): TakeoverRefusal | undefined {
  const among = sql`p='work' AND work_id IN (SELECT value FROM json_each(${JSON.stringify(works)}))`;
  const { kind, id } = targetKey({
    kind: "branch",
    sourceInstanceId,
    repositoryId,
    ref: `refs/heads/${branch}`,
  });
  if (
    first(
      db,
      sql`SELECT 1 FROM attempt WHERE ${among} AND terminal IS NULL
        UNION ALL SELECT 1 FROM exclusive_target
          WHERE p='work' AND resource_kind=${kind} AND resource_id=${id} LIMIT 1`,
    )
  )
    return "already-claimed";
  return first(
    db,
    sql`SELECT 1 FROM effect WHERE ${among} AND ${holdsWork} LIMIT 1`,
  )
    ? "publication-unsettled"
    : undefined;
}

const answer = (value: TakeoverAnswer) => ({ ...unchanged, value });

/** What nobody can take over whatever its issue is: one that is not open, or
 * that an attempt of this Hub opened. */
function unowned(
  tx: Queries,
  ref: SourceItemRef,
  workId: string,
  nowMs: number,
) {
  const item = sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  if (!item) return refuse("not-found");
  if (item.state !== "open") return answer({ refused: "closed" });
  if (first(tx, sql`SELECT 1 FROM effect AS e WHERE ${opensPull(tx, workId)}`))
    return answer({ refused: "own-pull" });
  const facts = readinessFacts(tx, item, nowMs);
  const { pullLabels, comparison } = item.families;
  // Without all its labels nobody knows what it waits for.
  return facts &&
    pullLabels &&
    comparison &&
    pullLabels.revision >= comparison.revision
    ? { item, facts }
    : refuse("stale-evidence");
}

/** Why the pull request stays where it is although its branch would do. */
function refusedNow(
  tx: Queries,
  work: {
    readonly workId: string;
    readonly issue: string;
    readonly branch: string;
  },
  taken: Takeover | undefined,
  item: SourceItemView,
  facts: PullReadinessFacts,
  terms: TakeoverTerms,
  nowMs: number,
): TakeoverRefusal | undefined {
  const unasked = taken ? undefined : unwanted(tx, work, facts, terms, nowMs);
  if (unasked) return unasked;
  const line = earlierLineHold(facts, item.labels, nowMs);
  if (line) return `earlier-line-${line}`;
  // Work on an issue that it states counts too when a person names another.
  const works = [
    work.workId,
    work.issue,
    ...(taken ? [taken.issue] : []),
    ...issuesStated(tx, item, work.branch, terms),
  ];
  return busy(tx, works, work.branch, terms);
}

function decide(
  tx: Queries,
  ref: SourceItemRef,
  workId: string,
  terms: TakeoverTerms,
  nowMs: number,
  held: HeldSources,
) {
  const { forgeId, repositoryId, repo, baseBranch, actor } = terms;
  if (quarantined(tx, nowMs)) return refuse("quarantine-active");
  if (held(tx, [sourceId(forgeId, repositoryId)]))
    return refuse("recovery-paused");
  const found = unowned(tx, ref, workId, nowMs);
  if (!("item" in found)) return found;
  const { item, facts } = found;
  const taken = takeoverOf(tx, ref);
  const unfit = taken ? undefined : unfitBranch(item, facts, terms);
  if (unfit) return answer({ refused: unfit });
  const branch = taken?.branch ?? facts.headBranch?.name ?? "";
  const behind = issueBehind(tx, item, branch, terms, taken);
  if ("refused" in behind) return answer(behind);
  const { issue } = behind;
  if (taken?.issue === issue) return answer({ taken });
  // A cut list of what it closes may leave out an issue that is worked on.
  if (item.families.comparison?.coverage !== "complete")
    return answer({ refused: "issues-unread" });
  const work = { workId, issue, branch };
  const refused = refusedNow(tx, work, taken, item, facts, terms, nowMs);
  if (refused) return answer({ refused });
  const takeover: Takeover = taken
    ? { ...taken, issue, actor }
    : { repo, branch, baseBranch, issue, actor };
  recordTakeover(tx, ref, takeover, nowMs);
  return { ...changed, value: { taken: takeover } };
}

/** Why a pull request that nobody named is left to its author. */
function unwanted(
  tx: Queries,
  { workId, issue }: { readonly workId: string; readonly issue: string },
  { author, headBranch }: PullReadinessFacts,
  {
    authors,
    repo,
    baseBranch,
  }: Pick<TakeoverTerms, "authors" | "repo" | "baseBranch">,
  nowMs: number,
  served?: RepairServing,
): TakeoverRefusal | undefined {
  if (!authors) return undefined;
  if (!isAuthor(authors, author)) return "other-author";
  const branch = headBranch?.name ?? "";
  const assumed = { repo, branch, baseBranch, issue, actor: "" };
  if (blockingControls(tx, issue, issue, nowMs).length) return "held";
  const state = roundState(tx, workId, nowMs, { assumed, served });
  return state?.decision.kind === "round" ? undefined : "no-work";
}

type MergedTakeover = Pick<
  TakeoverTerms,
  "forgeId" | "repositoryId" | "number" | "repo" | "baseBranch"
> & { readonly trackerKeys?: TrackerKeys | undefined };

function inEligibilityWindow(
  tx: Queries,
  item: SourceItemView,
  { author }: PullReadinessFacts,
  nowMs: number,
) {
  const { closedAtMs: mergedAt } = item;
  return (
    mergedByListed(tx, item, author) &&
    mergedAt !== null &&
    mergedAt >= nowMs - MERGE_LOOKBACK_MS &&
    mergedAt <= nowMs
  );
}

/** Without a complete read nobody knows what a merge waits for. For `to-wait`
 * it still waits, with no key. */
const unreadStanding = (isToWait: boolean, mergedAtMs: number | null) =>
  isToWait ? { keys: [], mergedAtMs } : "later";

/** Whether a merge can be adopted. `later` says that another read or time alone
 * can change the answer, and `never` that only a change at GitHub can. A merge
 * into another branch than the managed base settles nothing yet. It needs no
 * permission to push to the old head branch. Its evidence must still
 * identify the author, merge, labels and all its linked issues. One that names
 * an issue the Hub has not read waits for it, so it is not read again itself.
 * `to-wait` lets an older read say only what the merge waits for. */
function mergeStanding(
  tx: Queries,
  ref: SourceItemRef,
  terms: Omit<MergedTakeover, "repo">,
  nowMs: number,
  mayBeOlder: boolean | "to-wait" = false,
):
  | "later"
  | "never"
  | { readonly keys: readonly string[]; readonly mergedAtMs: number | null }
  | {
      readonly issue: string;
      readonly branch: string;
      readonly title: string | null;
    } {
  const { forgeId, repositoryId, number, trackerKeys } = terms;
  const workId = `pull:${forgeId}:${repositoryId}:${number}`;
  // A pinned reader knows every opening already, so most merges end here.
  const openings = openingRows(tx, workId);
  if (openings?.length || takeoverOf(tx, ref)) return "never";
  if (
    !openings &&
    first(tx, sql`SELECT 1 FROM effect AS e WHERE ${opensPull(tx, workId)}`)
  )
    return "never";
  const item = sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  if (item?.state !== "merged") return "later";
  const facts = completeMergeRead(tx, item, nowMs, mayBeOlder !== false);
  if (!facts || !item.approval)
    return unreadStanding(mayBeOlder === "to-wait", item.closedAtMs);
  if (item.approval.baseRef !== terms.baseBranch) return "never";
  if (!inEligibilityWindow(tx, item, facts, nowMs)) return "never";
  // A deleted head repository does not prevent settling the merge. The head
  // name still identifies tracker keys when no closing link was reported.
  const branch = facts.headBranch?.name ?? "";
  const keys = awaitedKeys(tx, item, branch, repositoryId, trackerKeys);
  if (keys.length) return { keys, mergedAtMs: item.closedAtMs };
  if (mayBeOlder === "to-wait" && !readinessFacts(tx, item, nowMs))
    return "later";
  const behind = issueBehind(tx, item, branch, terms, undefined);
  if ("refused" in behind) return "never";
  const { issue } = behind;
  if (busy(tx, [workId, issue], branch, terms)) return "later";
  return { issue, branch, title: item.title };
}

/** The recent merges of listed authors that no follow-up was decided for. */
function recentMerges(
  db: Queries,
  partition: string,
  nowMs: number,
): readonly number[] {
  const authors = Object.entries(mergeAuthors(db, partition));
  if (!authors.length) return [];
  return db
    .all<{ pr_number: bigint }>(sql`
      SELECT i.pr_number FROM source_item AS i
      WHERE i.p=${partition} AND i.source_state='merged'
        AND i.closed_ms>=${nowMs - MERGE_LOOKBACK_MS}
        AND EXISTS (SELECT 1 FROM json_each(${JSON.stringify(
          authors.map(([author, since]) => [
            author.replace(/\[bot\]$/, ""),
            since,
          ]),
        )}) WHERE json_extract(value,'$[0]')=lower(i.author)
          AND json_extract(value,'$[1]')<i.closed_ms)
        AND NOT EXISTS (SELECT 1 FROM (${takenNumbers(partition)}) AS t
          WHERE t.number=CAST(i.pr_number AS TEXT))
      ORDER BY i.closed_ms DESC, i.pr_number`)
    .map(({ pr_number }) => Number(pr_number));
}

interface PlaceHolder {
  readonly workId: string;
  readonly place: RepairPlace;
}

/** An open attempt counts even when the pull no longer targets its base. */
function runningPlace(db: Queries, workId: string): RepairPlace | undefined {
  return first(
    db,
    sql`SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId} AND terminal IS NULL`,
  )
    ? "attempt"
    : undefined;
}

/** The follow-up of an adopted merge is not a repair. */
const adoptedMerge = (db: Queries, ref: SourceItemRef) =>
  takeoverOf(db, ref)?.actor === CONFIGURED_MERGE_ACTOR;

function repairPlaces(
  db: Queries,
  forgeId: string,
  repositoryId: string,
  nowMs: number,
  served: RepairServing,
  observe?: (
    workId: string,
    ref: SourceItemRef,
    reason: RoundWait | null,
  ) => void,
): readonly PlaceHolder[] {
  const partition = repoPartition(forgeId, repositoryId);
  return db
    .all<{ number: string }>(takenNumbers(partition))
    .flatMap(({ number }) => {
      const workId = `pull:${forgeId}:${repositoryId}:${number}`;
      const item = pullItem(Number(number));
      if (adoptedMerge(db, { partition, item })) return [];
      const running = runningPlace(db, workId);
      const state = running
        ? undefined
        : roundState(db, workId, nowMs, { served });
      observe?.(workId, { partition, item }, state?.waitToRecord ?? null);
      const place = running ?? state?.place;
      return place ? [{ workId, place }] : [];
    });
}

function repairPlaceReads(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
  served: RepairServing,
) {
  const holdingPlaces = (forgeId: string, repositoryId: string) =>
    readQuery(() => repairPlaces(read, forgeId, repositoryId, now(), served));
  return {
    pullsHoldingPlaces: holdingPlaces,
    pullsInRepair: (forgeId: string, repositoryId: string) =>
      holdingPlaces(forgeId, repositoryId).length,

    /** Adoption observes the actual decision, recording only wait transitions.
     * Work reads the same persisted start without scanning forge reads. */
    async observeRepairPlaces(forgeId: string, repositoryId: string) {
      const transitions: { workId: string; ref: SourceItemRef }[] = [];
      const holders = readQuery(() =>
        repairPlaces(
          read,
          forgeId,
          repositoryId,
          now(),
          served,
          (workId, ref, reason) => {
            if ((observedPlaceWait(read, ref)?.body.reason ?? null) !== reason)
              transitions.push({ workId, ref });
          },
        ),
      );
      if (!transitions.length || held(read, [sourceId(forgeId, repositoryId)]))
        return holders;
      const partition = repoPartition(forgeId, repositoryId);
      await mutate(partition, ["directory", "work"], (tx) => {
        if (held(tx, [sourceId(forgeId, repositoryId)])) return unchanged;
        const nowMs = safeInteger(now(), "Hub clock");
        let wrote = false;
        for (const { workId, ref } of transitions) {
          const state = roundState(tx, workId, nowMs, { served });
          if (recordPlaceWait(tx, ref, state?.waitToRecord ?? null, nowMs))
            wrote = true;
        }
        return wrote ? changed : unchanged;
      });
      return holdingPlaces(forgeId, repositoryId);
    },
  };
}

/** What one look at the recent merges of a repository's listed authors finds. */
export interface MergesToSettle {
  readonly awaiting: readonly {
    readonly number: number;
    readonly keys: readonly string[];
    readonly mergedAtMs: number | null;
  }[];
  readonly toAdopt: readonly {
    readonly number: number;
    readonly issue: string;
  }[];
  readonly otherKey?: true;
}

/** A merge that waits no longer loses its record. After seven days it keeps
 * the record, without a next question, until a person has followed up. */
function settleAwaitedRow(
  tx: Queries,
  ref: SourceItemRef,
  closedAtMs: number,
  nowMs: number,
) {
  const last =
    closedAtMs < nowMs - MERGE_LOOKBACK_MS && !takeoverOf(tx, ref)
      ? awaitedRecord(tx, ref)
      : undefined;
  writeAwaitedRecord(
    tx,
    ref,
    last ? { ...last, againAtMs: null } : null,
    nowMs,
  );
}

export function takeOverOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
  served: RepairServing,
) {
  const policy = mergeAuthorPolicyOperations(mutate, read, now);
  return {
    async syncAwaitedIssues(
      forgeId: string,
      repositoryId: string,
      keep: ReadonlySet<number>,
      updates: readonly AwaitedUpdate[],
    ) {
      const p = repoPartition(forgeId, repositoryId);
      const due = (db: Queries, at: number) =>
        db
          .all<{ item: string; pr_number: bigint; closed_ms: bigint }>(
            sql`SELECT DISTINCT e.entity AS item,i.pr_number,i.closed_ms FROM event_record AS e JOIN source_item AS i ON i.p=e.p AND i.item=e.entity WHERE e.p=${p} AND e.family=${AWAITED_ISSUE} AND json_extract(e.body,'$.againAtMs') IS NOT NULL AND i.source_state='merged' ORDER BY e.entity`,
          )
          .filter(
            (r) =>
              Number(r.closed_ms) < at - MERGE_LOOKBACK_MS ||
              !keep.has(Number(r.pr_number)),
          );
      if (!updates.length && !readQuery(() => due(read, now())).length)
        return true;
      const res = await mutate(p, ["directory", "work"], (tx) => {
        const at = safeInteger(now(), "Hub clock");
        const rows = due(tx, at);
        for (const row of rows)
          settleAwaitedRow(
            tx,
            { partition: p, item: row.item },
            Number(row.closed_ms),
            at,
          );
        for (const u of updates)
          writeAwaitedRecord(
            tx,
            { partition: p, item: pullItem(u.number) },
            u.record,
            at,
          );
        return rows.length || updates.length ? changed : unchanged;
      });
      return res.ok;
    },
    configureMergeAuthors: policy.configureMergeAuthors,
    mergeAuthors: policy.mergeAuthors,

    /** The open pull requests of these authors that would get a round, if the
     * Hub looked after them, the oldest first. */
    pullsToAdopt(
      forgeId: string,
      repositoryId: string,
      repo: string,
      authors: readonly string[],
    ): readonly number[] {
      return readQuery(() => {
        const nowMs = now();
        const partition = repoPartition(forgeId, repositoryId);
        return read
          .all<{ number: string }>(authoredNumbers(partition, authors))
          .map(({ number }) => Number(number))
          .sort((one, other) => one - other)
          .filter((number) => {
            const workId = `pull:${forgeId}:${repositoryId}:${number}`;
            const found = unowned(
              read,
              { partition, item: pullItem(number) },
              workId,
              nowMs,
            );
            if (!("item" in found) || takeoverOfWork(read, workId))
              return false;
            const { facts, item } = found;
            const baseBranch = item.approval?.baseRef ?? "";
            return !unwanted(
              read,
              { workId, issue: workId },
              facts,
              { authors, repo, baseBranch },
              nowMs,
              served,
            );
          });
      });
    },

    /** A recent merge is read again when it changed, when its trusted read
     * failed or an adopted one's missed something, or while it could still be
     * adopted: its evidence expires before the next listing. Other managed pulls keep their own polling path. */
    listedMergeNeedsRead(
      forgeId: string,
      repositoryId: string,
      number: number,
      updatedAtMs: number,
      baseBranch: string,
      trackerKeys?: TrackerKeys,
    ) {
      return readQuery(() => {
        const partition = repoPartition(forgeId, repositoryId);
        const target = pullItem(number);
        const taken = takeoverOf(read, { partition, item: target });
        const workId = `pull:${forgeId}:${repositoryId}:${number}`;
        if (taken) {
          if (taken.actor !== CONFIGURED_MERGE_ACTOR) return false;
        } else if (
          first(
            read,
            sql`SELECT 1 FROM effect AS e WHERE ${opensPull(read, workId)}`,
          )
        )
          return false;
        const ref = { partition, target };
        const last = newestConfirmation(read, ref)?.body.sourceUpdatedAtMs;
        if (
          typeof last !== "number" ||
          last < updatedAtMs ||
          !readUpToDate(read, ref)
        )
          return true;
        if (taken) return !adoptedMergeWhole(read, { partition, item: target });
        const standing = mergeStanding(
          read,
          { partition, item: target },
          { forgeId, repositoryId, number, baseBranch, trackerKeys },
          now(),
          true,
        );
        return typeof standing === "object"
          ? "issue" in standing
          : standing === "later";
      });
    },

    /** The merge and the issue behind it that the Hub reads again right
     * before it offers the follow-up. Undefined unless it adopted the merge. */
    adoptedMergeSource(workId: string) {
      return readQuery(() => {
        const ref = sourceItemOf(workId);
        const takeover = ref && takeoverOf(read, ref);
        if (!ref || takeover?.actor !== CONFIGURED_MERGE_ACTOR)
          return undefined;
        const { partition, item: target } = ref;
        return { partition, target, issue: takeover.issue };
      });
    },

    /** A host about to launch a follow-up asks for a fresh read of the merge
     * and of the issue behind it. */
    adoptedFollowupSource(
      forgeId: string,
      repositoryId: string,
      prNumber: number,
      mergeSha: string,
    ) {
      return readQuery(() => {
        const partition = repoPartition(forgeId, repositoryId);
        const item = pullItem(prNumber);
        const takeover = takeoverOf(read, { partition, item });
        if (takeover?.actor !== CONFIGURED_MERGE_ACTOR) return undefined;
        const workId = `pull:${forgeId}:${repositoryId}:${prNumber}`;
        const { issue } = takeover;
        return {
          partition,
          target: item,
          issue,
          blocked: !followupMayLaunch(
            read,
            { partition, item },
            workId,
            { issue, prNumber, mergeSha },
            now(),
          ),
        };
      });
    },

    /** The recent merges that name an issue the Hub has not read, with its key
     * and the time of the merge, and those to adopt now. An older read of a
     * merge shows for what it waits as well as a new one. One without a key has no
     * complete read: it keeps the record that it has. */
    mergesToSettle(
      forgeId: string,
      repositoryId: string,
      baseBranch: string,
      trackerKeys?: TrackerKeys,
    ): MergesToSettle {
      return readQuery(() => {
        const partition = repoPartition(forgeId, repositoryId);
        const nowMs = now();
        // Nothing is written during this look, so what holds for all its merges
        // is read once: which pull requests the Hub opened takes every effect.
        const db: Queries = { ...read, pinned: new Map() };
        const awaiting: MergesToSettle["awaiting"][number][] = [];
        const toAdopt: MergesToSettle["toAdopt"][number][] = [];
        let otherKey = false;
        for (const number of recentMerges(db, partition, nowMs)) {
          const s = mergeStanding(
            db,
            { partition, item: pullItem(number) },
            { forgeId, repositoryId, number, baseBranch, trackerKeys },
            nowMs,
            "to-wait",
          );
          if (typeof s !== "object") continue;
          if ("keys" in s) awaiting.push({ number, ...s });
          else {
            const { issue, branch, title } = s;
            toAdopt.push({ number, issue });
            otherKey ||= hasUnknownKey(
              db,
              title,
              branch,
              repositoryId,
              trackerKeys,
            );
          }
        }
        return {
          awaiting,
          toAdopt,
          ...(otherKey ? { otherKey: true as const } : {}),
        };
      });
    },

    adoptMergedPull(terms: MergedTakeover & { readonly checkedIssue: string }) {
      const { forgeId, repositoryId, number } = terms;
      const partition = repoPartition(forgeId, repositoryId);
      const ref = { partition, item: pullItem(number) };
      return mutate(partition, ["directory", "work"], (tx) => {
        const nowMs = now();
        if (quarantined(tx, nowMs)) return refuse("quarantine-active");
        if (held(tx, [sourceId(forgeId, repositoryId)]))
          return refuse("recovery-paused");
        const candidate = mergeStanding(tx, ref, terms, nowMs);
        if (
          typeof candidate !== "object" ||
          !("issue" in candidate) ||
          candidate.issue !== terms.checkedIssue
        )
          return unchanged;
        const { repo, baseBranch } = terms;
        const { issue, branch } = candidate;
        writeAwaitedRecord(tx, ref, null);
        recordTakeover(
          tx,
          ref,
          { repo, baseBranch, issue, branch, actor: CONFIGURED_MERGE_ACTOR },
          nowMs,
        );
        return changed;
      });
    },

    ...repairPlaceReads(mutate, read, now, held, served),

    /** Hand a pull request over, as it was read right before. Another issue
     * than the recorded one corrects that. The same call again changes nothing. */
    takeOverPull(terms: TakeoverTerms) {
      const { forgeId, repositoryId, repo, baseBranch, actor } = terms;
      [repo, baseBranch, terms.defaultBranch, actor].forEach(identifier);
      const number = safeInteger(terms.number, "pull request number", 1);
      const partition = repoPartition(forgeId, repositoryId);
      const workId = `pull:${forgeId}:${repositoryId}:${number}`;
      const ref = sourceItemOf(workId) ?? { partition, item: pullItem(number) };
      return mutate(partition, ["directory", "work"], (tx) =>
        decide(tx, ref, workId, terms, safeInteger(now(), "Hub clock"), held),
      );
    },
  };
}
