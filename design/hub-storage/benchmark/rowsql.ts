// The SQL that builds one viewer row body. Both layouts use these same
// expressions; only the moment they run differs (publication or write).
// json_object / json_group_array are rewritten for PostgreSQL by postgres.ts.
import { baseMs } from "./workload.ts";

const updated = `${baseMs}+`;

/** Pull summary embedded in an issue row, from the linked pull row `pl`. */
const pullSummary = `json_object('forgeId','fg','repoId',pl.repo,'pullId',pl.item,'prNumber',pl.pr_number,
  'headSha',pl.head_sha,'baseSha',pl.base_sha,'baseRef','main','evidenceRevision',pl.evidence_rev,
  'title',pl.title,'url','https://forge.example.test/'||pl.repo||'/pull/'||pl.pr_number,
  'state',CASE WHEN pl.draft=1 THEN 'draft' ELSE 'open' END,'author',pl.author,
  'mergeableState',pl.mergeable_state,'commentCount',pl.comments,'linkSource','tracker')`;

/** Readiness rank of pull `i`; 0 is the most ready. */
const rank = (i: string) =>
  `CASE WHEN ${i}.mergeable_state='clean' THEN (CASE WHEN ${i}.unresolved=0 THEN 0 ELSE 1 END)
   WHEN ${i}.mergeable_state IN ('behind','blocked') THEN 2 ELSE 3 END`;

/** Rows of an authorized viewer see only linked pulls in their scope. `m` is
 * the viewer's scope_member row of the surrounding query. */
const scopedLinks = `JOIN scope_member lm ON lm.p='directory' AND lm.subject=m.subject AND lm.grant_rev=m.grant_rev
  AND lm.scope_digest=m.scope_digest AND lm.facet='repo' AND lm.resource=pl.repo`;

/** Body of issue row `i`; `scoped` removes links the viewer cannot see. */
function issueBody(scoped: boolean): string {
  return `json_object('workId',i.item,'repoId',i.repo,'issueKey',i.item,'title',i.title,
  'url','https://tracker.example.test/'||i.repo||'/issues/'||i.item,
  'state',CASE i.workflow WHEN 'in-progress' THEN 'running' ELSE 'queued' END,
  'workflowState',i.workflow,'evidenceRevision',i.evidence_rev,'updatedAtMs',${updated}i.evidence_rev,
  'priority',i.priority,
  'issueLabels',json(COALESCE((SELECT json_group_array(f.value_text ORDER BY f.value_text) FROM item_facet f
    WHERE f.p=i.p AND f.item=i.item AND f.facet='label'),'[]')),
  'linkedPulls',json(COALESCE((SELECT json_group_array(${pullSummary} ORDER BY pl.pr_number)
    FROM item_edge e JOIN source_item pl ON pl.p=e.peer_p AND pl.item=e.peer ${scoped ? scopedLinks : ""}
    WHERE e.p=i.p AND e.item=i.item AND e.relation='pull'),'[]')))`;
}

const pullBody = `json_object('workId',i.item,'repoId',i.repo,'prNumber',i.pr_number,'title',i.title,
  'url','https://forge.example.test/'||i.repo||'/pull/'||i.pr_number,
  'state',CASE ${rank("i")} WHEN 0 THEN 'ready-to-merge' WHEN 1 THEN 'checking' ELSE 'blocked' END,
  'evidenceRevision',i.evidence_rev,'updatedAtMs',${updated}i.evidence_rev,'author',i.author,
  'mergeableState',i.mergeable_state,'unresolvedThreadCount',i.unresolved,'commentCount',i.comments,
  'additions',i.additions,'deletions',i.deletions,'changedFiles',i.changed_files,
  'mergeTarget',json_object('forgeId','fg','repoId',i.repo,'pullId',i.item,'prNumber',i.pr_number,
    'headSha',i.head_sha,'baseSha',i.base_sha,'baseRef','main','evidenceRevision',i.evidence_rev))`;

export const bodyOf = (scoped: boolean) =>
  `CASE i.source_kind WHEN 'issue' THEN ${issueBody(scoped)} ELSE ${pullBody} END`;

/** Sort keys. Work orders by priority, Merge by readiness; ties by id. */
export const workTuple = "CAST(i.priority AS TEXT)";
export const mergeTuple = `CAST(${rank("i")} AS TEXT)`;
/** A pull belongs to Merge when it is open and not a draft. */
export const mergeMember =
  "i.source_kind='pull' AND i.source_state='open' AND i.draft=0";
