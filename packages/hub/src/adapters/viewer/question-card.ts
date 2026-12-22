// Scope: the Inbox item of a question that an agent asks through the Hub, and
// what an older dashboard gets instead. The agent's text is passed on as data.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { QUESTION_PREFIX } from "../../storage/questions.ts";
import { framingDigest } from "../../storage/question-record.ts";
import type { WorkItem } from "../../storage/work-items.ts";

/** Each question can take 8 KiB, and every page of the feed carries them. The
 * others show once some of these are answered. */
const MAX_FULL_QUESTIONS = 40;

export function questionItem(
  { workId, attempt, item }: WorkItem,
  repoId: string,
): Omit<ViewerInboxItem, "summary"> | undefined {
  const waiting = attempt?.question;
  const [, tracker, namespace, issueId] = workId.split(":");
  if (!waiting || !tracker || !issueId) return undefined;
  const { occurrenceId, question } = waiting;
  const issueKey = item.issueKey ?? issueId;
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
      receiver: `pickup@${repoId}#${issueKey.replace(/^#/, "")}`,
      destination: {
        kind: "issue",
        issueRef: {
          trackerInstanceId: tracker,
          namespace: namespace || tracker,
          issueId,
          issueKey,
        },
      },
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
