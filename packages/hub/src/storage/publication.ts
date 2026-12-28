// Scope: how far an attempt's result has come on its way to a pull request,
// read from what its host reported and from the effects the Hub admitted.
import {
  itemFacts,
  lacks,
  once,
  type PullOpenings,
  runKey,
} from "./item-facts.ts";
import { type SQL, sql } from "drizzle-orm/sql";
import {
  first,
  isForLists,
  jsonIn,
  type Queries,
  storedInteger,
} from "./connection.ts";
import {
  approvalGrantCurrent,
  liveDecision,
  publicationStarted,
  proposalRecord,
} from "./publication-record.ts";
import { parseStoredJson, repoPartition } from "./records.ts";
import {
  allTaken,
  takenFor,
  takenNumbers,
  takeoverOf,
} from "./pull-takeover.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

/** `waiting` names the approval the owner of the host is asked for. */
export type Publication =
  | {
      readonly state: "waiting";
      readonly approvalId: string;
      /** Absent when the host sent no preview that the Hub could check. */
      readonly previewDigest?: string;
      /** The last approval or withdrawal of this preview. */
      readonly decisionId?: string;
      readonly askedAtMs?: number;
    }
  | { readonly state: "publishing" }
  | { readonly state: "opened"; readonly pullNumber: number };

export type PublicationWithApproval = Publication & {
  readonly approvedBy?: { readonly actor: string; readonly atMs: number };
};

/** A pull request that an attempt's host opened for some work. */
export interface OpenedPull {
  readonly workId: string;
  readonly attempt: number;
  readonly pullId: string;
  /** The repository as the host named it, `owner/name`. */
  readonly repoId: string;
  readonly hostId: string;
}

type ExtractedJson = string | number | bigint | null;

/** The work behind a pull request and the branches it was opened with. */
export interface Opening {
  readonly work_id: string;
  readonly repo: string;
  readonly branch: string;
  readonly baseBranch: string;
}

export interface SharedPullOpenings {
  readonly pulls: readonly OpenedPull[];
  /** Bases of matching effects, including effects without publication details. */
  readonly bases: readonly ExtractedJson[];
  /** Each distinct work and branch pair that opened the pull request. */
  readonly rounds: readonly Opening[];
}

const APPROVAL = /^[a-f0-9]{24}$/;

// The host proves what it opened. After an interruption the owner may have found
// the pull request instead, and the Hub has read it.
const pullNumberIn = (evidence: SQL) => sql`CASE e.status
  WHEN 'confirmed-applied' THEN json_extract(${evidence},'$.appliedProof.forgeRecordId')
  WHEN 'operator-resolved' THEN json_extract(${evidence},'$.operatorDecision.appliedEvidence.targetRef') END`;
export const openedPullNumber = pullNumberIn(sql`e.evidence`);
const madeForgeWrite = sql`e.p='work' AND e.effect_kind='forge.write'
  AND e.status IN ('confirmed-applied','operator-resolved')`;
export const openedPullEffect = sql`${madeForgeWrite}
  AND json_extract(e.target_body,'$.action')='pr-open' AND ${openedPullNumber} IS NOT NULL`;

const listedNumber = pullNumberIn(jsonIn(true, sql`e.evidence`));
const listedEffect = sql`${madeForgeWrite}
  AND json_extract(${jsonIn(true, sql`e.target_body`)},'$.action')='pr-open' AND ${listedNumber} IS NOT NULL`;

/** How a statement over many items finds what opened a pull request. One for
 * the lists passes over a damaged write, which `unreadWrite` finds. */
export const openingsFor = (lists: boolean) =>
  lists
    ? { number: listedNumber, effect: listedEffect }
    : { number: openedPullNumber, effect: openedPullEffect };

/** A damaged write that may have opened a pull request, or may still turn out
 * to have. */
export const unreadWrite = sql`effect_kind='forge.write'
  AND status IN ('confirmed-applied','operator-resolved','possibly-sent','escalated')
  AND NOT (json_valid(target_body) AND json_valid(evidence))`;

