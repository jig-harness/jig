// Scope: the key of a resource that one attempt at a time holds, a source branch
// or a tracker assignment, in the form that names the source instance and in the
// earlier one. The Hub decides with the first and stores the one it is set to.
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { sourceItemOf } from "./work-id.ts";

export type ExclusiveTarget =
  | {
      readonly kind: "branch";
      readonly sourceInstanceId: string;
      readonly repositoryId: string;
      readonly ref: string;
    }
  | {
      readonly kind: "tracker-assignment";
      readonly sourceInstanceId: string;
      readonly workspaceId: string;
      readonly itemId: string;
    };

const TRACKER_PARTITION = "tracker:";

export interface TargetKey {
  readonly kind: ExclusiveTarget["kind"];
  readonly id: string;
}

export function targetKey(target: ExclusiveTarget): TargetKey {
  switch (target.kind) {
    case "branch":
      if (!target.ref.startsWith("refs/heads/") || target.ref === "refs/heads/")
        throw new HubStorageError(
          "invalid-input",
          "expected a full source branch ref",
        );
      return {
        kind: target.kind,
        id: canonicalJson([
          identifier(target.sourceInstanceId),
          identifier(target.repositoryId),
          identifier(target.ref),
        ]),
      };
    case "tracker-assignment":
      return {
        kind: target.kind,
        id: canonicalJson([
          identifier(target.sourceInstanceId),
          identifier(target.workspaceId),
          identifier(target.itemId),
        ]),
      };
  }
}

/** A lease or offer stored without the source instance names the workspace and
 * the item of a tracker assignment only. Such a lease holds the item until its
 * attempt ends, whichever source asks. */
function earlierKey({ kind, id }: TargetKey): string | undefined {
  const parts = parseStoredJson(id);
  return kind === "tracker-assignment" &&
    Array.isArray(parts) &&
    parts.length === 3
    ? canonicalJson(parts.slice(1))
    : undefined;
}

/** The key to store. Releases before the source instance joined the key refuse
 * an offer that names it, so the Hub leaves it out until it is set to name it. */
export function writtenKey(target: TargetKey, namesSource = false): TargetKey {
  const id = namesSource ? undefined : earlierKey(target);
  return id === undefined ? target : { kind: target.kind, id };
}

function heldByEarlierKey(tx: Queries, target: TargetKey): boolean {
  const earlier = earlierKey(target);
  return (
    earlier !== undefined &&
    !!first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${target.kind} AND resource_id=${earlier}`,
    )
  );
}

/** The key under which an attempt holds this target, which is the earlier one
 * when its claim was stored without the source instance. */
export function claimedKey(
  target: TargetKey,
  claimed: readonly { readonly kind: string; readonly id: string }[],
): TargetKey {
  const { kind } = target;
  const id = earlierKey(target);
  return id !== undefined &&
    claimed.some((held) => held.kind === kind && held.id === id)
    ? { kind, id }
    : target;
}

/** Whether an attempt holds this target, under either form of its key. */
export function targetHeld(tx: Queries, target: TargetKey): boolean {
  const { kind, id } = target;
  return (
    !!first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${kind} AND resource_id=${id}`,
    ) || heldByEarlierKey(tx, target)
  );
}

export function storedTargetId(kind: string, id: unknown): id is string {
  if (typeof id !== "string" || !id) return false;
  const parts = parseStoredJson(id);
  if (!Array.isArray(parts) || !parts.every(isIdentifier)) return false;
  if (kind === "branch") {
    if (parts.length !== 3) return false;
    const ref = parts[2];
    if (!ref?.startsWith("refs/heads/") || ref === "refs/heads/") return false;
  } else if (parts.length !== 3 && parts.length !== 2) return false;
  return canonicalJson(parts) === id;
}

/** Give a target stored under the earlier key its source instance, which the
 * offer names beside it: in the issue it follows up, or in the item it read. */
export function withSourceInstance(
  { kind, id }: TargetKey,
  inputs: readonly { readonly partition: string; readonly target: string }[],
  issue: string | undefined,
): TargetKey {
  const parts = parseStoredJson(id) as string[];
  if (kind !== "tracker-assignment" || parts.length !== 2) return { kind, id };
  const partition = issue
    ? sourceItemOf(issue)?.partition
    : inputs.find(
        (input) =>
          input.target === id && input.partition.startsWith(TRACKER_PARTITION),
      )?.partition;
  return partition === undefined
    ? { kind, id }
    : {
        kind,
        id: canonicalJson([
          partition.slice(TRACKER_PARTITION.length),
          ...parts,
        ]),
      };
}
