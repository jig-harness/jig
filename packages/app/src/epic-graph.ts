import type {
  IssueDependencyRef,
  ViewerRowUpdate,
  WorkflowState,
} from "@jig/protocol/contract";

type IssueFacts = {
  issueKey: string;
  workId: string;
  title: string | undefined;
  /** Known for an issue with a row of its own. */
  row: ViewerRowUpdate | undefined;
  workflowState: WorkflowState | undefined;
  closedAtMs: number | null | undefined;
  /** What the Hub does with it. Unknown for an issue only a link names. */
  state: ViewerRowUpdate["state"] | undefined;
  epicId: string | null | undefined;
  parentIssueId: string | null | undefined;
  parentIssueRef: IssueDependencyRef | undefined;
  blockedBy: IssueDependencyRef[] | undefined;
};

export type EpicIssue = IssueFacts & { id: string; ref: IssueDependencyRef };
export interface EpicDependency {
  from: EpicIssue;
  to: EpicIssue;
}

export function issueIdentity(ref: IssueDependencyRef): string {
  return JSON.stringify([ref.trackerInstanceId, ref.namespace, ref.issueId]);
}

/** The Hub's own name for an issue, which opens it without a row. The row that
 * names a linked issue is another record. */
export const issueWorkId = (ref: IssueDependencyRef): string =>
  `issue:${ref.trackerInstanceId}:${ref.namespace}:${ref.issueId}`;

/** Older replies name only a parent in the issue's own namespace. */
export function parentIssueOf({
  ref,
  parentIssueId,
  parentIssueRef,
}: EpicIssue) {
  return (
    parentIssueRef ??
    (parentIssueId
      ? { ...ref, issueId: parentIssueId, issueKey: parentIssueId }
      : undefined)
  );
}

/** Each issue once, whether it has a row of its own or a pull request names
 * it: those of one epic, or all. */
export function collectIssues(
  rows: Iterable<ViewerRowUpdate>,
  epicId?: string,
) {
  const issues = new Map<string, EpicIssue>();
  const primary = new Set<string>();
  let unknown = 0;
  for (const row of rows) {
    if ((epicId === undefined || row.epicId === epicId) && row.issueKey) {
      if (row.issueRef?.issueKey === row.issueKey) {
        const id = issueIdentity(row.issueRef);
        issues.set(id, {
          id,
          ref: row.issueRef,
          issueKey: row.issueKey,
          workId: row.workId,
          title: row.title,
          row,
          workflowState: row.workflowState,
          closedAtMs: row.closedAtMs,
          state: row.state,
          epicId: row.epicId,
          parentIssueId: row.parentIssueId,
          parentIssueRef: row.parentIssueRef,
          blockedBy: row.blockedBy,
        });
        primary.add(id);
      } else {
        unknown += 1;
      }
    }
    addLinked(row, epicId, primary, issues);
  }
  return { issues, unknown };
}

function dependenciesOf(issues: Map<string, EpicIssue>) {
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, EpicDependency[]>();

  const unresolved = new Set<string>();
  for (const issue of issues.values()) {
    let parents = 0;
    const dependencies = new Set(issue.blockedBy?.map(issueIdentity));
    if (issue.blockedBy === undefined) unresolved.add(issue.id);
    for (const id of dependencies) {
      const from = issues.get(id);
      if (from) {
        const edges = outgoing.get(id) ?? [];
        edges.push({ from, to: issue });
        outgoing.set(id, edges);
        parents += 1;
      } else {
        unresolved.add(issue.id);
      }
    }
    inDegree.set(issue.id, parents);
  }
  return { inDegree, outgoing, unresolved };
}

export function epicGraph(rows: Iterable<ViewerRowUpdate>, epicId: string) {
  const { issues, unknown } = collectIssues(rows, epicId);
  const { inDegree, outgoing, unresolved } = dependenciesOf(issues);
  const depths = new Map<string, number>();
  const queue = [...issues.values()].filter(
    (issue) => inDegree.get(issue.id) === 0,
  );
  const layers: EpicIssue[][] = [];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const issue = queue[cursor];
    if (!issue) break;
    const depth = depths.get(issue.id) ?? 0;
    const layer = layers[depth] ?? [];
    layer.push(issue);
    layers[depth] = layer;
    for (const { to } of outgoing.get(issue.id) ?? []) {
      const degree = (inDegree.get(to.id) ?? 0) - 1;
      inDegree.set(to.id, degree);
      depths.set(to.id, Math.max(depths.get(to.id) ?? 0, depth + 1));
      if (degree === 0) queue.push(to);
    }
  }
  const ordered = new Set(queue.map((issue) => issue.id));
  const cyclic = [...issues.keys()].filter((id) => !ordered.has(id));
  for (const id of cyclic) unresolved.add(id);
  const edges = [...outgoing.values()]
    .flat()
    .filter(({ from, to }) => ordered.has(from.id) && ordered.has(to.id));
  return {
    issues,
    layers,
    edges,
    unresolved,
    unknown,
    cyclic: cyclic.length > 0,
  };
}

function addLinked(
  row: ViewerRowUpdate,
  epicId: string | undefined,
  primary: Set<string>,
  issues: Map<string, EpicIssue>,
): void {
  for (const linked of row.linkedIssues ?? []) {
    if (epicId !== undefined && linked.epicId !== epicId) continue;
    const id = issueIdentity(linked);
    if (primary.has(id)) continue;
    issues.set(id, {
      id,
      ref: linked,
      issueKey: linked.issueKey,
      workId: issueWorkId(linked),
      title: linked.title,
      row: undefined,
      workflowState: linked.workflowState,
      closedAtMs: linked.closedAtMs,
      state: undefined,
      epicId: linked.epicId,
      parentIssueId: linked.parentIssueId,
      parentIssueRef: undefined,
      blockedBy: linked.blockedBy,
    });
  }
}
