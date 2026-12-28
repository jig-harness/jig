/**
 * The line a headless session's prompt carries about the deadline its
 * wrapper or driver enforces: the deadline as a duration from the session's
 * start, a command that prints the seconds left at any later point, and that
 * it is a backstop against a stuck session, not a budget to pace the work
 * against. The line names no clock time: a runtime may tell the session the
 * host's local date and time zone, and a session that compares an end time
 * with those misjudges what is left. The end instant is only an argument of
 * the command, in epoch milliseconds, which no time zone changes.
 *
 * A session that knows its limit can plan around it
 * (not start a validation it cannot finish, push before it runs out), and
 * saying it is a backstop keeps the session from working to it as a pace.
 *
 * Every launch site states the value it actually enforces for that launch,
 * resolved from configuration and, for a drive's passes, after the
 * wall-clock cap's cut. The line goes after the skill invocation in the
 * session's first user message, so the cached system and tool prefix stays
 * the same from one launch to the next.
 */
import { currentMs } from "../../../../plugin/shared/time.ts";

/** Words for a count of a unit: `1 hour`, `3 hours`. */
function counted(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** `whole` positive seconds in words, the exact count beside them from a minute on: `45 seconds`, `1 hour 30 minutes (5400 seconds)`. */
export function durationWords(whole: number): string {
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const parts = [
    hours > 0 ? counted(hours, "hour") : null,
    minutes > 0 ? counted(minutes, "minute") : null,
    secs > 0 ? counted(secs, "second") : null,
  ].filter((part) => part !== null);
  const exact = whole < 60 ? "" : ` (${whole} seconds)`;
  return `${parts.join(" ")}${exact}`;
}

/**
 * The prompt line for a session that starts now under a deadline of
 * `deadlineSec` seconds; `null` for a session with
 * no deadline (`0`, or no positive whole value), which carries no line.
 * `timeLeftCommand` starts the check the launch site gives its session: run
 * with the end instant in epoch milliseconds, it prints the seconds left.
 */
export function deadlineLine(
  deadlineSec: number | null | undefined,
  timeLeftCommand: string,
  nowMs: number = currentMs(),
): string | null {
  if (typeof deadlineSec !== "number" || !Number.isFinite(deadlineSec))
    return null;
  const seconds = Math.ceil(deadlineSec);
  if (seconds <= 0) return null;
  const check = `${timeLeftCommand} ${nowMs + seconds * 1000}`;
  return `This session runs under a deadline of ${durationWords(seconds)}, counted from its start, after which it is stopped. To read the time left at any later point, run \`${check}\`: it prints the seconds left, zero or less once the deadline has passed. Before you stop work or skip a step for lack of time, run it and go by its answer, not by a date or time you were given. The deadline is a backstop against a stuck session, not a budget to pace the work against: work as the task needs, and plan long steps (a full validation, a push) so they finish before it.`;
}
