/**
 * Machine/fleet redaction for hub `/feed` responses: viewers without an
 * all-repositories grant never receive accounts, workspace paths, host paths,
 * or diagnostic/transcript paths in projections, record envelopes, or log rows.
 */
import {
  filterReportedLineForViewer,
  type ViewerScope,
} from "../../dispatch/lib/dashboard-viewer-scope.ts";
import type { ViewerGrant } from "./feed-grants.ts";
import { type HostRepoProjection, normalizeReportedLine } from "./feed-fold.ts";

const HIDDEN_FEED_KEYS = new Set([
  "account",
  "accounts",
  "workspace",
  "workspaces",
  "transcript",
  "diagnostic",
  "clone",
  "worktree",
]);

/** Remove machine/fleet details from a feed body for viewers without an all-repositories grant. */
export function redactFeedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactFeedValue);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (HIDDEN_FEED_KEYS.has(key)) {
      if (key === "account") out[key] = null;
      else if (key === "accounts" || key === "workspaces") out[key] = [];
      continue;
    }
    if (
      key === "path" &&
      typeof record.slug === "string" &&
      typeof val === "string"
    ) {
      out[key] = "";
      continue;
    }
    out[key] = redactFeedValue(val);
  }
  return out;
}

/** The viewer scope a hub feed grant grants. */
export function viewerScopeOf(grant: ViewerGrant): ViewerScope {
  return { viewer: grant.viewer, repositories: grant.repositories };
}

/** Filter a projection and its ledgers/launches for the viewer's grant. */
export function sanitizeProjection(
  projection: HostRepoProjection,
  scope: ViewerScope,
  fleet: boolean,
): HostRepoProjection | null {
  const line =
    projection.line === null
      ? null
      : filterReportedLineForViewer(projection.line, scope);
  if (projection.line !== null && line === null) return null;
  return {
    ...projection,
    line,
    ledgers: fleet
      ? projection.ledgers
      : projection.ledgers.map((ledger) => ({
          ...ledger,
          body: redactFeedValue(ledger.body) as Record<string, unknown>,
        })),
    launches: fleet
      ? projection.launches
      : projection.launches.map((launch) => ({ ...launch, account: null })),
  };
}

/**
 * Sanitize one incremental report record's body for `kind` before serialization:
 * a line is normalized and filtered by repository grant, a line part is withheld
 * because its chunk cannot be scoped, and other kinds lose machine/fleet details
 * for viewers without an all-repositories grant.
 */
export function sanitizeReportBody(
  kind: string,
  value: unknown,
  scope: ViewerScope,
  fleet: boolean,
): { readonly kept: false } | { readonly kept: true; readonly body: unknown } {
  if (kind === "line-part") return { kept: false };
  if (kind === "line") {
    const raw =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const line = normalizeReportedLine(raw);
    if (line === null) return { kept: false };
    const visible = filterReportedLineForViewer(line, scope);
    return visible === null ? { kept: false } : { kept: true, body: visible };
  }
  return { kept: true, body: fleet ? value : redactFeedValue(value) };
}
