// What a reader does at emission: authorization recheck, link restriction,
// and scope lookup. The contract replies live in reply.ts, whose generated
// guards stay out of the modules the build stage reads.
import { decodeJson, isRecord } from "../../../plugin/shared/guards.ts";
import type { Grant, Raw } from "./layouts.ts";

export interface Recheck {
  readonly head: number;
  readonly allowed: boolean;
  readonly reason: string;
}

/** One statement: directory and work revisions, the work head, and whether
 * the snapshot still exists. */
export function recheck(
  r: Raw,
  grant: Grant,
  watermark: number | undefined,
): Recheck {
  const row = r.all(
    `SELECT h.applied_seq AS head,d.grant_rev AS dr,w.grant_rev AS wr,d.enabled AS de,w.enabled AS we,
       d.scope_digest AS ds,w.scope_digest AS ws,
       (SELECT count(*) FROM query_snapshot s WHERE s.p='work' AND s.watermark=?) AS live
     FROM partition_head h,access_revision d,access_revision w
     WHERE h.p='work' AND d.p='directory' AND d.subject=? AND w.p='work' AND w.subject=?`,
    [watermark ?? -1, grant.subject, grant.subject],
  )[0];
  if (!row) return { head: 0, allowed: false, reason: "grant" };
  const head = Number(row.head);
  const same =
    Number(row.dr) === grant.grantRev &&
    Number(row.wr) === grant.grantRev &&
    row.ds === grant.scopeDigest &&
    row.ws === grant.scopeDigest;
  if (!same || Number(row.de) !== 1 || Number(row.we) !== 1)
    return { head, allowed: false, reason: "grant" };
  return watermark === undefined || Number(row.live) === 1
    ? { head, allowed: true, reason: "" }
    : { head, allowed: false, reason: "expired-or-purged" };
}

/** Repositories of a grant, as slugs. */
export function scopeRepos(r: Raw, grant: Grant): Set<string> {
  return new Set(
    r
      .all(
        "SELECT resource FROM scope_member WHERE p='directory' AND subject=? AND grant_rev=? AND scope_digest=? AND facet='repo'",
        [grant.subject, grant.grantRev, grant.scopeDigest],
      )
      .map((row) => String(row.resource)),
  );
}

/** Links to repositories the viewer cannot see are removed at emission. */
export function restrictLinks(
  body: string,
  repos: ReadonlySet<string>,
): Record<string, unknown> {
  const parsed = decodeJson(body, isReplyBody, "reply body");
  if (parsed.linkedPulls)
    parsed.linkedPulls = parsed.linkedPulls.filter((l) => repos.has(l.repoId));
  return parsed;
}

function isReplyBody(
  value: unknown,
): value is { linkedPulls?: { repoId: string }[] } {
  if (!isRecord(value)) return false;
  const pulls = value.linkedPulls;
  return (
    pulls === undefined ||
    (Array.isArray(pulls) &&
      pulls.every((pull) => isRecord(pull) && typeof pull.repoId === "string"))
  );
}
