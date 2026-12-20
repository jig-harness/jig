// Scope: the dispute a contradicted history leaves on a target: what opens it,
// and the trusted read that settles it. A connector only ever opens one, so
// repeating a claim, or the events it dropped, settles nothing.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import { appendEvent, decidingRevision } from "./source-events.ts";
import { historyOf } from "./source-history.ts";
import type { RecordedObservation, SourceObservation } from "./source.ts";

/** What two reports of one target can disagree about. */
type Disagreement = "history" | "merge";
export type HistoryInput = Exclude<SourceObservation, { kind: "ci" }>;

/** Events a source states of one subject, as their retained rows are keyed. */
interface StatedEvents {
  readonly family:
    | "connector-approval"
    | "connector-history"
    | "connector-merge";
  /** The rows of the subject, within the family. */
  readonly rows: ReturnType<typeof sql>;
  /** A JSON array of `[entity, revision]`. */
  readonly stated: string;
  /** A JSON array of `[event_id, revision]`, as confirmed reads keep them. */
  readonly confirmed: string;
}

/** Leaves out the retained rows a trusted read said nothing of, though it
 * answered for the whole of their subject. */
export const borneOut = sql.raw(`NOT EXISTS (SELECT 1 FROM event_record AS u
  WHERE u.p=e.p AND u.family='connector-unconfirmed' AND u.entity=e.entity AND u.revision=e.revision)`);

/** The event key starts with the canonical subject followed by a comma. The
 * next ASCII character bounds that exact prefix in the primary index. */
export function statedHistory(input: HistoryInput): StatedEvents {
  const subject =
    input.kind === "tracker"
      ? [input.observation.namespace ?? null, input.observation.itemId]
      : [input.observation.prNumber];
  const prefix = canonicalJson(subject).slice(0, -1);
  const events = historyOf(input)?.events ?? [];
  const target =
    input.kind === "tracker"
      ? canonicalJson(subject)
      : canonicalJson(["pull", input.observation.prNumber]);
  return {
    family:
      input.kind === "tracker" ? "connector-history" : "connector-approval",
    rows: sql`e.entity>=${`${prefix},`} AND e.entity<${`${prefix}-`}`,
    stated: canonicalJson(
      events.map(({ eventId, revision }) => [
        canonicalJson([...subject, eventId]),
        revision,
      ]),
    ),
    confirmed: canonicalJson(
      events.map(({ eventId, revision }) => [
        canonicalJson([target, eventId]),
        revision,
      ]),
    ),
  };
}

/** A pull has at most one merge, so any other retained claim contradicts it. */
export function statedMerge(target: string, input: HistoryInput): StatedEvents {
  const landed = input.kind === "forge" ? input.observation.landed : undefined;
  return {
    family: "connector-merge",
    rows: sql`e.binding=${target}`,
    stated: canonicalJson(
      landed
        ? [[canonicalJson([target, landed.eventId]), landed.revision]]
        : [],
    ),
    confirmed: "[]",
  };
}

function disputeEntity(kind: string, target: string, about: Disagreement) {
  return canonicalJson(
    about === "history" ? [kind, target] : [kind, target, about],
  );
}

function isOpen(tx: Queries, p: string, entity: string): boolean {
  const latest = first<{ open: bigint }>(
    tx,
    sql`SELECT json_extract(body,'$.status') IS NOT 'settled' AS open FROM event_record
      WHERE p=${p} AND family='connector-dispute' AND entity=${entity}
      ORDER BY revision DESC LIMIT 1`,
  );
  return latest?.open === 1n;
}

export function isDisputed(
  tx: Queries,
  p: string,
  kind: string,
  target: string,
): boolean {
  return (["history", "merge"] as const).some((about) =>
    isOpen(tx, p, disputeEntity(kind, target, about)),
  );
}