/** Whether this work has such a write. A prepared item knows it already. */
export const hasUnreadWrite = (db: Queries, workId: string): boolean =>
  itemFacts(db)?.work.get(workId)?.unreadWrite ??
  first(
    db,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND ${unreadWrite} LIMIT 1`,
  ) !== undefined;

/** The points that a reply was made to. A reply is a comment of its own, so a
 * thread says something new only once it has more than that one. */
export function answeredPoints(
  db: Queries,
  workId: string,
): ReadonlyMap<string, number> {
  if (lacks(db, workId, "forgeWrite")) return new Map();
  return new Map(
    db
      .all<{ id: string; revision: bigint }>(
        sql`SELECT json_extract(target_body,'$.threadId') AS id,
          max(json_extract(target_body,'$.threadRevision')) AS revision
          FROM effect WHERE p='work' AND work_id=${workId} AND effect_kind='forge.write'
          AND json_extract(target_body,'$.action')='reply-thread' AND ${madeEffect} GROUP BY 1`,
      )
      .map(({ id, revision }) => [id, Number(revision) + 1]),
  );
}

/** Matches `pr-open` effects whose offer targets `forge`/`repository`, whether
 * the opening issue lives on that forge or an external tracker such as Linear. */
export function opensPullInRepo(forge: string | SQL, repository: string | SQL) {
  return sql`(e.work_id LIKE ('issue:' || ${forge} || ':' || ${repository} || ':%')
    OR (e.work_id LIKE 'issue:%' AND e.work_id NOT LIKE ('issue:' || ${forge} || ':%')
      AND EXISTS (
        SELECT 1 FROM attempt_recovery AS r
        JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
        JOIN json_each(o.payload,'$.targets') AS t
        WHERE r.p=e.p AND r.work_id=e.work_id AND r.attempt_no=e.attempt_no
          AND json_extract(t.value,'$.kind')='branch'
          AND json_extract(json_extract(t.value,'$.id'),'$[0]')=${forge}
          AND json_extract(json_extract(t.value,'$.id'),'$[1]')=${repository}
      )))`;
}

/** The numbers of the pull requests of one repository that the Hub looks after:
 * its attempts opened them, or an owner handed them over. */
export const managedNumbers = (forge: string, repository: string) =>
  sql`SELECT ${openedPullNumber} AS number FROM effect AS e
    WHERE ${openedPullEffect} AND ${opensPullInRepo(forge, repository)}
    UNION ${takenNumbers(repoPartition(forge, repository))}`;

/** The repositories the Hub keeps a partition for, as `opensPullInRepo` names
 * them. */
export const repoScopes = sql`SELECT p,json_extract(substr(p,6),'$[0]') AS forge,
  json_extract(substr(p,6),'$[1]') AS repo FROM partition_head
  WHERE p>='repo:' AND p<'repo;'`;

/** Every effect that opened a pull request in one of `scopes`, read in one
 * pass over the effects: the effect is the outer loop, so each of its rows is
 * read once whatever the number of repositories. */
export const openingsIn = (
  scopes: SQL,
  { number, effect }: ReturnType<typeof openingsFor>,
) =>
  sql`SELECT s.p,s.forge,s.repo,e.rowid AS effect,${number} AS number
    FROM effect AS e CROSS JOIN (${scopes}) AS s
    WHERE ${effect} AND ${opensPullInRepo(sql`s.forge`, sql`s.repo`)}`;

const openingsKey = (forge: string, repository: string) =>
  JSON.stringify(["pull-openings", forge, repository]);

/** The effects that opened each pull request of one repository, by its number.
 * No index leads to them, so finding one reads every effect. A pinned reader
 * finds those of every repository it has a partition for at once. */
function pinnedOpenings(
  db: Queries,
  pinned: NonNullable<Queries["pinned"]>,
  forge: string,
  repository: string,
): ReadonlyMap<string, readonly number[]> {
  const key = openingsKey(forge, repository);
  const known = pinned.get(key);
  if (known) return known as ReadonlyMap<string, readonly number[]>;
  const all = !pinned.has("pull-openings");
  pinned.set("pull-openings", true);
  const scopes = all ? db.all<{ forge: string; repo: string }>(repoScopes) : [];
  const found = new Map<string, Map<string, number[]>>(
    scopes.map(({ forge, repo }) => [openingsKey(forge, repo), new Map()]),
  );
  const asked = sql`SELECT NULL AS p,${forge} AS forge,${repository} AS repo`;
  const listed = found.has(key);
  if (!listed) found.set(key, new Map());
  const rows = db.all<{
    forge: string;
    repo: string;
    effect: bigint;
    number: ExtractedJson;
  }>(
    openingsIn(
      !scopes.length
        ? asked
        : listed
          ? repoScopes
          : sql`${repoScopes} UNION ALL ${asked}`,
      openingsFor(isForLists(db)),
    ),
  );
  for (const { forge: f, repo, effect, number } of rows) {
    // The predicate for one pull request compares the number as text.
    if (typeof number !== "string") continue;
    const byNumber = found.get(openingsKey(f, repo));
    if (!byNumber) continue;
    const effects = byNumber.get(number) ?? [];
    effects.push(storedInteger(effect, "effect row"));
    byNumber.set(number, effects);
  }
  for (const [each, byNumber] of found)
    if (!pinned.has(each)) pinned.set(each, byNumber);
  return pinned.get(key) as ReadonlyMap<string, readonly number[]>;
}

/** The rows of the effects that opened this pull request, for a pinned reader. */
export function openingRows(
  db: Queries,
  workId: string,
): readonly number[] | undefined {
  const [kind, forge = "", repository = "", number = ""] = workId.split(":");
  return kind === "pull" && db.pinned
    ? (pinnedOpenings(db, db.pinned, forge, repository).get(number) ?? [])
    : undefined;
}

/** Matches the effect that opened the pull request of this work ID. Ask for
 * nothing else of `e.p`: SQLite would then walk the partition instead of
 * taking the rows a pinned reader names. */
export function opensPull(db: Queries, workId: string) {
  const [kind, forge = "", repository = "", number = ""] = workId.split(":");
  const effects = openingRows(db, workId);
  if (effects)
    return sql`e.rowid IN (SELECT value FROM json_each(${JSON.stringify(effects)}))`;
  const opened = openingsFor(isForLists(db));
  return kind === "pull"
    ? sql`${opened.effect} AND ${opened.number}=${number}
        AND ${opensPullInRepo(forge, repository)}`
    : sql`0`;
}

/** The base that this pull request was opened against, or had when an owner
 * handed it over. */
export const openingBase = (
  db: Queries,
  ref: SourceItemRef,
): string | undefined =>
  takeoverOf(db, ref)?.baseBranch ??
  first<{ base: string }>(
    db,
    sql`SELECT json_extract(e.target_body,'$.baseBranch') AS base FROM effect AS e
      WHERE ${opensPull(db, workIdOf(ref) ?? "")} LIMIT 1`,
  )?.base;

/** Whether the observed comparison still targets the base we opened or took
 * over. An external pull request has no managed base to match. */
export function matchesOpeningBase(
  db: Queries,
  ref: SourceItemRef,
  observedBase: string | null | undefined,
  opened?: SharedPullOpenings,
): boolean {
  const taken = takeoverOf(db, ref);
  if (taken) return taken.baseBranch === observedBase;
  const workId = workIdOf(ref) ?? "";
  const known = opened ?? itemFacts(db)?.openings.get(workId);
  if (known)
    return known.bases.every((base) => base === (observedBase ?? null));
  const opening = opensPull(db, workId);
  return !first(
    db,
    sql`SELECT 1 FROM effect AS e WHERE ${opening}
    AND json_extract(e.target_body,'$.baseBranch') IS NOT ${observedBase ?? null} LIMIT 1`,
  );
}

/** An effect that its proof or its owner says was made. */
export const madeEffect = sql`(status='confirmed-applied' OR (status='operator-resolved'
  AND json_extract(evidence,'$.operatorDecision.decision')='applied'))`;

export interface AgentRun {
  readonly startedAtMs: number;
  /** Absent while it runs, and when nobody saw how it ended. */
  readonly endedAtMs?: number;
  readonly model?: string;
  readonly account?: string;
}

export const agentRunFields = sql`json_extract(evidence,'$.startedAtMs') AS started,
    json_extract(evidence,'$.appliedProof.exitedAtMs') AS ended,
    json_extract(target_body,'$.model') AS model`;

export interface AgentRunRow {
  readonly started: bigint | null;
  readonly ended: bigint | null;
  readonly model: string | null;
  readonly account?: string | null;
}

export function agentRunFrom({
  started,
  ended,
  model,
  account,
}: AgentRunRow): AgentRun | undefined {
  return started === null
    ? undefined
    : {
        startedAtMs: storedInteger(started, "agent start"),
        ...(ended === null
          ? {}
          : { endedAtMs: storedInteger(ended, "agent end") }),
        ...(model?.trim() ? { model } : {}),
        ...(account ? { account } : {}),
      };
}

/** When the agent of an attempt ran, as its host proved it. Undefined without
 * proof of its start: a grant or an admission is none. */
export function agentRunOf(
  db: Queries,
  workId: string,
  attempt: number,
): AgentRun | undefined {
  const known = itemFacts(db)?.runs.get(runKey(workId, attempt));
  if (known !== undefined) return known ? agentRunFrom(known) : undefined;
  const row = first<AgentRunRow>(
    db,
    sql`SELECT ${agentRunFields}, json_extract(target_body,'$.route.account') AS account
      FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
        AND effect_kind='launch' AND json_extract(evidence,'$.startedAtMs') IS NOT NULL
      ORDER BY started DESC,consumed_ms DESC,reservation DESC LIMIT 1`,
  );
  return row && agentRunFrom(row);
}

/** Count each repair attempt whose host proved it started. */
export function startedRepairRounds(db: Queries, pullId: string) {
  if (lacks(db, pullId, "effect")) return { count: 0, firstAtMs: null };
  const rounds = first<{ count: bigint; first: bigint | null }>(
    db,
    sql`SELECT count(DISTINCT attempt_no) AS count, min(json_extract(evidence,'$.startedAtMs')) AS first FROM effect
      WHERE p='work' AND work_id=${pullId} AND effect_kind='launch' AND json_extract(evidence,'$.startedAtMs') IS NOT NULL
      AND json_extract(target_body,'$.workflow') IN ('ci.repair','conflict.resolve','review.respond')`,
  );
  return {
    count: storedInteger(rounds?.count ?? 0n, "repair rounds"),
    firstAtMs: rounds?.first == null ? null : Number(rounds.first),
  };
}

const pullNumber = (recordId: ExtractedJson) =>
  /^[1-9]\d{0,14}$/.test(String(recordId)) ? Number(recordId) : undefined;

export const publicationBranch = sql`(SELECT json_extract(t.value,'$.id') FROM attempt_recovery AS r
  JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
  JOIN json_each(o.payload,'$.targets') AS t
  WHERE r.p=e.p AND r.work_id=e.work_id AND r.attempt_no=e.attempt_no
    AND json_extract(t.value,'$.kind')='branch'
    AND EXISTS (
      SELECT 1 FROM partition_head AS ph
      WHERE ph.p='repo:' || json_array(
        json_extract(json_extract(t.value,'$.id'),'$[0]'),
        json_extract(json_extract(t.value,'$.id'),'$[1]')
      )
    ) LIMIT 1)`;

/** Undefined until the attempt has a result. */
export function publicationOf(
  db: Queries,
  workId: string,
  attempt: number,
  proposal: string | null,
  nowMs: number,
  generation: number,
): PublicationWithApproval | undefined {
  const opened = first<{ number: string | null }>(
    db,
    sql`SELECT ${openedPullNumber} AS number FROM effect AS e
      WHERE ${openedPullEffect} AND e.work_id=${workId} AND e.attempt_no=${attempt}`,
  );
  const number = pullNumber(opened?.number ?? null);
  const stored = proposalRecord(proposal);
  const decision = stored?.decision;
  const approvedBy =
    decision?.state === "approved" &&
    ((liveDecision(decision, nowMs, generation) &&
      approvalGrantCurrent(db, decision, nowMs)) ||
      publicationStarted(db, workId, attempt, decision.id))
      ? { approvedBy: { actor: decision.actor, atMs: decision.recordedAtMs } }
      : {};
  if (number !== undefined)
    return { state: "opened", pullNumber: number, ...approvedBy };
  if (proposal === null) return undefined;
  const { approvalId } = parseStoredJson(proposal) as { approvalId?: unknown };
  // The host asks for its first publication write only once its owner has
  // approved. A pickup attempt's pre-launch tracker claim is not publication.
  const asked = first(
    db,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId}
      AND attempt_no=${attempt} AND effect_kind<>'launch'
      AND NOT (work_id LIKE 'issue:%' AND effect_kind='tracker.write')
      AND (status<>'confirmed-absent' OR json_extract(evidence,'$.unusedAdmission') IS NOT 1)
      AND (json_extract(target_body,'$.publicationDecisionId') IS NULL OR consumed_ms IS NOT NULL)
      LIMIT 1`,
  );
  return !asked && typeof approvalId === "string" && APPROVAL.test(approvalId)
    ? {
        state: "waiting",
        approvalId,
        ...(stored?.publicationPreview
          ? { previewDigest: stored.publicationPreview.digest }
          : {}),
        ...(decision ? { decisionId: decision.id } : {}),
        ...(stored?.recordedAtMs === undefined
          ? {}
          : { askedAtMs: stored.recordedAtMs }),
        ...approvedBy,
      }
    : { state: "publishing", ...approvedBy };
}

