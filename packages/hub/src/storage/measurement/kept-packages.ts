// Scope: ending what the Hub keeps of the packages of a host. A claim names the
// word of the process that made it, so a word goes with the last claim that names
// it, whether that one had its time or a purge took it.
import { sql } from "drizzle-orm/sql";
import { CLAIM_FACTS, HOST_PACKAGES } from "../claim-facts.ts";
import { first, type Queries } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import { measurementPurges, pullPurges } from "./erased.ts";
import { dayOf } from "./periods.ts";

/** How many words one decision removes. */
const BATCH = 100;

interface Walk {
  /** The day and the purges it is for. */
  readonly reason: string;
  /** The last host that was looked at, or undefined after all of them. */
  after: string | undefined;
}

/** By the connection that decides. All hosts are looked at once a day, and again
 * after a purge, a start or the end of a claim. */
const walks = new WeakMap<Queries, Walk>();

/** A claim has gone, so a word that it named may have no other one. */
export const lookAtPackagesAgain = (tx: Queries) => walks.delete(tx);

function walkFor(tx: Queries, nowMs: number): Walk {
  const reason = canonicalJson([
    dayOf(nowMs),
    ...measurementPurges(tx),
    ...pullPurges(tx),
  ]);
  const held = walks.get(tx);
  if (held?.reason === reason) return held;
  const walk: Walk = { reason, after: "" };
  walks.set(tx, walk);
  return walk;
}

/** The next words of a host that no claim names. The newest word of the process that
 * runs now stays, because its next claim names it. A claim that can't be read may
 * name any of them. */
const unnamed = (tx: Queries, hostId: string) =>
  tx.all<{ revision: bigint }>(
    sql`WITH claims AS MATERIALIZED (
        SELECT CASE WHEN json_valid(c.body) AND json_type(c.body,'$.version')='integer'
            AND COALESCE(json_type(c.body,'$.hostPackages'),'integer')='integer'
            AND json_extract(c.body,'$.version')=1
          THEN 1 ELSE 0 END AS version,
          CASE WHEN json_valid(c.body) THEN json_extract(c.body,'$.hostPackages') END AS named
        FROM attempt AS a CROSS JOIN event_record AS c
          ON c.p='work' AND c.family=${CLAIM_FACTS} AND c.entity=a.work_id AND c.revision=a.attempt_no
        WHERE a.p='work' AND a.host_id=${hostId})
      SELECT w.revision FROM event_record AS w
      WHERE w.p='directory' AND w.family=${HOST_PACKAGES} AND w.entity=${hostId}
        AND NOT EXISTS (SELECT 1 FROM claims WHERE version<>1 OR named=w.revision)
        AND NOT EXISTS (SELECT 1 FROM incarnation_history AS i
          WHERE i.p='directory' AND i.host_id=w.entity AND i.boot=w.binding AND i.retired_ms IS NULL
            AND NOT EXISTS (SELECT 1 FROM event_record AS n WHERE n.p=w.p AND n.family=w.family
              AND n.entity=w.entity AND n.binding=w.binding AND n.revision>w.revision))
      LIMIT ${BATCH}`,
  );

/** Remove what the next host said and no claim names. True while there are more
 * hosts. */
export function forgetUnnamedPackages(
  tx: Queries,
  _partition: string,
  nowMs: number,
): boolean {
  const walk = walkFor(tx, nowMs);
  if (walk.after === undefined) return false;
  const host = first<{ entity: string | null }>(
    tx,
    sql`SELECT min(entity) AS entity FROM event_record
      WHERE p='directory' AND family=${HOST_PACKAGES} AND entity>${walk.after}`,
  )?.entity;
  if (!host) {
    walk.after = undefined;
    return false;
  }
  const words = unnamed(tx, host).map(({ revision }) => Number(revision));
  // The next step looks at this host again, since the decision may be undone.
  if (words.length > 0)
    tx.run(sql`DELETE FROM event_record WHERE p='directory' AND family=${HOST_PACKAGES}
      AND entity=${host} AND revision IN (SELECT value FROM json_each(${canonicalJson(words)}))`);
  else walk.after = host;
  return true;
}
