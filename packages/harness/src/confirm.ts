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

const REFRESH_MS = 5_000;
/** The least time after the first look at evidence that could not be read. It
 * doubles with each look, since an attempt has only so many. */
const LEAST_WAIT_MS = 1_000;
const MAX_LOOKS = 10;

/** The evidence could not be read now, which says nothing of whether it
 * changed. The dispatcher named when to ask again. */
interface Unread {
  readonly unread: Refusal;
  readonly retryMs: number;
}
type Answered = Ending | Unread | undefined;

/** What the dispatcher's answer to a refresh means for a finished proposal: nothing when it stands. */
function refreshed(
  body: string,
  id: string,
  order: Order,
  prepared: Prepared,
  root: string,
  commonDir: string,
): Answered {
  const read = readRefreshAnswer(body);
  if (!read.ok) return { broken: read };
  const answer = read.value;
  if (answer.replyTo !== id)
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
  for (let look = 1; ; look += 1) {
    const answered = await ask(order, prepared, session, commonDir);
    if (answered === undefined || !("unread" in answered)) return answered;
    const leastMs = LEAST_WAIT_MS * 2 ** (look - 1);
    const againAtMs = now() + Math.max(leastMs, answered.retryMs);
    const { deadlineAtMs } = order.payload.execution;
    if (look === MAX_LOOKS || againAtMs >= deadlineAtMs) return answered.unread;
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
  order: Order,
  prepared: Prepared,
  session: Session,
  commonDir: string,
): Promise<Answered> {
  const id = newId();
  const { workId, attempt, snapshot, execution } = order.payload;
  const asked = refreshBody(id, {
    workId,
    attempt,
    knownEvidenceRevision: snapshot.evidenceRevision,
  });
  if (!asked.ok) return asked;
  const sent = await session.write(
    "worker.evidence.refresh",
    asked.value,
    execution.deadlineAtMs,
  );
  if (!sent.ok) return sent;
  return awaitRefresh(id, order, prepared, session, commonDir);
}

async function awaitRefresh(
  id: string,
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
    if (arrival.on === "frame" && arrival.frame.kind !== "worker.cancel")
      return refreshed(
        arrival.frame.body,
        id,
        order,
        prepared,
        session.root,
        commonDir,
      );
  }
  return refuse(
    "dependency-unavailable",
    "the dispatcher did not confirm the evidence in time",
  );
}
