/**
 * The line a headless session's prompt carries about the deadline its
 * wrapper or driver enforces: the deadline as a duration and as an end time
 * in UTC, and that it is a backstop against a stuck session, not a budget to
 * pace the work against. A session that knows its limit can plan around it
 * (not start a validation it cannot finish, push before it runs out), and
 * saying it is a backstop keeps the session from working to it as a pace.
 *
 * Every launch site states the value it actually enforces for that launch,
 * resolved from configuration and, for a drive's passes, after the
 * wall-clock cap's cut. The line goes after the skill invocation in the
 * session's first user message, so the cached system and tool prefix stays
 * the same from one launch to the next. A `jig worker` brief states the
 * timeout its runner enforces the same way, after the brief's body
 * (`DeadlineSubject` words it for a worker), so the preamble and a brief
 * shared by several workers stay a common prefix.
 */
import { currentMs, isoFromMs } from "./time.ts";

/** Words for a count of a unit: `1 hour`, `3 hours`. */
function counted(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** `whole` positive seconds in words: `3 hours`, `1 hour 30 minutes`, `45 seconds`. */
function durationWords(whole: number): string {
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const parts = [
    hours > 0 ? counted(hours, "hour") : null,
    minutes > 0 ? counted(minutes, "minute") : null,
    secs > 0 ? counted(secs, "second") : null,
  ].filter((part) => part !== null);
  return parts.join(" ");
}

/** Words for a positive millisecond duration, retaining a fractional second. */
function durationWordsMs(milliseconds: number): string {
  const wholeSeconds = Math.floor(milliseconds / 1000);
  const remainderMs = milliseconds % 1000;
  if (remainderMs === 0) return durationWords(wholeSeconds);
  const seconds = wholeSeconds > 0 ? `${durationWords(wholeSeconds)} ` : "";
  return `${seconds}${remainderMs} millisecond${remainderMs === 1 ? "" : "s"}`;
}

/**
 * Who the line speaks to and what it advises: the noun for the thing that is
 * stopped (`session`, `worker`) and the clause after "not a budget to pace
 * the work against:" that says how to plan around the deadline.
 */
export interface DeadlineSubject {
  noun: string;
  advice: string;
}

/** A headless session's subject: the dispatcher's passes and a drive's. */
const SESSION_DEADLINE: DeadlineSubject = {
  noun: "session",
  advice:
    "work as the task needs, and plan long steps (a full validation, a push) so they finish before it",
};

/**
 * The prompt line for a session that starts now under a deadline of
 * `deadlineSec` seconds, worded for `subject`; `null` for a session with
 * no deadline (`0`, or no positive whole value), which carries no line.
 */
export function deadlineLine(
  deadlineSec: number | null | undefined,
  nowMs: number = currentMs(),
  subject: DeadlineSubject = SESSION_DEADLINE,
): string | null {
  if (typeof deadlineSec !== "number" || !Number.isFinite(deadlineSec))
    return null;
  const seconds = Math.ceil(deadlineSec);
  if (seconds <= 0) return null;
  const end = isoFromMs(nowMs + seconds * 1000);
  const words = durationWords(seconds);
  const exact = seconds < 60 ? "" : ` (${seconds} seconds)`;
  return `This ${subject.noun} runs under a deadline of ${words}${exact}, until ${end} (UTC), after which it is stopped. The deadline is a backstop against a stuck ${subject.noun}, not a budget to pace the work against: ${subject.advice}.`;
}

/**
 * Like `deadlineLine`, but for a timeout enforced in milliseconds. This keeps
 * the displayed end time aligned with sub-second process timers.
 */
export function deadlineLineMs(
  deadlineMs: number | null | undefined,
  nowMs: number = currentMs(),
  subject: DeadlineSubject = SESSION_DEADLINE,
): string | null {
  if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs))
    return null;
  if (deadlineMs <= 0) return null;
  if (deadlineMs % 1000 === 0)
    return deadlineLine(deadlineMs / 1000, nowMs, subject);
  const end = isoFromMs(nowMs + deadlineMs);
  const seconds = deadlineMs / 1000;
  return `This ${subject.noun} runs under a deadline of ${durationWordsMs(deadlineMs)} (${seconds} seconds), until ${end} (UTC), after which it is stopped. The deadline is a backstop against a stuck ${subject.noun}, not a budget to pace the work against: ${subject.advice}.`;
}
