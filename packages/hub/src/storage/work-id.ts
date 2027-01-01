// Scope: the one name a source item has as work. It is built from the item's
// own key, so it reads back to the same item and needs no table.
import { createHash } from "node:crypto";
import { canonicalJson, parseStoredJson, repoPartition } from "./records.ts";
import type { SourceItemRef } from "./source-model.ts";

const MAX_LENGTH = 128;
const SUBJECT_ID = /^[A-Za-z0-9._:/-]+$/;
const PART = /^[A-Za-z0-9._-]+$/;
const TRACKER = "tracker:";
const REPOSITORY = "repo:";

function parts(body: string, count: number): readonly unknown[] {
  const value = parseStoredJson(body);
  return Array.isArray(value) && value.length === count ? value : [];
}

const isPart = (value: unknown): value is string =>
  typeof value === "string" && PART.test(value);

function joined(values: readonly string[]): string | undefined {
  const id = values.join(":");
  return id.length <= MAX_LENGTH ? id : undefined;
}

/** `issue:<tracker>:<namespace>:<item ID>`, with nothing between the colons
 * when the tracker has no namespaces, or `pull:<forge>:<repository ID>:<number>`.
 * An item whose key holds any other character, or is too long, has no work ID. */
export function workIdOf({
  partition,
  item,
}: SourceItemRef): string | undefined {
  // SQLite can give the bytes of a damaged key.
  if (typeof partition !== "string" || typeof item !== "string")
    return undefined;
  if (partition.startsWith(TRACKER)) {
    const tracker = partition.slice(TRACKER.length);
    const [namespace, itemId] = parts(item, 2);
    return isPart(tracker) &&
      (namespace === null || isPart(namespace)) &&
      isPart(itemId)
      ? joined(["issue", tracker, namespace ?? "", itemId])
      : undefined;
  }
  if (!partition.startsWith(REPOSITORY)) return undefined;
  const [forge, repositoryId] = parts(partition.slice(REPOSITORY.length), 2);
  const [kind, number] = parts(item, 2);
  return kind === "pull" &&
    isPart(forge) &&
    isPart(repositoryId) &&
    typeof number === "number"
    ? joined(["pull", forge, repositoryId, String(number)])
    : undefined;
}

/** Whether this work's recorded result outlives the process that claimed it, so
 * that the host's next process may publish it. */
export const keepsResult = (workId: string): boolean =>
  workId.startsWith("issue:") || workId.startsWith("pull:");

/** The item a work ID names. Only the form `workIdOf` writes names one. */
export function sourceItemOf(workId: string): SourceItemRef | undefined {
  const [kind, source = "", scope = "", id = "", ...more] = workId.split(":");
  if (more.length || !source || !id) return undefined;
  const ref =
    kind === "issue"
      ? {
          partition: `${TRACKER}${source}`,
          item: canonicalJson([scope || null, id]),
        }
      : kind === "pull" && scope && /^[1-9]\d{0,14}$/.test(id)
        ? {
            partition: repoPartition(source, scope),
            item: canonicalJson(["pull", Number(id)]),
          }
        : undefined;
  return ref && workIdOf(ref) === workId ? ref : undefined;
}

/** Stable `subjectId` (`<= 128` chars, contract charset) for an Inbox item. */
export function inboxSubjectId(prefix: string, key: string): string {
  const direct = `${prefix}:${key}`;
  if (direct.length <= MAX_LENGTH && SUBJECT_ID.test(direct)) return direct;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return `${prefix}:${digest}`;
}

/** The Inbox item of a result that waits for a person's approval. */
export const publicationInboxId = (approvalId: string): string =>
  inboxSubjectId("publication", approvalId);

/** One waiting result as a card shows it. A host may revise its result and keep
 * the approval it asked for, and a person may take an approval back, so the
 * attempt, the exact preview and the last decision about it belong to the name:
 * the Inbox item stays, and a press on the earlier state is refused. */
export const publicationOccurrence = ({
  approvalId,
  attempt,
  digest = "none",
  decisionId = "none",
}: {
  readonly approvalId: string;
  readonly attempt: number;
  readonly digest?: string | undefined;
  readonly decisionId?: string | undefined;
}): string =>
  inboxSubjectId(
    "publication",
    `${approvalId}:${attempt}:${digest}:${decisionId}`,
  );

/** The Inbox item of a pull request that is ready to merge at this head. */
export function mergeReadyInboxId(
  pullId: string,
  item: {
    readonly headSha: string | null;
    readonly evidenceRevision: number;
  },
): string {
  const ref = item.headSha ?? String(item.evidenceRevision);
  return inboxSubjectId("merge-ready", `${pullId}:${ref}`);
}

/** One ready pull request as a card shows it. The same head may be read again
 * with another base, check or review, so its evidence belongs to the name. */
export const mergeReadyOccurrence = (
  pullId: string,
  item: {
    readonly headSha: string | null;
    readonly evidenceRevision: number;
  },
): string =>
  inboxSubjectId(
    "merge-ready",
    `${pullId}:${item.headSha ?? "none"}:${item.evidenceRevision}`,
  );

/** What starts the request ID of a hold that the Hub places with an Inbox item. */
const HUB_HOLD = /^(?:refused|question):/;

/** The name a viewer reads and releases a hold or stop by. The hold of a refused
 * result or of an agent's question keeps its request ID, which its Inbox item
 * carries too. Any other gets a digest: a person or an administrator may have written its request ID, and
 * that text is not for every viewer. The two forms never share a prefix. */
export function holdIdOf(requestId: string, actor: string): string {
  if (
    actor === "hub" &&
    HUB_HOLD.test(requestId) &&
    requestId.length <= MAX_LENGTH &&
    SUBJECT_ID.test(requestId)
  )
    return requestId;
  return `hold:${holdDigest(requestId).slice(0, 32)}`;
}

const holdDigest = (requestId: string): string =>
  createHash("sha256").update(requestId).digest("hex");

/** The same hold in a form that a person can type, as chat and refusals show
 * it. A release takes either form. */
export const shortHoldIdOf = (requestId: string): string =>
  `hold:${holdDigest(requestId).slice(0, 12)}`;

export function retryInboxId(workId: string, attempt: number): string {
  const category = workId.startsWith("pull:") ? "followup" : "exhausted";
  return inboxSubjectId(category, `${workId}:${attempt}`);
}
