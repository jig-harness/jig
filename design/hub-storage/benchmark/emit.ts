// What a reader does at emission: authorization recheck, link restriction,
// and the contract replies. Reply validation happens outside any timer.
import {
  isViewerSnapshotReply,
  isWorkListReply,
} from "../../../packages/protocol/src/contract/entry.ts";
import type { Grant, PageRow, Raw, View } from "./layouts.ts";
import { pageSize, profile } from "./workload.ts";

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
  const parsed = JSON.parse(body) as { linkedPulls?: { repoId: string }[] };
  if (parsed.linkedPulls)
    parsed.linkedPulls = parsed.linkedPulls.filter((l) => repos.has(l.repoId));
  return parsed;
}

const cursorOf = (watermark: number, row: PageRow) =>
  Buffer.from(JSON.stringify([watermark, row.sortTuple, row.id])).toString(
    "base64url",
  );

interface ReplyInput {
  readonly view: View;
  readonly grant: Grant;
  readonly position: number;
  readonly total: number;
  readonly watermark: number;
  readonly rows: readonly { id: string; body: unknown }[];
  readonly last: PageRow | undefined;
  readonly sequence: number;
}

/** Build the contract reply of a page and validate it with the generated guards. */
export function checkReply(input: ReplyInput) {
  const { view, grant, position, total, watermark, last, sequence } = input;
  const rows = input.rows.map((r) => ({
    id: r.id,
    body: typeof r.body === "string" ? (JSON.parse(r.body) as unknown) : r.body,
  }));
  const hasMore = total > sequence * pageSize + rows.length;
  const page = {
    limit: pageSize,
    nextCursor: hasMore && last ? cursorOf(watermark, last) : null,
    hasMore,
    watermarkRevision: position,
    totalEstimate: total,
  };
  const common = {
    v: 1,
    id: `r${watermark}-${sequence}`,
    replyTo: `q${watermark}-${sequence}`,
  };
  const grantFields = {
    grantRevision: grant.grantRev,
    grantExpiresAtMs: 9_000_000_000_000,
    scopeDigest: grant.scopeDigest,
    serverTimeMs: Date.now(),
  };
  const reply =
    view === "work"
      ? {
          ...common,
          kind: "work.list",
          payload: { ...grantFields, items: rows.map((r) => r.body), page },
        }
      : {
          ...common,
          kind: "viewer.snapshot",
          payload: {
            ...grantFields,
            cursor: cursorOf(
              watermark,
              last ?? { sortTuple: "", id: "none", body: "" },
            ),
            page,
            streamSeq: position,
            rows: rows.map((r) => r.body),
            inbox: [],
            health: {
              quarantineActive: false,
              activeHosts: profile.hosts,
              degradedSources: [],
              escalatedEffects: 0,
            },
          },
        };
  const valid =
    view === "work" ? isWorkListReply(reply) : isViewerSnapshotReply(reply);
  if (!valid)
    throw new Error(
      `the ${view} reply violates the viewer contract: ${JSON.stringify(reply).slice(0, 400)}`,
    );
}
