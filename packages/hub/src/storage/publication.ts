// Scope: how far an attempt's result has come on its way to a pull request,
// read from what its host reported and from the effects the Hub admitted.
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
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
  /** The base branch the opening effect named, if any. */
  readonly baseBranch?: string | null;
}

const APPROVAL = /^[a-f0-9]{24}$/;

// The host proves what it opened. After an interruption the owner may have found
// the pull request instead, and the Hub has read it.
export const openedPullNumber = sql`CASE e.status
  WHEN 'confirmed-applied' THEN json_extract(e.evidence,'$.appliedProof.forgeRecordId')
  WHEN 'operator-resolved' THEN json_extract(e.evidence,'$.operatorDecision.appliedEvidence.targetRef') END`;
export const openedPullEffect = sql`e.p='work' AND e.effect_kind='forge.write'
  AND e.status IN ('confirmed-applied','operator-resolved')
  AND json_extract(e.target_body,'$.action')='pr-open' AND ${openedPullNumber} IS NOT NULL`;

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

/** Matches the effect that opened the pull request of this work ID. */
export function opensPull(workId: string) {
  const [kind, forge = "", repository = "", number = ""] = workId.split(":");
  return kind === "pull"
    ? sql`${openedPullEffect} AND ${openedPullNumber}=${number}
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
      WHERE ${opensPull(workIdOf(ref) ?? "")} LIMIT 1`,
  )?.base;

/** Whether the observed comparison still targets the base we opened or took
 * over. An external pull request has no managed base to match. */
export function matchesOpeningBase(
  db: Queries,
  ref: SourceItemRef,
  observedBase: string | null | undefined,
  opened?: readonly OpenedPull[],
): boolean {
  const taken = takeoverOf(db, ref);
  if (taken) return taken.baseBranch === observedBase;
  if (opened) {
    return !opened.some(
      (opening) => (opening.baseBranch ?? null) !== (observedBase ?? null),
    );
  }
  const opening = opensPull(workIdOf(ref) ?? "");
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

interface AgentRunRow {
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

const pullNumber = (recordId: string | null) =>
  recordId && /^[1-9]\d{0,14}$/.test(recordId) ? Number(recordId) : undefined;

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

/** `managedPulls` of many items, in two reads however many there are. */
export function managedPullsOf(
  db: Queries,
  ids: readonly string[],
): ReadonlyMap<string, readonly ManagedPull[]> {
  const numbers = ids.flatMap((id) =>
    id.startsWith("pull:") ? [id.slice(id.lastIndexOf(":") + 1)] : [],
  );
  const opened = readOpenedPulls(
    db,
    undefined,
    sql`(e.work_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
      OR ${openedPullNumber} IN (SELECT value FROM json_each(${JSON.stringify(numbers)})))`,
  );
  const taken = allTaken(db).map(({ pullId, issue: workId, repo: repoId }) => ({
    workId,
    pullId,
    repoId,
  }));
  return new Map(
    ids.map((id) => {
      const [kind, forge, repository, number] = id.split(":");
      // An issue's own repository counts for its pull request too, also when
      // its offer named another one.
      const openedBy = ({ workId, pullId }: OpenedPull) =>
        pullId === id ||
        (workId.startsWith(`issue:${forge}:${repository}:`) &&
          pullId.endsWith(`:${number}`));
      const own =
        kind === "pull"
          ? opened.filter(openedBy).map((pull) => ({ ...pull, pullId: id }))
          : opened.filter(({ workId }) => workId === id);
      return [
        id,
        [
          ...own,
          ...taken.filter(({ workId, pullId }) =>
            kind === "pull" ? pullId === id : workId === id,
          ),
        ],
      ] as const;
    }),
  );
}

/** Every pull request that an attempt opened, in one read. */
export const allOpenedPulls = (db: Queries): readonly OpenedPull[] =>
  readOpenedPulls(db);

/** Group one repository's opening effects using the same scope as a lookup
 * by pull ID, including attempts on issues from an external tracker. */
export function openedPullsIn(db: Queries, forge: string, repository: string) {
  const found = new Map<string, OpenedPull[]>();
  for (const pull of readOpenedPulls(db, undefined, sql`1`, [
    forge,
    repository,
  ])) {
    const previous = found.get(pull.pullId);
    if (previous) previous.push(pull);
    else found.set(pull.pullId, [pull]);
  }
  return found;
}

function readOpenedPulls(
  db: Queries,
  id?: string,
  among = sql`1`,
  scope?: readonly [string, string],
): readonly OpenedPull[] {
  const [kind, forge = "", repository = "", number = ""] =
    id?.split(":") ?? (scope ? ["pull", ...scope] : []);
  const sought =
    kind === "pull"
      ? sql`${id === undefined ? sql`1` : sql`${openedPullNumber}=${number}`}
          AND ${opensPullInRepo(forge, repository)}`
      : id === undefined
        ? among
        : sql`e.work_id=${id}`;
  const found =
    kind === "pull" && id !== undefined
      ? (pullId: string) => pullId === id
      : sourceItemOf;
  return db
    .all<{
      work_id: string;
      attempt_no: bigint;
      number: string | null;
      repo: string | null;
      host_id: string;
      branch_target: string | null;
      base_branch: string | null;
    }>(
      sql`SELECT e.work_id,e.attempt_no,${openedPullNumber} AS number,json_extract(e.target_body,'$.repo') AS repo,a.host_id,
          ${publicationBranch} AS branch_target,json_extract(e.target_body,'$.baseBranch') AS base_branch
        FROM effect AS e JOIN attempt AS a
          ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
        WHERE ${openedPullEffect} AND ${sought} ORDER BY e.work_id,e.attempt_no`,
    )
    .flatMap(
      ({
        work_id: workId,
        attempt_no,
        number: recordId,
        repo,
        host_id,
        branch_target,
        base_branch,
      }) => {
        const attempt = storedInteger(attempt_no, "attempt.attempt_no", 1);
        const [, workSource, workScope] = workId.split(":");
        const branchParts = branch_target
          ? (parseStoredJson(branch_target) as readonly unknown[])
          : undefined;
        const source =
          kind === "pull"
            ? forge
            : typeof branchParts?.[0] === "string"
              ? branchParts[0]
              : workSource;
        const scope =
          kind === "pull"
            ? repository
            : typeof branchParts?.[1] === "string"
              ? branchParts[1]
              : workScope;
        const opened = pullNumber(recordId);
        const pullId = `pull:${source}:${scope}:${opened}`;
        return opened !== undefined && repo && found(pullId)
          ? [
              {
                workId,
                attempt,
                pullId,
                repoId: repo,
                hostId: host_id,
                baseBranch:
                  typeof base_branch === "string" ? base_branch : null,
              },
            ]
          : [];
      },
    );
}
