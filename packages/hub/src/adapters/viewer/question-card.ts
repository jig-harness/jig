// Scope: the Inbox item of a question that an agent asks through the Hub, and
// what an older dashboard gets instead. The agent's text is passed on as data.
import type { ViewerDecision, ViewerInboxItem } from "@jig/protocol/contract";
import { QUESTION_PREFIX } from "../../storage/questions.ts";
import { framingDigest } from "../../storage/question-record.ts";
import type { WorkItem } from "../../storage/work-items.ts";

/** Each question can take 8 KiB, and every page of the feed carries them. The
 * others show once some of these are answered. */
const MAX_FULL_QUESTIONS = 40;

/** Who asks and about what: the pickup of an issue, or the follow-up of a pull
 * request's merge. */
function askerOf(
  { workId, item }: WorkItem,
  repoId: string,
): Pick<ViewerDecision, "receiver" | "destination"> | undefined {
  const [kind, source, namespace, id] = workId.split(":");
  if (!source || !id) return undefined;
  if (kind === "pull")
    return {
      receiver: `followup@${repoId}#${id}`,
      destination: {
        kind: "pull",
        forgeId: source,
        repoId,
        pullId: id,
        prNumber: Number(id),
      },
    };
  const issueKey = item.issueKey ?? id;
  return {
    receiver: `pickup@${repoId}#${issueKey.replace(/^#/, "")}`,
    destination: {
      kind: "issue",
      issueRef: {
        trackerInstanceId: source,
        namespace: namespace || source,
        issueId: id,
        issueKey,
      },
    },
  };
}

export function questionItem(
  work: WorkItem,
  repoId: string,
): Omit<ViewerInboxItem, "summary"> | undefined {
  const { workId, attempt } = work;
  const waiting = attempt?.question;
  const asker = askerOf(work, repoId);
  if (!waiting || !asker) return undefined;
  const { occurrenceId, question } = waiting;
  return {
    inboxId: occurrenceId,
    workId,
    repoId,
    occurrenceId,
    questionDigest: question.digest,
    category: "needs-decision",
    createdAtMs: question.askedAtMs,
    decision: {
      occurrenceId,
      questionDigest: question.digest,
      ...asker,
      key: `question-${attempt.number}`,
      framingDigest: framingDigest(question.record),
      framing: question.record,
      answerTo: "hub",
    },
  };
}

const asksThroughHub = ({ inboxId }: ViewerInboxItem) =>
  inboxId.startsWith(QUESTION_PREFIX);

/** Keep the oldest questions whole, and send only the summary of the others. */
export function boundedQuestions(
  items: readonly ViewerInboxItem[],
): readonly ViewerInboxItem[] {
  let full = 0;
  return items.map((item) => {
    if (!asksThroughHub(item)) return item;
    full += 1;
    if (full <= MAX_FULL_QUESTIONS) return item;
    const { decision: _decision, ...rest } = item;
    return rest;
  });
}
