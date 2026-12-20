// Scope: the partition and target strings the intake and the storage share. A
// target names one item or commit the way its observations resolve to it.
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import {
  canonicalJson,
  parseStoredJson,
  repoPartition,
  trackerPartition,
} from "../storage/records.ts";
import { issueItem, pullItem } from "../storage/source-facts.ts";
import type { InventoryScope, SourceTarget } from "../storage/source-model.ts";

export { issueItem as issueTarget, pullItem as pullTarget };

export function commitTarget(headSha: string): string {
  return canonicalJson(["commit", headSha]);
}

/** The partition a source's own items are in. */
export function subjectPartition(subject: SourceSubject): string {
  return subject.kind === "repository"
    ? repoPartition(subject.forgeId, subject.repoId)
    : trackerPartition(subject.trackerInstanceId);
}

export type ParsedTarget =
  | { readonly kind: "pull"; readonly prNumber: number }
  | { readonly kind: "commit"; readonly headSha: string }
  | {
      readonly kind: "issue";
      readonly namespace: string | null;
      readonly itemId: string;
    };

function repositoryTarget(
  name: unknown,
  value: unknown,
): ParsedTarget | undefined {
  if (name === "pull" && typeof value === "number")
    return { kind: "pull", prNumber: value };
  if (name === "commit" && typeof value === "string")
    return { kind: "commit", headSha: value };
  return undefined;
}

/** What a stored target names. A repository partition holds pulls and commits,
 * a tracker partition holds issues. */
export function parseTarget(input: SourceTarget): ParsedTarget | undefined {
  const parts = parseStoredJson(input.target);
  if (!Array.isArray(parts) || parts.length !== 2) return undefined;
  const [first, second]: unknown[] = parts;
  if (input.partition.startsWith("repo:"))
    return repositoryTarget(first, second);
  if (typeof second !== "string") return undefined;
  return first === null || typeof first === "string"
    ? { kind: "issue", namespace: first, itemId: second }
    : undefined;
}

/** The tracker namespace a target's issue is in. Null for a pull or commit,
 * whose partition is its repository. */
export function targetNamespace(target: SourceTarget): string | null {
  const parsed = parseTarget(target);
  return parsed?.kind === "issue" ? parsed.namespace : null;
}

export function scopeNamespace(scope: InventoryScope): string | null {
  return scope.kind === "issues" ? scope.namespace : null;
}