/** A pull request that the Hub looks after. No attempt opened one that an owner
 * handed over. */
export type ManagedPull = Pick<OpenedPull, "workId" | "pullId" | "repoId"> &
  Partial<Pick<OpenedPull, "attempt" | "hostId">>;

/** The pull requests that attempts opened for this item or that were taken over
 * for it, or the work behind it when it is one. Supports both forge-hosted
 * issues and external tracker issues whose offer targeted a configured forge
 * repository. */
export function managedPulls(
  db: Queries,
  ref: SourceItemRef,
  opened?: readonly OpenedPull[],
): readonly ManagedPull[] {
  const id = workIdOf(ref);
  if (id === undefined) return [];
  const own = takeoverOf(db, ref);
  const taken = own ? [{ ...own, pullId: id }] : takenFor(db, id);
  const openings = opened ?? readOpenedPulls(db, id);
  return [
    ...openings.map(({ workId, attempt, pullId, repoId, hostId }) => ({
      workId,
      attempt,
      pullId,
      repoId,
      hostId,
    })),
    ...taken.map(({ pullId, issue: workId, repo: repoId }) => ({
      workId,
      pullId,
      repoId,
    })),
  ];
}

/** Every effect that opened a pull request, by its number and by the work that
 * did. No index leads to them, so a pinned reader looks through them once. */
