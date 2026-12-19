// The candidate read model's maintenance. Every hook runs INSIDE the same
// transaction as the real decision that advanced the work partition, and
// reads only stored data (observations, attempts, grants), so a rebuild from
// the stored observations reaches the same rows.
import {
  decodeJson,
  isRecord,
  isStringArray,
} from "../../../plugin/shared/guards.ts";
import type { Layout, Raw } from "./layouts.ts";
import {
  issueId,
  linkedPulls,
  profile,
  pullId,
  pullPartition,
  trackerPartition,
} from "./workload.ts";

/** Runs inside the decision transaction with the new work sequence. */
export type Hook = (r: Raw, seq: number) => void;

interface StoredObservation {
  readonly observation: Record<string, unknown>;
}

function isStoredObservation(value: unknown): value is StoredObservation {
  return isRecord(value) && isRecord(value.observation);
}

const sourceColumns = `p,item,source_kind,source_state,repo,issue_key,pr_number,family_revision,evidence_rev,title,
  workflow,priority,author,draft,comments,unresolved,mergeable_state,additions,deletions,changed_files,head_sha,base_sha,presence`;

function stored(
  r: Raw,
  partition: string,
  target: string,
): Record<string, unknown> | undefined {
  const row = r.all(
    "SELECT details FROM observation WHERE p=? AND binding=? ORDER BY revision DESC LIMIT 1",
    [partition, target],
  )[0];
  return row
    ? decodeJson(String(row.details), isStoredObservation, "stored observation")
        .observation
    : undefined;
}

/** Items that an applied stop control removed from the read model stay removed. */
const stopped = (r: Raw, id: string) =>
  r.all(
    "SELECT 1 FROM control_request WHERE p='work' AND target=? AND action='stop' LIMIT 1",
    [id],
  ).length > 0;
const running = (r: Raw, id: string) =>
  r.all(
    "SELECT 1 FROM attempt WHERE p='work' AND work_id=? AND terminal IS NULL LIMIT 1",
    [id],
  ).length > 0;

function upsertItem(r: Raw, values: unknown[]) {
  const marks = values.map(() => "?").join(",");
  const update = sourceColumns
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "p" && c !== "item")
    .map((c) => `${c}=excluded.${c}`)
    .join(",");
  r.run(
    `INSERT INTO source_item(${sourceColumns}) VALUES (${marks}) ON CONFLICT(p,item) DO UPDATE SET ${update}`,
    values,
  );
}

function projectIssue(
  r: Raw,
  partition: string,
  o: Record<string, unknown>,
): string {
  const id = String(o.itemId);
  const labels = (o.issueLabels as string[]) ?? [];
  const workflow = running(r, id)
    ? "in-progress"
    : String(o.workflowState ?? "queued");
  upsertItem(r, [
    partition,
    id,
    "issue",
    o.state,
    o.namespace,
    o.issueKey,
    null,
    "v1",
    o.sourceRevision,
    o.title,
    workflow,
    o.priority,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    "present",
  ]);
  r.run("DELETE FROM item_facet WHERE p=? AND item=? AND facet='label'", [
    partition,
    id,
  ]);
  for (const label of labels)
    r.run(
      "INSERT INTO item_facet(p,item,facet,value_text) VALUES (?,?,'label',?)",
      [partition, id, label],
    );
  return id;
}

function projectPull(
  r: Raw,
  partition: string,
  o: Record<string, unknown>,
): string {
  const id = pullId(Number(o.prNumber) - 1);
  upsertItem(r, [
    partition,
    id,
    "pull",
    o.state,
    o.repo,
    null,
    o.prNumber,
    "v1",
    o.sourceRevision,
    o.title,
    "queued",
    null,
    o.author,
    o.isDraft ? 1 : 0,
    o.commentCount,
    o.unresolvedThreadCount,
    o.mergeableState,
    o.additions,
    o.deletions,
    o.changedFiles,
    o.headSha,
    o.baseSha,
    "present",
  ]);
  return id;
}

/** Project the newest stored observation of a source target; the item id, or
 * undefined when nothing is stored or the item was purged. */
function projectTarget(
  r: Raw,
  partition: string,
  target: string,
): string | undefined {
  const o = stored(r, partition, target);
  if (!o) return undefined;
  const id = partition.startsWith("tracker:")
    ? String(o.itemId)
    : pullId(Number(o.prNumber) - 1);
  if (stopped(r, id)) return undefined;
  return partition.startsWith("tracker:")
    ? projectIssue(r, partition, o)
    : projectPull(r, partition, o);
}

const dependents = (r: Raw, id: string) =>
  r
    .all("SELECT item FROM item_edge WHERE peer=?", [id])
    .map((row) => String(row.item));

function publishChange(layout: Layout, r: Raw, seq: number, ids: string[]) {
  layout.writeVersions(r, seq, ids);
  layout.writeDeltas(r, seq, ids);
}

/** After applying a source invalidation to the work partition. */
export const maintainSource =
  (layout: Layout, partition: string, target: string): Hook =>
  (r, seq) => {
    const id = projectTarget(r, partition, target);
    if (id) publishChange(layout, r, seq, [id, ...dependents(r, id)]);
  };

/** After a claim: the item's row now shows the running state. */
export const maintainClaim =
  (layout: Layout, id: string): Hook =>
  (r, seq) => {
    r.run("UPDATE source_item SET workflow='in-progress' WHERE item=?", [id]);
    publishChange(layout, r, seq, [id]);
  };

export const maintainPurge =
  (layout: Layout, id: string): Hook =>
  (r) =>
    layout.purge(r, id);

function isScopeBody(value: unknown): value is { scope: string[] } {
  return isRecord(value) && isStringArray(value.scope);
}

/** After a grant reaches the work partition: write the viewer's scope rows. */
export const maintainGrant =
  (subject: string): Hook =>
  (r) => {
    const row = r.all(
      "SELECT grant_rev,scope_digest,scope_body FROM access_revision WHERE p='work' AND subject=?",
      [subject],
    )[0];
    if (!row) return;
    const scope = decodeJson(
      String(row.scope_body),
      isScopeBody,
      "scope body",
    ).scope;
    for (const repo of scope)
      r.run(
        "INSERT INTO scope_member(p,subject,grant_rev,scope_digest,facet,resource) VALUES ('directory',?,?,?,'repo',?) ON CONFLICT DO NOTHING",
        [subject, row.grant_rev, row.scope_digest, repo],
      );
  };

/** Issue to pull links, part of the fixture's authority data. */
export function seedEdges(r: Raw) {
  for (let n = 0; n < profile.issues; n++)
    for (const pull of linkedPulls(n))
      r.run(
        "INSERT INTO item_edge(p,item,relation,peer_p,peer,assertion_source,source_rev) VALUES (?,?,'pull',?,?,'tracker','1')",
        [trackerPartition, issueId(n), pullPartition(pull), pullId(pull)],
      );
}

/** Rebuild the read model from stored observations only. */
export function rebuild(layout: Layout, r: Raw, head: number) {
  layout.clear(r);
  const targets = r.all(
    "SELECT source_p,target FROM work_input WHERE p='work' ORDER BY source_p,target",
  );
  const ids = targets.flatMap(
    (t) => projectTarget(r, String(t.source_p), String(t.target)) ?? [],
  );
  layout.writeVersions(r, head, ids);
}
