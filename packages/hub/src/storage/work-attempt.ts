// Scope: the newest attempt of a Work row and what its host reported of it.
import {
  distinctWrites,
  type FollowupWrite,
  leadingWrites,
} from "@jig/protocol/followup-writes";
import { lacks } from "./item-facts.ts";
import {
  publicationRefusals,
  UNKNOWN_PUBLICATION_REFUSAL,
} from "@jig/protocol/publication-preview";
import { sql } from "drizzle-orm/sql";
import { ATTEMPT_CONTACT } from "./attempt-contact.ts";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { STOPPED, writeUnderWay } from "./lapse.ts";
import {
  type AgentRun,
  agentRunOf,
  type PublicationWithApproval,
  publicationOf,
} from "./publication.ts";
import { proposalRecord } from "./publication-record.ts";
import { ASKED } from "./question-record.ts";
import { LAUNCH_PAYER } from "./launch-payer.ts";
import { STAND_IN } from "./stand-in.ts";
import {
  answeredNext,
  openQuestion,
  type StoredQuestion,
} from "./questions.ts";
import { parseStoredJson } from "./records.ts";
import { RELEASED_BEFORE_START, UNFUNDED } from "./unstarted.ts";

export interface WorkAttempt {
  readonly number: number;
  readonly hostId: string;
  readonly lastContactAtMs?: number;
  readonly leaseExpiresAtMs: number;
  /** How it ended, or null while it is open. */
  readonly terminal: string | null;
  /** The model its agent runs. Absent until the agent was started. */
  readonly model?: string;
  /** Execution place reported with the result, when known. */
  readonly executionPlace?: string;
  readonly runnerChoice?: string;
  /** Every runner and account that a launch of it named. */
  readonly launchNames?: readonly string[];
  readonly refusal?: string;
  /** Released before its agent started: no work was done. */
  readonly releasedBeforeStart?: true;
  /** Why its account may not pay, when that kept its agent from starting. */
  readonly payerRefusal?: string;
  /** Why another payer's account runs its agent, while it does. */
  readonly standIn?: string;
  /** The decline the host reported for a failed attempt. */
  readonly attemptDecline?: string | null;
  /** A repair round failed, and its host said nothing of why. */
  readonly gaveNoReason?: true;
  /** Safe catalog refusal message from a Hub refusal hold (visible to any repository viewer). */
  readonly publicationRefusal?: string;
  readonly followupSummary?: string;
  /** What the follow-ups of this pull request that this attempt's host ran
   * wrote to the tracker. */
  readonly followupWrites?: readonly FollowupWrite[];
  /** What it asked a person, while the answer is awaited. */
  readonly question?: {
    readonly occurrenceId: string;
    readonly question: StoredQuestion;
  };
  /** What a person's answer to it leads to. */
  readonly answeredNext?: "pass" | "hold" | "person";
  /** Absent without proof that its agent started. */
  readonly agentRun?: AgentRun;
  /** Absent until it has a result. */
  readonly publication?: PublicationWithApproval;
  /** It has a result, and is open or was ended by a stop while the outcome of
   * a write is unknown. */
  readonly hasUnknownWrite?: true;
}

const BOUNDED_CODE = /^[a-z][a-z0-9-]{0,31}$/;

export function refusalMessage(code: string | null): string {
  if (code && Object.hasOwn(publicationRefusals, code))
    return publicationRefusals[code as keyof typeof publicationRefusals];
  return UNKNOWN_PUBLICATION_REFUSAL;
}

const unstartedField = (unstarted: bigint) =>
  unstarted === 1n ? { releasedBeforeStart: true as const } : {};

const payerField = (payerRefusal: string | null, standIn: string | null) => ({
  ...(payerRefusal === null ? {} : { payerRefusal }),
  ...(standIn === null ? {} : { standIn }),
});

const noReasonField = (proposal: string | null) =>
  proposalRecord(proposal)?.gaveNoReason ? { gaveNoReason: true as const } : {};

const unknownWriteField = (
  db: Queries,
  workId: string,
  attempt: number,
  terminal: string | null,
  publication: PublicationWithApproval | undefined,
) =>
  publication !== undefined &&
  (terminal === null || terminal === STOPPED) &&
  writeUnderWay(db, workId, attempt)
    ? { hasUnknownWrite: true as const }
    : {};

function answeredField(proposal: string | null) {
  const question = proposalRecord(proposal)?.question;
  const next = question && answeredNext(question);
  return next ? { answeredNext: next } : {};
}

