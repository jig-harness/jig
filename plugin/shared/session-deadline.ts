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
 * the same from one launch to the next.
 */
import { currentMs, isoFromMs } from "./time.ts";

/** Words for a count of a unit: `1 hour`, `3 hours`. */
function counted(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** `seconds` in words, in whole hours, minutes and seconds: `3 hours`, `1 hour 30 minutes`, `45 seconds`. */
function durationWords(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const parts = [
    hours > 0 ? counted(hours, "hour") : null,
    minutes > 0 ? counted(minutes, "minute") : null,
    secs > 0 || whole === 0 ? counted(secs, "second") : null,
  ].filter((part) => part !== null);
  return parts.join(" ");
}

/**
 * The prompt line for a session that starts now under a deadline of
 * `deadlineSec` seconds; `null` for a session with no deadline (`0`, or no
 * positive whole value), which carries no line.
 */
export function deadlineLine(
  deadlineSec: number | null | undefined,
  nowMs: number = currentMs(),
): string | null {
  if (typeof deadlineSec !== "number" || !Number.isFinite(deadlineSec))
    return null;
  const seconds = Math.ceil(deadlineSec);
  if (seconds <= 0) return null;
  const end = isoFromMs(nowMs + seconds * 1000);
  const words = durationWords(seconds);
  const exact = seconds < 60 ? "" : ` (${seconds} seconds)`;
  return `This session runs under a deadline of ${words}${exact}, until ${end} (UTC), after which it is stopped. The deadline is a backstop against a stuck session, not a budget to pace the work against: work as the task needs, and plan long steps (a full validation, a push) so they finish before it.`;
}