function appendDispute(
  tx: Queries,
  { partition, target, input }: RecordedObservation,
  about: Disagreement,
  settledBy: "trusted-read" | null,
) {
  const { sourceRevision, observedAtMs } = input.observation;
  appendEvent(tx, {
    partition,
    family: "connector-dispute",
    entity: disputeEntity(input.kind, target, about),
    binding: target,
    occurredAtMs: observedAtMs,
    body: {
      status: settledBy ? "settled" : "open",
      settledBy,
      sourceRevision,
      evidenceRevision: decidingRevision(tx, partition),
    },
  });
}

/** Keep one open dispute a subject, however often the disagreement repeats. */
export function openDispute(
  tx: Queries,
  recorded: RecordedObservation,
  about: Disagreement,
) {
  const entity = disputeEntity(recorded.input.kind, recorded.target, about);
  if (!isOpen(tx, recorded.partition, entity))
    appendDispute(tx, recorded, about, null);
}

/** Count a retained row against an omission again, once it is stated anew. */
export function restate(
  tx: Queries,
  p: string,
  { rows, stated }: StatedEvents,
) {
  tx.run(sql`DELETE FROM event_record AS e
    WHERE e.p=${p} AND e.family='connector-unconfirmed' AND ${rows}
      AND EXISTS (SELECT 1 FROM json_each(${stated}) AS s
        WHERE json_extract(s.value,'$[0]')=e.entity AND json_extract(s.value,'$[1]')>=e.revision)`);
}

/** Remember which retained claims the source did not bear out, so a connector
 * that agrees with the source from now on is not disputed over them. */
function settle(
  tx: Queries,
  recorded: RecordedObservation,
  about: Disagreement,
  { family, rows, stated }: StatedEvents,
) {
  const { partition: p, target, input } = recorded;
  const { sourceRevision, observedAtMs } = input.observation;
  const body = canonicalJson({ version: 1, sourceRevision });
  tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
    SELECT e.p,'connector-unconfirmed',e.entity,e.revision,${target},${observedAtMs},${body}
    FROM event_record AS e WHERE e.p=${p} AND e.family=${family} AND ${rows}
      AND NOT EXISTS (SELECT 1 FROM json_each(${stated}) AS s
        WHERE json_extract(s.value,'$[0]')=e.entity AND json_extract(s.value,'$[1]')>=e.revision)
    ON CONFLICT DO NOTHING`);
  if (isOpen(tx, p, disputeEntity(input.kind, target, about)))
    appendDispute(tx, recorded, about, "trusted-read");
}

/** Settle what a trusted read answers for. A history needs a whole read of
 * the target and the whole of its history, without a contradiction of its
 * own; a merge needs the merge itself, or a whole read of a pull that has
 * none. */
function settleDisputes(
  tx: Queries,
  recorded: RecordedObservation,
  input: HistoryInput,
  contradicted: boolean,
) {
  const { target } = recorded;
  const whole = input.coverage === "complete";
  if (whole && historyOf(input)?.coverage === "complete" && !contradicted)
    settle(tx, recorded, "history", statedHistory(input));
  if (input.kind !== "forge") return;
  const { landed, state } = input.observation;
  const unmerged = whole && state !== undefined && state !== "merged";
  if (landed || unmerged)
    settle(tx, recorded, "merge", statedMerge(target, input));
}

/** Open or settle what a trusted read shows of its target, and say whether
 * either dispute stays open. A read that contradicts an event kept from an
 * earlier one opens a dispute itself, so that a later read which cannot answer
 * for the whole history does not pass for agreement. */
export function reconcileDisputes(
  tx: Queries,
  recorded: RecordedObservation,
  contradicted: boolean,
): boolean {
  const { partition, target, input } = recorded;
  if (input.trust !== "trusted" || input.kind === "ci") return false;
  restate(tx, partition, statedHistory(input));
  restate(tx, partition, statedMerge(target, input));
  if (contradicted) openDispute(tx, recorded, "history");
  settleDisputes(tx, recorded, input, contradicted);
  return isDisputed(tx, partition, input.kind, target);
}