/** The names in these stored lists. A launch without a route has none. */
function launchNamesField(...lists: readonly (string | null)[]) {
  const names = lists
    .flatMap((list) => parseStoredJson(list ?? "[]"))
    .filter((name) => typeof name === "string");
  return names.length ? { launchNames: [...new Set(names)] } : {};
}

function writesField(stored: string | null) {
  const lines = parseStoredJson(stored ?? "[]");
  if (!Array.isArray(lines) || !lines.length) return {};
  const followupWrites = distinctWrites(leadingWrites(lines.join("\n")));
  return followupWrites.length ? { followupWrites } : {};
}

/** The newest attempt's grant time for each requested work ID, in input order.
 * The primary key supplies each lookup and the times cross as one compact row. */
export function latestGrantTimes(db: Queries, workIds: readonly string[]) {
  const row = first<{ times: string }>(
    db,
    sql`SELECT json_group_array((SELECT granted_ms FROM attempt
        WHERE p='work' AND work_id=requested.value
        ORDER BY attempt_no DESC LIMIT 1) ORDER BY requested.key) AS times
      FROM json_each(${JSON.stringify(workIds)}) AS requested`,
  );
  const times = parseStoredJson(row?.times);
  if (
    !Array.isArray(times) ||
    !times.every(
      (time): time is number | null =>
        time === null || typeof time === "number",
    )
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored attempt times",
    );
  return times;
}

export const newestAttempt = (db: Queries, workId: string, nowMs: number) =>
  lacks(db, workId, "attempt")
    ? undefined
    : readNewestAttempt(db, workId, nowMs);

