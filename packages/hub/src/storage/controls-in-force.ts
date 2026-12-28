// Scope: the holds and stops that block a piece of work now, and which of them
// a release lifts.
import { once } from "./item-facts.ts";
import { sql } from "drizzle-orm/sql";
import { ifJson, isShown, type Queries, refuse } from "./connection.ts";
import { openingRows, opensPull } from "./publication.ts";
import { takeoverOfWork } from "./pull-takeover.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { holdIdOf, shortHoldIdOf, sourceItemOf } from "./work-id.ts";

/** Matches a hold or stop still in force. A stop stays until a person releases
 * it. A hold also ends once the Hub clock reaches its deadline; without a
 * clock it stays until released. In a read that is only shown, a hold with a
 * damaged record is in force, and the row of its target says that it can't be
 * read. */
export function controlInForce(nowMs?: number, shown = false) {
  const body = shown ? ifJson(sql`arguments`) : sql`arguments`;
  const deadline = sql`json_extract(${body},'$.args.holdUntilAtMs')`;
  const held =
    nowMs === undefined
      ? sql`action='hold'`
      : sql`action='hold' AND (${deadline} IS NULL OR ${deadline}>${nowMs})`;
  return sql`disposition IS NULL AND (action='stop' OR (${held}))`;
}

/** Every control in force with the effects of the work it is aimed at. There
 * are few of them, so a pinned reader reads them once for all its items. One
 * list of work IDs finds the effects by index; an OR would walk them all. */
const controlsWithEffects = (db: Queries, nowMs: number | undefined) =>
  once(db, ["controls-in-force", nowMs ?? "undated"], () =>
    db
      .all<{ action: "hold" | "stop"; target: string; effects: string }>(
        sql`SELECT c.action,c.target,(SELECT json_group_array(e.rowid) FROM effect AS e
            WHERE e.p='work' AND e.work_id IN (SELECT c.target UNION ALL
              SELECT o.work_id FROM work_order AS o WHERE o.p='work' AND o.target=c.target)) AS effects
          FROM control_request AS c WHERE c.p='work' AND ${controlInForce(nowMs, isShown(db))}
          ORDER BY c.request_id`,
      )
      .map(({ effects, ...control }) => ({
        ...control,
        effects: parseStoredJson(effects) as readonly number[],
      })),
  );

/** The controls that block this work, including those aimed at its target. A
 * repair of a pull request and the follow-up of its merge are held and stopped
 * with the work that opened it, or that it was taken over for. */
export function blockingControls(
  tx: Queries,
  workId: string,
  target: string,
  nowMs?: number,
): readonly ("hold" | "stop")[] {
  const behind = takeoverOfWork(tx, workId)?.issue ?? workId;
  const ref = sourceItemOf(behind);
  const aimedAt = [
    workId,
    target,
    behind,
    ref ? canonicalJson([ref.partition, ref.item]) : behind,
  ];
  if (tx.pinned) {
    const effects = new Set(openingRows(tx, workId));
    const actions = controlsWithEffects(tx, nowMs)
      .filter(
        (control) =>
          aimedAt.includes(control.target) ||
          control.effects.some((effect) => effects.has(effect)),
      )
      .map(({ action }) => action);
    return [...new Set(actions)];
  }
  const opens = opensPull(tx, workId);
  // There are few active controls. Look up the effects of their targets by
  // work ID instead of finding every opening effect before filtering controls.
  return tx
    .all<{ action: "hold" | "stop" }>(
      sql`SELECT DISTINCT action FROM control_request AS c
      WHERE c.p='work' AND ${controlInForce(nowMs)} AND (
        c.target IN (${sql.join(
          aimedAt.map((aim) => sql`${aim}`),
          sql`,`,
        )})
        OR EXISTS (SELECT 1 FROM effect AS e WHERE e.work_id=c.target AND ${opens})
        OR EXISTS (SELECT 1 FROM work_order AS o CROSS JOIN effect AS e
          ON e.p=o.p AND e.work_id=o.work_id
          WHERE o.p=c.p AND o.target=c.target AND ${opens})
      )`,
    )
    .map((row) => row.action);
}

/** One hold or stop aimed at a piece of work, as a release names it. */
export interface WorkHold {
  readonly holdId: string;
  readonly kind: "hold" | "stop";
  readonly placedBy: "hub" | "administrator" | "viewer";
  /** Absent for a control whose record has no time. */
  readonly placedAtMs?: number;
  /** When a hold ends by itself. */
  readonly untilAtMs?: number;
}

/** A hold with the short name that a person can type. */
export interface ReleasableHold extends WorkHold {
  readonly shortId: string;
}

const HOLDS_SHOWN = 20;

/** The controls that a release of this work can lift: those aimed at it, and
 * none that block it through its target or through related work. */
function controlsAimedAt(tx: Queries, workId: string, nowMs: number) {
  return tx.all<{
    request_id: string;
    action: "hold" | "stop";
    actor: string;
    arguments: string;
    placed: number | null;
    until: number | null;
  }>(
    sql`SELECT request_id,action,actor,arguments,
        CAST(json_extract(arguments,'$.recordedAtMs') AS REAL) AS placed,
        CAST(json_extract(arguments,'$.args.holdUntilAtMs') AS REAL) AS until
      FROM control_request WHERE p='work' AND target=${workId} AND ${controlInForce(nowMs)}
      ORDER BY placed,request_id`,
  );
}

function placedBy(actor: string, body: string): WorkHold["placedBy"] {
  if (actor === "hub") return "hub";
  return body === "{}" ? "administrator" : "viewer";
}

/** Every hold and stop that a release of this work can name. */
export const releasableHolds = (
  tx: Queries,
  workId: string,
  nowMs: number,
): readonly ReleasableHold[] =>
  controlsAimedAt(tx, workId, nowMs).map(
    ({ request_id, action, actor, arguments: body, placed, until }) => ({
      holdId: holdIdOf(request_id, actor),
      shortId: shortHoldIdOf(request_id),
      kind: action,
      placedBy: placedBy(actor, body),
      ...(placed === null ? {} : { placedAtMs: placed }),
      ...(until === null || action === "stop" ? {} : { untilAtMs: until }),
    }),
  );

export const workHolds = (
  tx: Queries,
  workId: string,
  nowMs: number,
): readonly WorkHold[] =>
  releasableHolds(tx, workId, nowMs)
    .slice(0, HOLDS_SHOWN)
    .map(({ shortId: _typed, ...hold }) => hold);

/** Lift the one hold or stop that a release names. A release that names none
 * lifts none, also when there is only one: it may have been placed after the
 * person last looked. */
export function liftHold(
  tx: Queries,
  workId: string,
  nowMs: number,
  request: { readonly arguments: Readonly<Record<string, unknown>> },
) {
  const { holdId } = request.arguments;
  if (holdId === undefined) return refuse("hold-unnamed");
  const [lifted, ...others] = controlsAimedAt(tx, workId, nowMs).filter(
    ({ request_id, actor }) =>
      holdIdOf(request_id, actor) === holdId ||
      shortHoldIdOf(request_id) === holdId,
  );
  if (!lifted || others.length) return refuse("hold-ended");
  // An administrator's control keeps its empty body. The empty prefix keeps
  // the JSON function's subtype out of the row capture.
  tx.run(sql`UPDATE control_request SET disposition='superseded',revision=revision+1,
    arguments=CASE arguments WHEN '{}' THEN '{}'
      ELSE '' || json_set(arguments,'$.updatedAtMs',${nowMs}) END
    WHERE p='work' AND request_id=${lifted.request_id}`);
  return undefined;
}
