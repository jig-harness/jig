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
import { blockingControls } from "./controls-in-force.ts";
import { roundState } from "./drive-rounds.ts";
import type { RepairServing } from "./host-load.ts";
import { holdsWork } from "./lapse.ts";
import { opensPull } from "./publication.ts";
import { readinessFacts } from "./pull-readiness.ts";
import {
  type EarlierLineHold,
  authoredNumbers,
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
import { observedPlaceWait, recordPlaceWait } from "./round-waits.ts";
import { sourceItemOperations } from "./source-items.ts";
import { itemLinks } from "./source-links.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { targetKey } from "./exclusive-target.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

export interface TakeoverTerms {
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

const KEYS = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]*-\d+(?![A-Za-z0-9])/g;

/** The issues of one repository with this number or tracker key. */
function issuesNamed(
  db: Queries,
  repositoryId: string,
  name: string,
): readonly string[] {
  return db
    .all<{ p: string; item: string }>(
      sql`SELECT i.p,i.item FROM partition_head AS h CROSS JOIN source_item AS i
        WHERE h.p>='tracker:' AND h.p<'tracker;' AND i.p=h.p
          AND i.issue_key=${name} AND i.repo=${repositoryId} ORDER BY i.p,i.item`,
    )
    .flatMap(({ p: partition, item }) => workIdOf({ partition, item }) ?? []);
}

/** The issues that the pull request says it closes, and those whose tracker key
 * its title or its branch carries. */
function issuesStated(
  db: Queries,
  { partition, item, title }: SourceItemView,
  branch: string,
  { forgeId, repositoryId }: TakeoverTerms,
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
  const keys = `${title ?? ""} ${branch}`.match(KEYS) ?? [];
  return [
    ...new Set([
      ...closed,
      ...keys.flatMap((key) =>
        issuesNamed(db, repositoryId, key.toUpperCase()),
      ),
    ]),
  ];
}

/** The work behind the pull request. Without an issue it stands for itself. */
function issueBehind(
  db: Queries,
  item: SourceItemView,
  branch: string,
  terms: TakeoverTerms,
  taken: Takeover | undefined,
): Extract<TakeoverAnswer, { refused: unknown }> | { readonly issue: string } {
  const { forgeId, repositoryId, number, issue: named } = terms;
  if (named === undefined && taken) return { issue: taken.issue };
  const issues =
    named === undefined
      ? issuesStated(db, item, branch, terms)
      : issuesNamed(db, repositoryId, named);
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
  { forgeId: sourceInstanceId, repositoryId }: TakeoverTerms,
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
): TakeoverRefusal | undefined {
  if (!authors) return undefined;
  if (!isAuthor(authors, author)) return "other-author";
  const branch = headBranch?.name ?? "";
  const assumed = { repo, branch, baseBranch, issue, actor: "" };
  if (blockingControls(tx, issue, issue, nowMs).length) return "held";
  return roundState(tx, workId, nowMs, { assumed })?.decision.kind === "round"
    ? undefined
    : "no-work";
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
      const running = runningPlace(db, workId);
      const state = running
        ? undefined
        : roundState(db, workId, nowMs, { served });
      observe?.(
        workId,
        { partition, item: pullItem(Number(number)) },
        state?.waitToRecord ?? null,
      );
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
          const state = roundState(tx, workId, nowMs);
          if (recordPlaceWait(tx, ref, state?.waitToRecord ?? null, nowMs))
            wrote = true;
        }
        return wrote ? changed : unchanged;
      });
      return holdingPlaces(forgeId, repositoryId);
    },
  };
}

export function takeOverOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
  served: RepairServing,
) {
  return {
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
            );
          });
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