const openingEffects = (db: Queries) =>
  once(db, ["opening-effects"], () => {
    const found = new Map<string, number[]>();
    const { number: opened, effect: opening } = openingsFor(isForLists(db));
    // An ID is compared with the number as text, so one stored as a number
    // is not found by it.
    for (const { effect, work_id, number } of db.all<{
      effect: bigint;
      work_id: string;
      number: ExtractedJson;
    }>(
      sql`SELECT e.rowid AS effect,e.work_id,${opened} AS number
        FROM effect AS e WHERE ${opening}`,
    ))
      for (const key of typeof number === "string"
        ? [work_id, number]
        : [work_id]) {
        const effects = found.get(key) ?? [];
        effects.push(storedInteger(effect, "effect row"));
        found.set(key, effects);
      }
    return found;
  });

const isWorkOf = (ids: readonly string[]) =>
  sql`e.work_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** Alone, the work leads to its effects by an index. */
const opensForWork = (ids: readonly string[], lists = false) =>
  sql`${openingsFor(lists).effect} AND ${isWorkOf(ids)}`;

/** Matches the effects that opened one of these pull requests, or any for this
 * work. */
function opensAmong(
  db: Queries,
  ids: readonly string[],
  numbers: readonly string[],
) {
  if (!db.pinned) {
    return numbers.length
      ? sql`${openedPullEffect} AND (${isWorkOf(ids)}
          OR ${openedPullNumber} IN (SELECT value FROM json_each(${JSON.stringify(numbers)})))`
      : opensForWork(ids);
  }
  const effects = openingEffects(db);
  const rows = [...ids, ...numbers].flatMap((key) => effects.get(key) ?? []);
  return sql`e.rowid IN (SELECT value FROM json_each(${JSON.stringify([...new Set(rows)])}))`;
}

/** `managedPulls` of many items, in two reads however many there are. */
export function managedPullsOf(
  db: Queries,
  ids: readonly string[],
): ReadonlyMap<string, readonly ManagedPull[]> {
  const numbers = ids.flatMap((id) =>
    id.startsWith("pull:") ? [id.slice(id.lastIndexOf(":") + 1)] : [],
  );
  const opened = openedPullsBy(db, opensAmong(db, ids, numbers));
  const taken = allTaken(db).map(({ pullId, issue: workId, repo: repoId }) => ({
    workId,
    pullId,
    repoId,
  }));
  return managedAmong(ids, opened, taken);
}

type TakenPull = Pick<ManagedPull, "workId" | "pullId" | "repoId">;

/** The opened and taken pull requests of each item. Each list is looked
 * through once, whatever the number of items. */
export function managedAmong(
  ids: readonly string[],
  opened: readonly OpenedPull[],
  taken: readonly TakenPull[],
): ReadonlyMap<string, readonly ManagedPull[]> {
  const openedByPull = positions(opened, ({ pullId }) => [pullId]);
  const openedByWork = positions(opened, ({ workId }) => [workId]);
  // An issue's own repository counts for its pull request too, also when its
  // offer named another one. No part of an ID holds a colon, so the forge, the
  // repository and the number joined by colons name one pull request.
  const openedInScope = positions(opened, ({ workId, pullId }) => {
    const [kind, forge, repository, ...rest] = workId.split(":");
    const end = pullId.lastIndexOf(":");
    return kind === "issue" && rest.length && end >= 0
      ? [`${forge}:${repository}:${pullId.slice(end + 1)}`]
      : [];
  });
  const takenByPull = positions(taken, ({ pullId }) => [pullId]);
  const takenByWork = positions(taken, ({ workId }) => [workId]);
  return new Map(
    ids.map((id) => {
      const [kind, forge, repository, number] = id.split(":");
      const own =
        kind === "pull"
          ? inOrder(opened, [
              openedByPull.get(id),
              openedInScope.get(`${forge}:${repository}:${number}`),
            ]).map((pull) => ({ ...pull, pullId: id }))
          : inOrder(opened, [openedByWork.get(id)]);
      return [
        id,
        [
          ...own,
          ...inOrder(taken, [
            (kind === "pull" ? takenByPull : takenByWork).get(id),
          ]),
        ],
      ] as const;
    }),
  );
}

/** Where each key stands in the rows. */
function positions<T>(
  rows: readonly T[],
  keysOf: (row: T) => readonly string[],
): ReadonlyMap<string, readonly number[]> {
  const at = new Map<string, number[]>();
  rows.forEach((row, n) => {
    for (const key of keysOf(row)) {
      const found = at.get(key);
      if (found) found.push(n);
      else at.set(key, [n]);
    }
  });
  return at;
}

/** The rows at these places, once each, in the order of the rows. */
function inOrder<T>(
  rows: readonly T[],
  places: readonly (readonly number[] | undefined)[],
): T[] {
  const all = places.flatMap((found) => found ?? []);
  return [...new Set(all)].sort((a, b) => a - b).map((n) => rows[n] as T);
}

/** Every pull request that an attempt opened, in one read. */
export const allOpenedPulls = (db: Queries): readonly OpenedPull[] =>
  readOpenedPulls(db);

/** Pulls opened by effects in one bounded `rowid` slice. */
export const openedPullsInRange = (db: Queries, after: number, until: number) =>
  openedPullsOf(
    db.all<OpeningRow>(
      sql`SELECT e.work_id,e.attempt_no,e.reservation,${openedPullNumber} AS number,
          json_extract(e.target_body,'$.repo') AS repo,a.host_id,
          ${publicationBranch} AS branch_target,NULL AS base_branch,NULL AS head_branch
        FROM effect AS e NOT INDEXED CROSS JOIN attempt AS a
          ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
        WHERE ${openedPullEffect} AND e.rowid>${after} AND e.rowid<=${until}
        ORDER BY e.rowid`,
    ),
  );

/** `allOpenedPulls`, with a pause after each part of the effects. Only a reader
 * that is pinned to one position may let others in there. */
export function* openedPullsInParts(
  db: Queries,
  part = READ_PART,
): Generator<void, readonly OpenedPull[]> {
  const opened: OpenedPull[] = [];
  let sought = openedPullEffect;
  for (;;) {
    const rows = readOpeningRows(db, sought, false, part);
    opened.push(...openedPullsOf(rows));
    const last = rows.at(-1);
    if (!last || rows.length < part) return opened;
    yield;
    sought = sql`${openedPullEffect} AND (e.work_id,e.attempt_no,e.reservation)
      >(${last.work_id},${last.attempt_no},${last.reservation})`;
  }
}

/** Pulls opened by these work orders, including orders whose own item is a pull. */
export const openedByWork = (
  db: Queries,
  workIds: readonly string[],
): readonly OpenedPull[] => openedPullsBy(db, opensAmong(db, workIds, []));

/** The most rows that a read which gives way takes in one statement. */
export const READ_PART = 500;

/** The same pulls, found by the index of the work. A pinned reader walks the
 * effects once for `openedByWork`, which a few works are not worth. Health keeps
 * what this answers, so it is strict on every connection. */
export const openedByIndex = (
  db: Queries,
  workIds: readonly string[],
): readonly OpenedPull[] => openedPullsBy(db, opensForWork(workIds));

/** The same for the roster of the active work, which may pass over damage. */
export const listedOpenings = (
  db: Queries,
  workIds: readonly string[],
): readonly OpenedPull[] =>
  openedPullsBy(db, opensForWork(workIds, isForLists(db)));

interface OpeningRow {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly reservation: string;
  readonly number: ExtractedJson;
  readonly repo: string | null;
  readonly host_id: string | null;
  readonly branch_target: string | null;
  readonly base_branch: ExtractedJson;
  readonly head_branch: ExtractedJson;
}

// The repository batch retains effects with no attempt to compare their bases.
// The effects lead to their attempts. Without statistics SQLite may go the
// other way, which reads every attempt to find those of a few effects.
function readOpeningRows(
  db: Queries,
  sought: SQL,
  repositoryBatch = false,
  limit?: number,
) {
  return db.all<OpeningRow>(
    sql`SELECT e.work_id,e.attempt_no,e.reservation,${openedPullNumber} AS number,
        json_extract(e.target_body,'$.repo') AS repo,a.host_id,
        ${repositoryBatch ? sql`NULL` : publicationBranch} AS branch_target,
        ${repositoryBatch ? sql`json_extract(e.target_body,'$.baseBranch')` : sql`NULL`} AS base_branch,
        ${repositoryBatch ? sql`json_extract(e.target_body,'$.headBranch')` : sql`NULL`} AS head_branch
      FROM effect AS e ${repositoryBatch ? sql`LEFT JOIN` : sql`CROSS JOIN`} attempt AS a
        ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
      WHERE ${sought} ORDER BY e.work_id,e.attempt_no,e.reservation
      ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}`,
  );
}

function openedPullOf(
  row: Omit<OpeningRow, "reservation">,
  pullId: string,
): OpenedPull | undefined {
  if (!row.repo || row.host_id === null) return undefined;
  return {
    workId: row.work_id,
    attempt: storedInteger(row.attempt_no, "attempt.attempt_no", 1),
    pullId,
    repoId: row.repo,
    hostId: row.host_id,
  };
}

const sameOpening = (a: Opening, b: Opening) =>
  a.work_id === b.work_id &&
  a.repo === b.repo &&
  a.branch === b.branch &&
  a.baseBranch === b.baseBranch;

/** Group one repository's opening effects using the same scope as a lookup
 * by pull ID, including attempts on issues from an external tracker. */
export function openedPullsIn(
  db: Queries,
  forge: string,
  repository: string,
): ReadonlyMap<string, SharedPullOpenings> {
  const found = new Map<
    string,
    {
      pulls: OpenedPull[];
      bases: ExtractedJson[];
      rounds: Opening[];
    }
  >();
  for (const row of readOpeningRows(
    db,
    sql`${openedPullEffect} AND ${opensPullInRepo(forge, repository)}`,
    true,
  )) {
    // The single-pull predicate compares the extracted number with text.
    if (typeof row.number !== "string") continue;
    const number = pullNumber(row.number);
    if (number === undefined) continue;
    const pullId = `pull:${forge}:${repository}:${number}`;
    let openings = found.get(pullId);
    if (!openings) {
      openings = { pulls: [], bases: [], rounds: [] };
      found.set(pullId, openings);
    }
    openings.bases.push(row.base_branch);
    const round = {
      work_id: row.work_id,
      repo: row.repo?.toLowerCase() ?? null,
      branch: row.head_branch,
      baseBranch: row.base_branch,
    } as Opening;
    if (!openings.rounds.some((known) => sameOpening(known, round)))
      openings.rounds.push(round);
    const opened = openedPullOf(row, pullId);
    if (opened) openings.pulls.push(opened);
  }
  return found;
}

/** The effects that opened each of these pull requests, in one read however
 * many there are. Only for a reader that `openingRows` answers. */
export function readPullOpenings(
  db: Queries,
  pullIds: readonly string[],
): ReadonlyMap<string, PullOpenings> {
  const effects = new Map(
    pullIds.map((id) => [id, openingRows(db, id) ?? []] as const),
  );
  const asked = [...effects.values()].flat();
  const rows = asked.length
    ? db.all<
        Omit<OpeningRow, "branch_target" | "reservation"> & {
          effect: bigint;
          name: string;
          branch: string;
        }
      >(
        sql`SELECT e.rowid AS effect,e.work_id,e.attempt_no,${openedPullNumber} AS number,
            json_extract(e.target_body,'$.repo') AS repo,a.host_id,
            lower(json_extract(e.target_body,'$.repo')) AS name,
            json_extract(e.target_body,'$.headBranch') AS branch,
            json_extract(e.target_body,'$.baseBranch') AS base_branch
          FROM effect AS e LEFT JOIN attempt AS a
            ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
          WHERE e.rowid IN (SELECT value FROM json_each(${JSON.stringify(asked)}))
          ORDER BY e.work_id,e.attempt_no`,
      )
    : [];
  return new Map(
    [...effects].map(([id, own]) => {
      const mine = rows.filter(({ effect }) => own.includes(Number(effect)));
      const ways = mine.map(({ work_id, name, branch, base_branch }) => ({
        work_id,
        repo: name,
        branch,
        baseBranch: base_branch as string,
      }));
      return [
        id,
        {
          pulls: mine.flatMap(
            (row) => openedPullOf({ ...row, branch_target: null }, id) ?? [],
          ),
          bases: mine.map(({ base_branch }) => base_branch),
          ways: [
            ...new Map(ways.map((way) => [JSON.stringify(way), way])).values(),
          ],
        },
      ];
    }),
  );
}

function pullIdFromOpening(row: OpeningRow): string | undefined {
  const [, workSource, workScope] = row.work_id.split(":");
  const branch = row.branch_target
    ? (parseStoredJson(row.branch_target) as readonly unknown[])
    : undefined;
  const forge = typeof branch?.[0] === "string" ? branch[0] : workSource;
  const repository = typeof branch?.[1] === "string" ? branch[1] : workScope;
  const number = pullNumber(row.number);
  const id = `pull:${forge}:${repository}:${number}`;
  return sourceItemOf(id) ? id : undefined;
}

const preparedPulls = (db: Queries, id: string) => {
  const facts = itemFacts(db);
  return facts?.openings.get(id)?.pulls ?? facts?.opened.get(id);
};

const openedPullsBy = (db: Queries, sought: SQL, pullId?: string) =>
  openedPullsOf(readOpeningRows(db, sought), pullId);

const openedPullsOf = (rows: readonly OpeningRow[], pullId?: string) =>
  rows.flatMap((row) => {
    const openedId = pullId ?? pullIdFromOpening(row);
    const opened = openedId && openedPullOf(row, openedId);
    return opened ? [opened] : [];
  });

function readOpenedPulls(db: Queries, id?: string): readonly OpenedPull[] {
  const known = id === undefined ? undefined : preparedPulls(db, id);
  if (known) return known;
  const pullId = id?.startsWith("pull:") ? id : undefined;
  const sought = pullId
    ? opensPull(db, pullId)
    : id === undefined
      ? openedPullEffect
      : sql`${openedPullEffect} AND e.work_id=${id}`;
  return openedPullsBy(db, sought, pullId);
}
