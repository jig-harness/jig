// Scope: what the earlier local dispatcher line recorded on a pull request, in
// the hidden markers of its comments: whether one of its drivers may still push
// and whether it took the follow-up. The Hub reads it before it takes the pull
// request over and before each offer, and the host right before it writes.
// Anybody may write such a comment. A forged one makes the Hub wait, and never
// makes it act, so its author is not asked for.

/** What the comments say. All of it is absent when the line left nothing. */
export interface EarlierLine {
  /** Until when a driver of it counts as alive, on its own clock. */
  readonly drivenUntilMs?: number;
  /** A record of a drive cannot be read, so nobody knows whether one runs. */
  readonly unreadable?: true;
  /** It claimed the follow-up of the merge, however that ended. */
  readonly followedUp?: true;
}

const LEDGER = "drive-pr-ledger";
const CLAIM = "drive-pr-takeover-claim";
const FOLLOWUP = "<!-- jig-dispatch-followup -->";

/** A driver that says how often it renews its record is gone after this many
 * missed renewals. One that does not say keeps the long window. */
const MISSED_BEATS = 3;
const BEAT_SECONDS = 180;
const LONG_MS = 240 * 60_000;

function windowMs(beatSeconds: unknown): number {
  return typeof beatSeconds === "number" &&
    Number.isSafeInteger(beatSeconds) &&
    beatSeconds > 0
    ? Math.min(
        Math.max(beatSeconds, BEAT_SECONDS) * MISSED_BEATS * 1000,
        LONG_MS,
      )
    : LONG_MS;
}

type Json = Readonly<Record<string, unknown>>;
const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};

/** The record in the comment's data block, or undefined for a damaged one. */
function record(body: string, name: string): Json | undefined {
  const opens = `<!-- ${name}-data`;
  const start = body.indexOf(opens);
  const end = body.indexOf("-->", start);
  if (start === -1 || end === -1) return undefined;
  try {
    return object(JSON.parse(body.slice(start + opens.length, end)));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** When a driver that was last heard of then counts as gone. */
function endOf(heardAt: unknown, beatSeconds: unknown): number | undefined {
  try {
    const at = Temporal.Instant.from(String(heardAt)).epochMilliseconds;
    return at + windowMs(beatSeconds);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** Until when the driver of one record may push: 0 for one that stopped, and
 * undefined when the record does not say. */
function driven(body: string): number | undefined {
  if (body.startsWith(`<!-- ${CLAIM} -->`)) {
    const claim = record(body, CLAIM);
    return claim && endOf(claim.at, claim.beatSeconds);
  }
  const { state, heartbeat, beatSeconds } = object(
    record(body, LEDGER)?.driver,
  );
  if (state === "stopped") return 0;
  return state === "running" ? endOf(heartbeat, beatSeconds) : undefined;
}

const isDrive = (body: string) =>
  body.startsWith(`<!-- ${LEDGER} -->`) || body.startsWith(`<!-- ${CLAIM} -->`);

/** Read every comment of a pull request. Only one that opens with a marker is a
 * record. A quotation further down is none. */
export function earlierLineOf(comments: readonly string[]): EarlierLine {
  const bodies = comments.map((body) => body.replaceAll("\r", "").trimStart());
  const drives = bodies.filter(isDrive).map(driven);
  const until = Math.max(0, ...drives.map((end) => end ?? 0));
  return {
    ...(until > 0 ? { drivenUntilMs: until } : {}),
    ...(drives.includes(undefined) ? { unreadable: true } : {}),
    ...(bodies.some((body) => body.startsWith(FOLLOWUP))
      ? { followedUp: true }
      : {}),
  };
}

/** Whether a driver of the earlier line may still push at this time. */
export const isDriven = (
  { drivenUntilMs = 0, unreadable }: EarlierLine,
  nowMs: number,
): boolean => unreadable === true || drivenUntilMs > nowMs;
