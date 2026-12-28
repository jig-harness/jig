// Scope: whether work still stands on refreshed evidence, and which facts say
// that it does not. Facts are told by the names of their fields alone: what the
// fields hold was written by other people. A follow-up may outlive what
// ordinarily changes right after a merge; other work outlives no change.
import {
  DEFAULT_HOLD_LABELS,
  parseHoldLabels,
} from "@jig/protocol/hold-labels";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { carriedLabel } from "../../../plugin/shared/pr-labels/projection.ts";
import { canonicalJson } from "./digest.ts";
import { GitObjects } from "./git-objects.ts";
import { readBaseConfig } from "./pr-guidance.ts";
import type { Order } from "./protocol.ts";
import type { Snapshot } from "./snapshot.ts";

type Tracker = NonNullable<Snapshot["tracker"]>;
type Comment = NonNullable<Tracker["comments"]>[number];

/** When a snapshot was taken, and as which one: no fact that work is built on. */
const TAKEN: ReadonlySet<string> = new Set([
  "snapshotId",
  "evidenceRevision",
  "observedAtMs",
]);

const isSame = (one: unknown, other: unknown): boolean =>
  one === undefined || other === undefined
    ? one === other
    : canonicalJson(one) === canonicalJson(other);

const keysOf = (one: object, other: object): string[] => [
  ...new Set([...Object.keys(one), ...Object.keys(other)]),
];

/** A snapshot without its levels of trust. They grant nothing, so no work is
 * built on one, and a source may fail to tell one that it told before. */
const withoutTrust = (snapshot: Snapshot): Snapshot =>
  JSON.parse(JSON.stringify(snapshot), (key, value: unknown) =>
    key === "authorTrust" ? undefined : value,
  );

/** The facts that differ, such as `threads` or `tracker.state`. */
function changedFacts(before: Snapshot, after: Snapshot): string[] {
  const was: Readonly<Record<string, unknown>> = { ...before };
  const is: Readonly<Record<string, unknown>> = { ...after };
  return keysOf(was, is).flatMap((fact) => {
    const [one, other] = [was[fact], is[fact]];
    if (TAKEN.has(fact) || isSame(one, other)) return [];
    if (!isMapping(one) || !isMapping(other)) return [fact];
    return keysOf(one, other)
      .filter((field) => !isSame(one[field], other[field]))
      .map((field) => `${fact}.${field}`);
  });
}

/** What `from` holds beyond `others`, each comment counted as often as it is there. */
function beyond(
  from: readonly Comment[],
  others: readonly Comment[],
): Comment[] {
  const left = others.map(canonicalJson);
  return from.filter((comment) => {
    const at = left.indexOf(canonicalJson(comment));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/**
 * Whether comments were only added since `before` was taken. Trackers list them
 * in either order. An added one that is older than the snapshot is an edited
 * comment.
 * Every original comment must still be visible: a truncated snapshot cannot
 * establish that a missing comment was unchanged.
 */
function onlyGainedComments(before: Snapshot, after: Snapshot): boolean {
  const was = before.tracker?.comments ?? [];
  const is = after.tracker?.comments ?? [];
  const added = beyond(is, was);
  // Forges tell a comment's time to the second.
  const taken = Math.floor(before.observedAtMs / 1_000) * 1_000;
  if (added.some(({ createdAtMs }) => createdAtMs < taken)) return false;
  return beyond(was, is).length === 0;
}

/** The hold labels the repository configures at `commit`, or `undefined` when they cannot be read. */
function holdLabelsAt(
  commonDir: string,
  commit: string,
): readonly string[] | undefined {
  try {
    const config = readBaseConfig(new GitObjects(commonDir), commit);
    if (config.status === "missing") return DEFAULT_HOLD_LABELS;
    return config.status === "ok" ? parseHoldLabels(config.content) : undefined;
  } catch (error) {
    swallow(error, "unreadable hold labels: any changed label counts as one");
    return undefined;
  }
}

/** Whether the item has the hold labels it had, in any case. */
function keepsHolds(
  before: Snapshot,
  after: Snapshot,
  holds: readonly string[] | undefined,
): boolean {
  if (holds === undefined) return false;
  const [was, is] = [before, after].map(({ tracker }) =>
    holds.filter((label) => carriedLabel(tracker?.labels, label) !== undefined),
  );
  return isSame(was, is);
}

/** The facts whose change ends work on `order`, by field name; none when the work still stands on `refreshed`. */
export function staleFacts(
  order: Order,
  taken: Snapshot,
  refreshed: Snapshot,
  commonDir: string,
): string[] {
  const [before, after] = [withoutTrust(taken), withoutTrust(refreshed)];
  const changed = changedFacts(before, after);
  if (after.evidenceRevision < before.evidenceRevision)
    changed.push("evidenceRevision");
  if (order.kind !== "followup.execute") return changed;
  const { mergeSha } = order.payload;
  return changed.filter((fact) => {
    switch (fact) {
      case "pr.mergeableState":
        return false;
      case "tracker.comments":
        return !onlyGainedComments(before, after);
      case "tracker.labels":
        return !keepsHolds(before, after, holdLabelsAt(commonDir, mergeSha));
      default:
        return true;
    }
  });
}
