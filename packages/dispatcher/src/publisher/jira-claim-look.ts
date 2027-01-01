// Scope: one look at a Jira issue that is being claimed: its history, its
// comments, what the Hub knows of the claim markers in them, and the issue
// itself, in this order, with the proof's verdict on all of it. It also holds
// the marker's text. It reads and never writes.
import type { JiraEvidence } from "@jig/protocol/jira-claim";
import {
  isReadable,
  type JiraClaimField,
  type JiraClaimIntent,
  type JiraClaimVerdict,
  jiraClaimVerdict,
  type JiraHistoryEntry,
  type JiraMarkerComment,
  type JiraSentWrite,
} from "./jira-claim-history.ts";
import type { ClaimedIssue, JiraClaimHub } from "./jira-claim-hub.ts";
import type { jiraClient, JiraIssue, JiraList } from "./jira.ts";
import { Unanswered } from "./problem.ts";

type JiraClient = ReturnType<typeof jiraClient>;
type JiraComment = Awaited<
  ReturnType<JiraClient["comments"]>
>["entries"][number];

const HUB_SILENT =
  "The Hub did not say what it knows of the issue's claim markers";
const MARKER = /\[jig-claim hub=([^\s\]]+) lease=([^\s\]]+)\]/g;

/** The comment that tells other servers, and people, who works on the issue. */
export const markerText = (hubId: string, leaseId: string) =>
  `Jig is working on this issue. Please leave this comment here: it tells other servers that the issue is taken.\n[jig-claim hub=${hubId} lease=${leaseId}]`;

/** Whether a comment is a claim's marker and nothing else. */
export function isMarkerText(text: string): boolean {
  const [[, hubId = "", leaseId = ""] = []] = text.matchAll(MARKER);
  return text === markerText(hubId, leaseId);
}

/** The markers in a comment. An edit can put one into an old comment, so the
 * later of its two times counts. A comment that cannot be read may hold one,
 * and stands as a marker without names, which the proof never takes. */
function markersOf({
  id,
  author,
  createdAtMs,
  updatedAtMs,
  text,
}: JiraComment): JiraMarkerComment[] {
  const comment = {
    id,
    author,
    createdAtMs: Math.max(createdAtMs, updatedAtMs),
  };
  if (text === null) return [{ ...comment, hubId: "", leaseId: "" }];
  return [...text.matchAll(MARKER)].map(([, hubId = "", leaseId = ""]) => ({
    ...comment,
    hubId,
    leaseId,
  }));
}

/** When Jira shows that a write arrived: the time of its new history entry.
 * One that fits exactly comes before one that landed on another value. */
export function writtenAtMs(
  { entries }: JiraList<JiraHistoryEntry>,
  intent: JiraClaimIntent,
  write: JiraSentWrite,
): number | undefined {
  const seen = new Set(intent.seenEntryIds);
  const fits = (isExact: boolean) =>
    entries.find(
      ({ id, author, items, createdAtMs }) =>
        !seen.has(id) &&
        author?.accountId === intent.accountId &&
        Number.isSafeInteger(createdAtMs) &&
        items.some(
          ({ fieldId, from, to }) =>
            fieldId === write.field &&
            to === write.to &&
            (!isExact || from === write.from),
        ),
    );
  return (fits(true) ?? fits(false))?.createdAtMs;
}

/** When Jira shows the marker of this very claim. */
export function markedAtMs(
  { entries }: JiraList<JiraComment>,
  { accountId, hubId, leaseId }: JiraClaimIntent,
): { readonly commentId: string; readonly atMs: number } | undefined {
  const own = entries.find(
    (comment) =>
      comment.author?.accountId === accountId &&
      Number.isSafeInteger(comment.createdAtMs) &&
      markersOf(comment).some(
        (marker) => marker.hubId === hubId && marker.leaseId === leaseId,
      ),
  );
  return own && { commentId: own.id, atMs: own.createdAtMs };
}

type Own = Pick<JiraClaimIntent, "accountId" | "hubId" | "leaseId">;
const isEarlier =
  (own: Own) =>
  ({ author, hubId, leaseId }: JiraMarkerComment) =>
    author?.accountId === own.accountId &&
    hubId === own.hubId &&
    leaseId !== own.leaseId;

/** Whether an earlier claim that this Hub knows still has its marker here. Only
 * comments that were read to their end can say no. */
export async function hasEarlierClaim(
  { client, hub, claimed, itemId }: JiraClaimPlace,
  own: Own,
  signal: AbortSignal,
): Promise<boolean> {
  const { entries, complete } = await client.comments(itemId, signal);
  const found = entries.flatMap(markersOf).filter(isEarlier(own));
  if (found.length > 0) {
    const leaseIds = found.map(({ leaseId }) => leaseId);
    const facts = await hub.facts(claimed, leaseIds, signal);
    if (!facts) throw new Unanswered(HUB_SILENT);
    if (facts.knownLeaseIds.length > 0) return true;
  }
  if (!complete)
    throw new Unanswered("The issue's comments could not be read to their end");
  return false;
}

type FieldNow = "claimed" | "old" | "others";

