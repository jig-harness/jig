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
import { EXIT, refuse } from "./refusal.ts";
import { readSnapshot } from "./snapshot.ts";
import { now } from "./time.ts";
import { cancelled, type Ending } from "./watch.ts";

const REFRESH_MS = 5_000;

/** What the dispatcher's answer to a refresh means for a finished proposal: nothing when it stands. */
function refreshed(
  body: string,
  id: string,
  order: Order,
  prepared: Prepared,
  root: string,
  commonDir: string,
): Ending | undefined {
  const read = readRefreshAnswer(body);
  if (!read.ok) return { broken: read };
  const answer = read.value;
  if (answer.replyTo !== id)
    return {
      broken: refuse("invalid-request", "the answer is to another refresh"),
    };
  if (answer.kind === "error")
    return refuse(
      "dependency-unavailable",
      `the dispatcher could not refresh the evidence (${answer.payload.code}: ${answer.payload.reason})`,
    );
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

/** Asks whether the evidence still stands; an ending, or nothing when the proposal may be made. */
export async function confirm(
  order: Order,
  prepared: Prepared,
  session: Session,
  /** The git directory that holds the order's commits. */
  commonDir: string,
): Promise<Ending | undefined> {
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
): Promise<Ending | undefined> {
  const until = Math.min(
    now() + REFRESH_MS,
    order.payload.execution.deadlineAtMs,
  );
  while (now() < until) {
    const arrival = await session.inbox.next(until - now());
    if (arrival === undefined) continue;
    if (arrival.on === "closed" || arrival.on === "stopped")
      return { exit: EXIT.ended };
    if (arrival.on === "refused") return { broken: arrival.refusal };
    if (arrival.frame.kind !== "worker.cancel")
      return refreshed(
        arrival.frame.body,
        id,
        order,
        prepared,
        session.root,
        commonDir,
      );
    const cancel = cancelled(arrival.frame.body, order, session.say);
    if (cancel === undefined) continue;
    return "broken" in cancel ? cancel : { exit: EXIT.ended };
  }
  return refuse(
    "dependency-unavailable",
    "the dispatcher did not confirm the evidence in time",
  );
}
