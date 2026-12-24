// Scope: exclusive-target canonicalization and default target derivation
// shared between gates, incremental refresh and offer admission.
import type { ExclusiveTargetSpec, WorkItemState } from "./types.ts";

/** Canonical key matching `targetKey` in `packages/hub/src/storage/work.ts`. */
export function exclusiveTargetKey(target: ExclusiveTargetSpec): string {
  if (target.kind === "branch") {
    return `branch:${JSON.stringify([
      target.sourceInstanceId,
      target.repositoryId,
      target.ref,
    ])}`;
  }
  return `tracker-assignment:${JSON.stringify([
    target.sourceInstanceId,
    target.workspaceId,
    target.itemId,
  ])}`;
}

export function defaultExclusiveTargets(
  item: WorkItemState,
): readonly ExclusiveTargetSpec[] {
  if (item.exclusiveTargets !== undefined) return item.exclusiveTargets;
  if (item.target.targetKind === "pickup") {
    const subjects = item.target.subjects ?? [item.target.itemId];
    return subjects.map((subjectId) => ({
      kind: "tracker-assignment" as const,
      sourceInstanceId: item.repo,
      workspaceId: item.repo,
      itemId: subjectId,
    }));
  }
  if (item.target.targetKind === "pr-branch") {
    const ref = item.target.branch.startsWith("refs/heads/")
      ? item.target.branch
      : `refs/heads/${item.target.branch}`;
    return [
      {
        kind: "branch" as const,
        sourceInstanceId: item.repo,
        repositoryId: item.repo,
        ref,
      },
    ];
  }
  if (item.target.targetKind === "followup") {
    return item.target.owedArms.map((arm) => ({
      kind: "tracker-assignment" as const,
      sourceInstanceId: item.repo,
      workspaceId: item.repo,
      itemId: arm,
    }));
  }
  return [];
}

export function dedupeExclusiveTargets(
  targets: readonly ExclusiveTargetSpec[],
): ExclusiveTargetSpec[] {
  const seen = new Set<string>();
  const out: ExclusiveTargetSpec[] = [];
  for (const target of targets) {
    const key = exclusiveTargetKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}
