// Scope: an agent under way, until it ends by itself or is ended: by a cancel
// for its own attempt, by input no session may carry, by a dispatcher that no
// longer listens, or by the order's deadline.
import type { Agent, AgentEnd } from "./agent.ts";
import type { Session } from "./prepare.ts";
import { type Order, readIncoming } from "./protocol.ts";
import { EXIT, type Refusal, refuse } from "./refusal.ts";
import { now, within } from "./time.ts";

/** The input itself was not what a session may carry; no order is answered any more. */
export interface Broken {
  readonly broken: Refusal;
}

/** How an attempt ended without a proposal: with an exit code and no reply, on broken input, or with a refusal to send. */
export type Ending = { readonly exit: number } | Broken | Refusal;

const STOP_MS = 5_000;
/** A cancelled group is killed this long before its cleanup deadline. */
const CLEANUP_MARGIN_MS = 500;

/** What a frame means to an attempt under way: a cancel that is its own ends it, and no other message belongs here. */
export function cancelled(
  body: string,
  order: Order,
  say: (line: string) => void,
): { readonly cleanupDeadlineAtMs: number } | Broken | undefined {
  const read = readIncoming(body);
  if (!read.ok) return { broken: read };
  if (read.value.kind !== "worker.cancel")
    return {
      broken: refuse(
        "invalid-request",
        `${read.value.kind} arrived while an order was under way`,
      ),
    };
  const { workId, attempt, cleanupDeadlineAtMs } = read.value.payload;
  if (workId === order.payload.workId && attempt === order.payload.attempt)
    return { cleanupDeadlineAtMs };
  say("a cancel for another work or attempt was not obeyed");
  return undefined;
}

interface Stop {
  readonly ending: Ending;
  readonly graceMs: number;
  readonly cleanupDeadlineAtMs?: number;
}

/** Takes what arrived: an ending, with the time its group has to end, or nothing when the attempt goes on. */
function interruption(order: Order, session: Session): Stop | undefined {
  const arrival = session.inbox.take();
  if (arrival === undefined) return undefined;
  if (arrival.on === "closed" || arrival.on === "stopped")
    return { ending: { exit: EXIT.ended }, graceMs: STOP_MS };
  if (arrival.on === "refused")
    return { ending: { broken: arrival.refusal }, graceMs: STOP_MS };
  const cancel = cancelled(arrival.frame.body, order, session.say);
  if (cancel === undefined) return undefined;
  if ("broken" in cancel) return { ending: cancel, graceMs: STOP_MS };
  const left = cancel.cleanupDeadlineAtMs - now() - CLEANUP_MARGIN_MS;
  return {
    ending: { exit: EXIT.ended },
    graceMs: Math.min(Math.max(left, 0), STOP_MS),
    cleanupDeadlineAtMs: cancel.cleanupDeadlineAtMs,
  };
}

const INCOMPLETE = refuse(
  "internal-defect",
  "the agent cleanup could not be confirmed",
);

export const LATE = refuse("deadline-passed", "the order's deadline passed");

/** What pending input ends the attempt with before its agent starts, or undefined. */
export function pendingEnding(
  order: Order,
  session: Session,
): Ending | undefined {
  while (session.inbox.hasArrival) {
    const stop = interruption(order, session);
    if (stop !== undefined) return stop.ending;
  }
  return undefined;
}

/** The pauses before a client that could not reach its sign-in is asked again: three minutes together. */
const SIGN_IN_PAUSES_MS = [5_000, 10_000, 30_000, 60_000, 75_000];

/**
 * What `once` came to, done again after a pause for as long as `isLost` says
 * that it only failed to reach the sign-in. A network that is away for a
 * moment then costs the item no attempt.
 */
export async function untilSignedIn<T>(
  once: () => Promise<T>,
  isLost: (came: T) => boolean,
  order: Order,
  session: Session,
): Promise<T | Ending> {
  for (const pauseMs of SIGN_IN_PAUSES_MS) {
    const came = await once();
    const untilMs = now() + pauseMs;
    if (!isLost(came) || untilMs >= order.payload.execution.deadlineAtMs)
      return came;
    session.say(
      `antigravity could not reach its sign-in; asked again in ${pauseMs / 1_000} s`,
    );
    while (now() < untilMs) {
      const ending = pendingEnding(order, session);
      if (ending !== undefined) return ending;
      await within(untilMs - now(), session.inbox.arrived(), undefined);
    }
  }
  return once();
}

async function stopAgent(
  agent: Agent,
  stop: Stop,
  session: Session,
): Promise<Ending> {
  const clean = await agent.stop(
    stop.graceMs,
    stop.cleanupDeadlineAtMs ?? now() + STOP_MS + CLEANUP_MARGIN_MS,
  );
  if (clean) return stop.ending;
  session.say(INCOMPLETE.reason);
  return { exit: EXIT.defect };
}

/** Waits for the agent to end, or ends it: on a cancel, when nobody listens any more, or at the deadline. */
export async function watch(
  agent: Agent,
  order: Order,
  session: Session,
): Promise<AgentEnd | Ending> {
  const { deadlineAtMs } = order.payload.execution;
  for (;;) {
    const left = deadlineAtMs - now();
    const seen = await within(
      left,
      Promise.race([agent.ended, session.inbox.arrived()]),
      "late",
    );
    if (typeof seen === "object")
      return seen.cleanupConfirmed === false ? INCOMPLETE : seen;
    if (seen === "late") {
      if (now() >= deadlineAtMs)
        return stopAgent(agent, { ending: LATE, graceMs: STOP_MS }, session);
      continue;
    }
    const stop = interruption(order, session);
    if (stop !== undefined) return stopAgent(agent, stop, session);
  }
}
