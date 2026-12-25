// Scope: whether the work on a pull request was done outside this Hub: no
// attempt of the Hub opened it, and nobody handed it over.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { once } from "./item-facts.ts";
import type { ManagedPull } from "./publication.ts";

/** The branches of pull requests that a host may have opened without the Hub
 * knowing the outcome yet. A write is `possibly-sent` before its host makes it:
 * only a launch ever starts or runs. */
const undecidedOpenings = (db: Queries): ReadonlySet<string> =>
  once(
    db,
    ["undecided-openings"],
    () =>
      new Set(
        db
          .all<{ branch: string }>(
            sql`SELECT json_extract(target_body,'$.headBranch') AS branch FROM effect
              WHERE p='work' AND status IN ('possibly-sent','escalated')
                AND effect_kind='forge.write' AND json_extract(target_body,'$.action')='pr-open'`,
          )
          .map(({ branch }) => branch),
      ),
  );

/** While an opening has no known outcome, a pull request on its branch may be
 * the Hub's own, and so may one whose branch no read has named. */
export function wasDoneOutside(
  db: Queries,
  managed: readonly Pick<ManagedPull, "repoId">[],
  branch: string | undefined,
): boolean {
  if (managed.length) return false;
  const undecided = undecidedOpenings(db);
  return branch === undefined ? undecided.size === 0 : !undecided.has(branch);
}
