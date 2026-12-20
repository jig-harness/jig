/**
 * Fleet-health's REST reads of one pull request's pages (its reviews, its
 * conversation comments, its changed files and its own document), each
 * sent as a conditional request: the page's `ETag` is kept with its body,
 * and a page GitHub answers `304 Not Modified` is the kept body. A `304`
 * does not count against the primary rate limit, and the cost ledger
 * records it as costing nothing (`shared/outbound/gh-ledger.ts`), so a run
 * over a window it already read spends almost no REST budget on the pull
 * requests that did not change since.
 *
 * The pages live apart from the other cached GitHub answers, in
 * `fleet-health/` under the cache directory (`ghCacheDir`), sized for one
 * run's population: a run reads a few pages for each of several hundred
 * pull requests, which would push drive-pr's own polls out of the shared
 * directory. A page reused on a `304` counts as used, so pruning removes
 * first the pages no run asked for longest.
 *
 * Where no cache is kept (`JIG_GH_CACHE=off`, or under test without a
 * directory) each read is a plain one, with nothing to revalidate.
 *
 * Costs: one request per page, as before; a page that did not change costs
 * no primary rate limit.
 */
import { join } from "node:path";
import {
  type ConditionalGet,
  createConditionalCache,
  ghCacheDir,
} from "../../../../../../plugin/shared/gh-conditional.ts";
import * as proc from "../../../../../../plugin/shared/drive/proc.ts";

/** How many pages the directory holds before pruning, and how many pruning keeps. */
const FLEET_HEALTH_ENTRIES = { max: 2048, keep: 1536 };

/** Where fleet-health's pages live, or `null` when no cache is kept. */
function fleetHealthCacheDir(): string | null {
  const base = ghCacheDir();
  return base === null ? null : join(base, "fleet-health");
}

/** One conditional GET of a REST path that names its repository (`repos/<owner>/<name>/…`). */
export type RestGet = (
  path: string,
  ctx: { repository: string; env?: Record<string, string | undefined> },
) => Promise<ConditionalGet>;

/**
 * The conditional reads over `ghCall` (drive-pr's bounded transport unless a
 * caller injects its own), kept in `cacheDir`. The transport is looked up at
 * each call, so a test that replaces `proc.ghCall` replaces it here too.
 */
export function restGet(
  ghCall?: typeof proc.ghCall,
  cacheDir: () => string | null = fleetHealthCacheDir,
): RestGet {
  const cache = createConditionalCache({
    ghCall: (args, opts) => {
      const call = ghCall ?? proc.ghCall;
      return opts === undefined ? call(args) : call(args, opts);
    },
    git: proc.git,
    cacheDir,
    entries: FLEET_HEALTH_ENTRIES,
  });
  return (path, ctx) => cache.ghConditionalGet(path, ctx);
}

/** A page's rows, or why it does not read as a list. */
export function pageRows(r: ConditionalGet): unknown[] | string {
  if (!r.ok) return r.reason;
  let rows: unknown;
  try {
    rows = JSON.parse(r.body);
  } catch {
    return "the answer is not JSON";
  }
  return Array.isArray(rows) ? rows : "the answer is not a list";
}
