// Scope: the last question before a proposal: does the evidence the work
// started from still stand? Only the dispatcher's own answer, for this attempt
// and with the same evidence, lets a proposal be made.
import { staleFacts } from "./evidence.ts";
import type { Prepared, Session } from "./prepare.ts";
import {
  newId,
  type Order,
  readRefreshAnswer,
  refreshBody,
} from "./protocol.ts";
import type { Arrival } from "./inbox.ts";
import { EXIT, type Refusal, refuse } from "./refusal.ts";
import { readSnapshot } from "./snapshot.ts";
import { now } from "./time.ts";
import { cancelled, type Ending } from "./watch.ts";

/** Longer than the dispatcher takes for one look at the evidence. Matches
 * release 44 so a confirmed snapshot cannot outlive five seconds. */
export const REFRESH_MS = 5_000;
const LEAST_WAIT_MS = 1_000;
const MAX_LOOKS = 10;

/** The evidence could not be read now, which says nothing of whether it
 * changed. */
interface Unread {
  readonly unread: Refusal;
  readonly retryMs: number;
}
type Answered = Ending | Unread | undefined;

/** How long a finished proposal waits after a look in vain. Each wait takes
 * twice the part of the time left that the one before took, so that the last
 * look comes just before the deadline, however long the evidence stays away. */
export const waitAfter = (look: number, retryMs: number, leftMs: number) =>
  Math.max(
    LEAST_WAIT_MS,
    retryMs,
    (leftMs - REFRESH_MS) / 2 ** (MAX_LOOKS - 1 - look),
  );

/** What the dispatcher's answer to a refresh means for a finished proposal: nothing when it stands. */
function refreshed(
  body: string,
  asked: readonly string[],
  order: Order,
  prepared: Prepared,
  root: string,
  commonDir: string,
): Answered | "late" {
  const read = readRefreshAnswer(body);
  if (!read.ok) return { broken: read };
  const answer = read.value;
  const { replyTo = "" } = answer;
  // The answer to an earlier look says nothing of now.
  if (asked.slice(0, -1).includes(replyTo)) return "late";
  if (replyTo !== asked.at(-1))
    return {
      broken: refuse("invalid-request", "the answer is to another refresh"),
    };
  if (answer.kind === "error") {
    const { code, reason, retryMs } = answer.payload;
    if (code === "stale-revision")
      return refuse(
        code,
        `the evidence changed while the work was done: ${reason}`,
      );
    const unread = refuse(
      "dependency-unavailable",
      `the dispatcher could not refresh the evidence (${code}: ${reason})`,
    );
    return retryMs === undefined ? unread : { unread, retryMs };
  }
  const { workId, attempt } = answer.payload;
  if (workId !== order.payload.workId || attempt !== order.payload.attempt)
    return {
      broken: refuse("invalid-request", "the answer is about another attempt"),
    };
  if (answer.kind === "worker.evidence.superseded") return { exit: EXIT.ended };
  const after = readSnapshot(root, answer.payload.snapshot, order);
  if (!after.ok) return after;
  const stale = staleFacts(order, prepared.snapshot, after.value, commonDir);
  return stale.length === 0
    ? undefined
    : refuse(
        "stale-revision",
        `the evidence changed while the work was done: ${stale.join(", ")}`,
      );
}

/** Asks whether the evidence still stands; an ending, or nothing when the
 * proposal may be made. A finished proposal waits for evidence that cannot be
 * read now, as long as the order's deadline leaves time to ask again. */
export async function confirm(
  order: Order,
  prepared: Prepared,
  session: Session,
  /** The git directory that holds the order's commits. */
  commonDir: string,
): Promise<Ending | undefined> {
  const { deadlineAtMs } = order.payload.execution;
  const asked: string[] = [];
  for (;;) {
    const answered = await ask(asked, order, prepared, session, commonDir);
    if (answered === undefined || !("unread" in answered)) return answered;
    const leftMs = deadlineAtMs - now();
    const waitMs = waitAfter(asked.length, answered.retryMs, leftMs);
    if (asked.length === MAX_LOOKS || waitMs >= leftMs) return answered.unread;
    const againAtMs = now() + waitMs;
    session.say(`${answered.unread.reason}; the result waits`);
    const ended = await waitUntil(againAtMs, order, session);
    if (ended) return ended;
  }
}

/** Lets the time pass, unless the session ends first. */
async function waitUntil(
  untilMs: number,
  order: Order,
  session: Session,
): Promise<Ending | undefined> {
  for (let left = untilMs - now(); left > 0; left = untilMs - now()) {
    const arrival = await session.inbox.next(left);
    const ended = arrival && endedBy(arrival, order, session);
    if (ended) return ended;
  }
  return undefined;
}

/** How the session ends by what arrived, if it does. */
function endedBy(
  arrival: Arrival,
  order: Order,
  session: Session,
): Ending | undefined {
  if (arrival.on === "closed" || arrival.on === "stopped")
    return { exit: EXIT.ended };
  if (arrival.on === "refused") return { broken: arrival.refusal };
  if (arrival.frame.kind !== "worker.cancel") return undefined;
  const cancel = cancelled(arrival.frame.body, order, session.say);
  if (cancel === undefined) return undefined;
  return "broken" in cancel ? cancel : { exit: EXIT.ended };
}

async function ask(
  /** The questions so far, which this one joins. */
  asked: string[],
  order: Order,
  prepared: Prepared,
  session: Session,
  commonDir: string,
): Promise<Answered> {
  const id = newId();
  asked.push(id);
  const { workId, attempt, snapshot, execution } = order.payload;
  const question = refreshBody(id, {
    workId,
    attempt,
    knownEvidenceRevision: snapshot.evidenceRevision,
  });
  if (!question.ok) return question;
  const sent = await session.write(
    "worker.evidence.refresh",
    question.value,
    execution.deadlineAtMs,
  );
  if (!sent.ok) return sent;
  return awaitRefresh(asked, order, prepared, session, commonDir);
}

async function awaitRefresh(
  asked: readonly string[],
  order: Order,
  prepared: Prepared,
  session: Session,
  commonDir: string,
): Promise<Answered> {
  const until = Math.min(
    now() + REFRESH_MS,
    order.payload.execution.deadlineAtMs,
  );
  while (now() < until) {
    const arrival = await session.inbox.next(until - now());
    if (arrival === undefined) continue;
    const ended = endedBy(arrival, order, session);
    if (ended) return ended;
    if (arrival.on === "frame" && arrival.frame.kind !== "worker.cancel") {
      const answered = refreshed(
        arrival.frame.body,
        asked,
        order,
        prepared,
        session.root,
        commonDir,
      );
      if (answered !== "late") return answered;
    }
  }
  return {
    unread: refuse(
      "dependency-unavailable",
      "the dispatcher did not confirm the evidence in time",
    ),
    retryMs: 0,
  };
}