export interface JiraClaimLook {
  readonly verdict: JiraClaimVerdict;
  readonly issue: JiraIssue;
  /** Whether the history and the comments were read to their ends, and all
   * that is new in them can be understood. */
  readonly isWhole: boolean;
  /** The fields that stand as this claim needs them now: what it wrote is
   * shown as its own, and the rest is as it was before. */
  readonly stands: Readonly<Record<JiraClaimField, boolean>>;
  /** Where the history shows what this claim wrote to a field: whether the
   * field still has that, has its old value back, or has somebody else's. */
  readonly now: Readonly<Partial<Record<JiraClaimField, FieldNow>>>;
  /** What the Hub has to hear when the project stops. */
  readonly evidence: JiraEvidence | undefined;
  /** Whether the Hub has stopped the project already, for whatever reason. */
  readonly isStopped: boolean;
  /** Whether a claim of this Hub from before still has its marker here. */
  readonly hasEarlierMarker: boolean;
  /** Every comment that holds a claim marker or may hold one, as text. */
  readonly markers: string;
}

export interface JiraClaimPlace {
  readonly client: JiraClient;
  readonly hub: JiraClaimHub;
  readonly claimed: ClaimedIssue;
  readonly projectId: string;
  readonly itemId: string;
  readonly now: () => number;
}

/** The issue comes last, so a change that the history shows late still shows
 * there. It throws when the issue is in another project. */
export async function lookAtClaim(
  { client, hub, claimed, projectId, itemId, now }: JiraClaimPlace,
  intent: JiraClaimIntent,
  sent: readonly JiraSentWrite[],
  signal: AbortSignal,
): Promise<JiraClaimLook> {
  const history = await client.history(itemId, signal);
  const comments = await client.comments(itemId, signal);
  const found = comments.entries.flatMap(markersOf);
  const leaseIds = found.map(({ leaseId }) => leaseId).filter(Boolean);
  const facts = await hub.facts(claimed, [...new Set(leaseIds)], signal);
  if (!facts) throw new Unanswered(HUB_SILENT);
  const issue = await client.readIssue(projectId, itemId, signal);
  const isSettled = ({ id, createdAtMs }: JiraMarkerComment) =>
    facts.settled.some(
      (one) =>
        one.reason === "foreign-marker" &&
        one.id === id &&
        createdAtMs <= one.atMs,
    );
  const markers = found.filter((marker) => !isSettled(marker));
  const evidence = {
    intent,
    sent,
    history,
    issue,
    markers: { comments: markers, complete: comments.complete },
    knownLeaseIds: facts.knownLeaseIds,
    confirmedAtMs: facts.confirmedAtMs,
  };
  const verdict = jiraClaimVerdict(evidence);
  const isSent = (field: JiraClaimField) =>
    sent.some((write) => write.field === field);
  const nowOf = (field: JiraClaimField, value: string | null) => {
    const own = sent.find((write) => write.field === field);
    if (!own || writtenAtMs(history, intent, own) === undefined) return {};
    const now: FieldNow =
      value === own.to ? "claimed" : value === own.from ? "old" : "others";
    return { [field]: now };
  };
  return {
    verdict,
    issue,
    isWhole: history.complete && comments.complete && isReadable(evidence),
    stands: {
      assignee: isSent("assignee")
        ? verdict.mayTakeBack.assignee
        : issue.assigneeId === intent.assigneeId,
      status: isSent("status")
        ? verdict.mayTakeBack.status
        : issue.statusId === intent.statusId,
    },
    now: {
      ...nowOf("assignee", issue.assigneeId),
      ...nowOf("status", issue.statusId),
    },
    evidence: evidenceOf(verdict, history.entries, markers, now),
    isStopped: facts.stopped,
    hasEarlierMarker: found.some(isEarlier(intent)),
    markers: JSON.stringify(found),
  };
}

/** Checks the token's account at first and whenever the file holds another
 * token than at the last check: consent that ended may come back with another
 * account, whose writes no proof would find. */
export function sameAccount(client: JiraClient, token: () => string) {
  let checked: string | undefined;
  return async (signal: AbortSignal): Promise<void> => {
    const current = token();
    if (current === checked) return;
    await client.checkAccount(signal);
    checked = current;
  };
}

/** Whether the issue still has the very markers of a look. */
export const showsMarkers = (
  { entries, complete }: JiraList<JiraComment>,
  { markers }: Pick<JiraClaimLook, "markers">,
): boolean =>
  complete && JSON.stringify(entries.flatMap(markersOf)) === markers;

function evidenceOf(
  { kind, restsOn }: JiraClaimVerdict,
  entries: readonly JiraHistoryEntry[],
  markers: readonly JiraMarkerComment[],
  now: () => number,
): JiraEvidence | undefined {
  if (kind !== "project-stops" || !restsOn) return undefined;
  const isEntry = restsOn.in === "history";
  const shown: readonly { id: string; createdAtMs: number }[] = isEntry
    ? entries
    : markers;
  const atMs = shown.find(({ id }) => id === restsOn.id)?.createdAtMs;
  return {
    reason: isEntry ? "unexplained-change" : "foreign-marker",
    id: restsOn.id,
    // Without a readable time it is news.
    atMs: atMs !== undefined && Number.isSafeInteger(atMs) ? atMs : now(),
  };
}
