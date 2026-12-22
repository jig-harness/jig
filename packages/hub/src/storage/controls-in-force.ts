// Scope: the holds and stops of people that block a piece of work now.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { opensPull } from "./publication.ts";
import { takeoverOfWork } from "./pull-takeover.ts";
import { canonicalJson } from "./records.ts";
import { sourceItemOf } from "./work-id.ts";

/** Matches a hold or stop still in force. A stop stays until a person releases
 * it. A hold also ends once the Hub clock reaches its deadline; without a
 * clock it stays until released. */
export function controlInForce(nowMs?: number) {
  const deadline = sql`json_extract(arguments,'$.args.holdUntilAtMs')`;
  const held =
    nowMs === undefined
      ? sql`action='hold'`
      : sql`action='hold' AND (${deadline} IS NULL OR ${deadline}>${nowMs})`;
  return sql`disposition IS NULL AND (action='stop' OR (${held}))`;
}

/** Matches a hold that the Hub itself placed after a refused result, which only
 * a person can lift. */
export const refusalHold = sql`action='hold' AND actor='hub' AND request_id LIKE 'refused:%'`;

/** The hold of a refused result, while it is all that is aimed at this work. A
 * release lifts everything aimed at it, so beside another person's hold or stop
 * there is no such answer. */
export function heldByRefusal(
  tx: Queries,
  workId: string,
  nowMs: number,
): string | undefined {
  const rows = tx.all<{ request_id: string; is_refusal: bigint }>(
    sql`SELECT request_id,(${refusalHold}) AS is_refusal FROM control_request
      WHERE p='work' AND target=${workId} AND ${controlInForce(nowMs)} ORDER BY rowid DESC`,
  );
  return rows.every(({ is_refusal }) => is_refusal === 1n)
    ? rows[0]?.request_id
    : undefined;
}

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
  return tx
    .all<{ action: "hold" | "stop" }>(
      sql`SELECT DISTINCT action FROM control_request WHERE p='work' AND ${controlInForce(nowMs)}
      AND target IN (SELECT ${workId} UNION SELECT ${target} UNION SELECT ${behind}
        UNION SELECT ${ref ? canonicalJson([ref.partition, ref.item]) : behind}
        UNION SELECT e.work_id FROM effect AS e WHERE ${opensPull(workId)}
        UNION SELECT o.target FROM effect AS e JOIN work_order AS o
          ON o.p=e.p AND o.work_id=e.work_id WHERE ${opensPull(workId)})`,
    )
    .map((row) => row.action);
}