function readNewestAttempt(
  db: Queries,
  workId: string,
  nowMs: number,
): { grantedAtMs: number; attempt: WorkAttempt } | undefined {
  const row = first<{
    attempt_no: bigint;
    host_id: string;
    expires_ms: bigint;
    granted_ms: bigint;
    contact_ms: bigint | null;
    terminal: string | null;
    proposal: string | null;
    generation: bigint;
    model: string | null;
    execution_place: string | null;
    runner_choice: string | null;
    launch_runners: string | null;
    launch_accounts: string | null;
    refusal_hold_id: string | null;
    refusal: string | null;
    host_refusal: string | null;
    attempt_decline: string | null;
    followup_summary: string | null;
    followup_writes: string | null;
    unstarted: bigint;
    payer_refusal: string | null;
    stand_in: string | null;
  }>(
    db,
    sql`SELECT attempt_no,host_id,expires_ms,granted_ms,terminal,proposal,
        coalesce(
          (SELECT occurred_ms FROM event_record
            WHERE p=a.p AND family=${ATTEMPT_CONTACT} AND entity=a.work_id AND revision=a.attempt_no),
          (SELECT max(o.observed_ms) FROM observation AS o
            WHERE o.p=a.p AND o.work_id=a.work_id AND o.attempt_no=a.attempt_no
              AND o.host_id=a.host_id AND o.event_id LIKE '["result",%')
        ) AS contact_ms,
        (SELECT generation FROM instance_root WHERE singleton=1) AS generation,
        (SELECT json_extract(e.target_body,'$.model') FROM effect AS e
          WHERE e.p=a.p AND e.work_id=a.work_id AND e.attempt_no=a.attempt_no
            AND e.effect_kind='launch' AND e.consumed_ms IS NOT NULL ORDER BY e.consumed_ms DESC LIMIT 1) AS model,
        (SELECT json_extract(o.details,'$.execution.place') FROM observation AS o
          WHERE o.p=a.p AND o.work_id=a.work_id AND o.attempt_no=a.attempt_no
            AND o.event_id LIKE '["result",%'
            AND json_extract(o.details,'$.execution.place') IS NOT NULL
          ORDER BY o.observed_ms DESC,o.rowid DESC LIMIT 1) AS execution_place,
        (SELECT json_extract(e.target_body,'$.runnerChoice') FROM effect AS e
          WHERE e.p=a.p AND e.work_id=a.work_id AND e.attempt_no=a.attempt_no
            AND e.effect_kind='launch' AND e.consumed_ms IS NOT NULL ORDER BY e.consumed_ms DESC LIMIT 1) AS runner_choice,
        (SELECT json_group_array(json_extract(e.target_body,'$.route.runner')) FROM effect AS e
          WHERE e.p=a.p AND e.work_id=a.work_id AND e.attempt_no=a.attempt_no AND e.effect_kind='launch') AS launch_runners,
        (SELECT json_group_array(json_extract(e.target_body,'$.route.account')) FROM effect AS e
          WHERE e.p=a.p AND e.work_id=a.work_id AND e.attempt_no=a.attempt_no AND e.effect_kind='launch') AS launch_accounts,
        coalesce(json_extract(a.proposal,'$.checkoutRefusal'),json_extract(a.proposal,'$.roundRefusal'),
          json_extract(a.proposal,'$.questionRefusal'),json_extract(a.proposal,'$.workerRefusal')) AS host_refusal,
        json_extract(a.proposal,'$.attemptDecline') AS attempt_decline,
        json_extract(a.proposal,'$.followupSummary') AS followup_summary,
        (SELECT json_group_array(json_extract(w.proposal,'$.followupWrites') ORDER BY w.attempt_no)
          FROM attempt AS w WHERE w.p=a.p AND w.work_id=a.work_id AND w.host_id=a.host_id
            AND json_extract(w.proposal,'$.followupWrites') IS NOT NULL) AS followup_writes,
        ${RELEASED_BEFORE_START} AS unstarted,
        (SELECT json_extract(e.body,'$.reason') FROM event_record AS e
          WHERE e.p=a.p AND e.family=${LAUNCH_PAYER} AND e.entity=a.work_id AND e.revision=a.attempt_no
            AND a.terminal=${UNFUNDED}) AS payer_refusal,
        (SELECT json_extract(e.body,'$.reason') FROM event_record AS e
          WHERE e.p=a.p AND e.family=${STAND_IN} AND e.entity=a.work_id AND e.revision=a.attempt_no
            AND a.terminal IS NULL) AS stand_in,
        (SELECT c.request_id FROM control_request AS c
          WHERE c.p=a.p AND c.target=a.work_id AND c.action='hold' AND c.actor='hub'
          AND c.request_id LIKE 'refused:%'
          AND (json_extract(c.arguments,'$.attempt')=a.attempt_no
            OR (c.arguments='{}' AND a.terminal='refused'))
          ORDER BY c.rowid DESC LIMIT 1) AS refusal_hold_id,
        (SELECT json_extract(c.arguments,'$.refusal') FROM control_request AS c
          WHERE c.p=a.p AND c.target=a.work_id AND c.action='hold' AND c.actor='hub'
          AND c.request_id LIKE 'refused:%'
          AND (json_extract(c.arguments,'$.attempt')=a.attempt_no
            OR (c.arguments='{}' AND a.terminal='refused'))
          ORDER BY c.rowid DESC LIMIT 1) AS refusal
      FROM attempt AS a
      WHERE p='work' AND work_id=${workId} ORDER BY attempt_no DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const number = storedInteger(row.attempt_no, "attempt.attempt_no", 1);
  const publication = publicationOf(
    db,
    workId,
    number,
    row.proposal,
    nowMs,
    storedInteger(row.generation, "authority generation", 1),
  );
  const agentRun = agentRunOf(db, workId, number);
  const refusalHold =
    row.refusal_hold_id === null
      ? {}
      : { publicationRefusal: refusalMessage(row.refusal) };
  const refusal = row.host_refusal ?? refusalHold.publicationRefusal;
  const question =
    row.terminal === ASKED ? openQuestion(db, workId) : undefined;
  const executionPlace =
    typeof row.execution_place === "string" &&
    BOUNDED_CODE.test(row.execution_place)
      ? row.execution_place
      : undefined;
  return {
    grantedAtMs: storedInteger(row.granted_ms, "attempt.granted_ms"),
    attempt: {
      number,
      hostId: row.host_id,
      ...(row.contact_ms === null
        ? {}
        : {
            lastContactAtMs: storedInteger(row.contact_ms, "attempt contact"),
          }),
      leaseExpiresAtMs: storedInteger(row.expires_ms, "attempt.expires_ms"),
      terminal: row.terminal,
      ...(row.model === null ? {} : { model: row.model }),
      ...(executionPlace ? { executionPlace } : {}),
      ...(row.runner_choice == null ? {} : { runnerChoice: row.runner_choice }),
      ...launchNamesField(row.launch_runners, row.launch_accounts),
      ...(refusal ? { refusal } : {}),
      ...unstartedField(row.unstarted),
      ...payerField(row.payer_refusal, row.stand_in),
      attemptDecline: row.attempt_decline,
      ...noReasonField(row.proposal),
      ...refusalHold,
      ...(row.followup_summary
        ? { followupSummary: row.followup_summary }
        : {}),
      ...writesField(row.followup_writes),
      ...(question ? { question } : answeredField(row.proposal)),
      ...(agentRun ? { agentRun } : {}),
      ...(publication ? { publication } : {}),
      ...unknownWriteField(db, workId, number, row.terminal, publication),
    },
  };
}
