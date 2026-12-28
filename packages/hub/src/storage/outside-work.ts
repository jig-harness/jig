// Scope: whether the work on a pull request was done outside this Hub: no
// attempt of the Hub opened it, and nobody handed it over.
import { sql } from "drizzle-orm/sql";
import { ifJson, isShown, type Queries, storedInteger } from "./connection.ts";
import { once } from "./item-facts.ts";
import {
  type ManagedPull,
  opensPullInRepo,
  repoScopes,
} from "./publication.ts";

/** By repository partition, the branches of pull requests that a host may have
 * opened without the Hub knowing the outcome yet. A write is `possibly-sent`
 * before its host makes it: only a launch ever starts or runs. */
const undecidedOpenings = (
  db: Queries,
): ReadonlyMap<string, ReadonlySet<string>> =>
  once(db, ["undecided-openings"], () => {
    const found = new Map<string, Set<string>>();
    const body = sql`target_body`;
    // The index on the status finds the few there are, and mostly none. Only
    // those are matched to a repository.
    const effects = db
      .all<{ effect: bigint }>(
        sql`SELECT rowid AS effect FROM effect
          WHERE p='work' AND status IN ('possibly-sent','escalated')
            AND effect_kind='forge.write'
            AND json_extract(${isShown(db) ? ifJson(body) : body},'$.action')='pr-open'`,
      )
      .map(({ effect }) => storedInteger(effect, "effect row"));
    if (!effects.length) return found;
    const rows = db.all<{ p: string; branch: string }>(
      sql`SELECT s.p,json_extract(e.target_body,'$.headBranch') AS branch
        FROM effect AS e CROSS JOIN (${repoScopes}) AS s
        WHERE e.rowid IN (SELECT value FROM json_each(${JSON.stringify(effects)}))
          AND ${opensPullInRepo(sql`s.forge`, sql`s.repo`)}`,
    );
    for (const { p, branch } of rows)
      found.set(p, (found.get(p) ?? new Set()).add(branch));
    return found;
  });

/** While an opening has no known outcome, a pull request on its branch may be
 * the Hub's own, and so may one whose branch no read has named. */
export function wasDoneOutside(
  db: Queries,
  partition: string,
  managed: readonly Pick<ManagedPull, "repoId">[],
  branch: string | undefined,
): boolean {
  if (managed.length) return false;
  const undecided = undecidedOpenings(db).get(partition);
  return !undecided || (branch !== undefined && !undecided.has(branch));
}
