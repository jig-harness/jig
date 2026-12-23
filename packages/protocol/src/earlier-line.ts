// Scope: what the earlier local dispatcher line recorded on a pull request, in
// the hidden markers of its comments: whether one of its drivers may still push
// and whether it took the follow-up. The Hub reads it before it takes the pull
// request over and before each offer, and the host right before it writes.
// Anybody may write such a comment. A forged drive makes the Hub wait, and never
// makes it act, so its author is not asked for. A follow-up counts as made only
// by the word of somebody who can write to the repository.

/** What the comments say. All of it is absent when the line left nothing. */
export interface EarlierLine {
  /** Until when a driver of it counts as alive, on its own clock. */
  readonly drivenUntilMs?: number;
  /** A record of a drive cannot be read, so nobody knows whether one runs. */
  readonly unreadable?: true;
  /** It claimed the follow-up of the merge, however that ended. */
  readonly followedUp?: true;
  /** Only somebody else says so. A person has to look. */
  readonly followupUnproven?: true;
}

export interface EarlierComment {
  readonly body: string;
  /** When the forge created the comment, as an ISO 8601 time; a claim's drive counts from this, never from its body's `at`. */
  readonly createdAt: string;
  /** Its author can write to the repository, or is an app that it installed. */
  readonly vouched: boolean;
}

const WRITERS: readonly unknown[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/** What GitHub says of the author of a comment, by either of its APIs. */
export const isVouched = (association: unknown, kind: unknown): boolean =>
  WRITERS.includes(association) || kind === "Bot";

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
 * undefined when the record does not say. A claim counts from the forge's
 * creation time; its body's `at` is author-controlled and cannot extend a
 * claim past the time the forge saw. */
function driven(body: string, createdAt: string): number | undefined {
  if (body.startsWith(`<!-- ${CLAIM} -->`)) {
    const claim = record(body, CLAIM);
    return claim && endOf(createdAt, claim.beatSeconds);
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
export function earlierLineOf(
  comments: readonly EarlierComment[],
): EarlierLine {
  const records = comments.map(({ body, createdAt, vouched }) => ({
    body: body.replaceAll("\r", "").trimStart(),
    createdAt,
    vouched,
  }));
  const drives = records
    .filter(({ body }) => isDrive(body))
    .map(({ body, createdAt }) => driven(body, createdAt));
  const followups = records.filter(({ body }) => body.startsWith(FOLLOWUP));
  const until = Math.max(0, ...drives.map((end) => end ?? 0));
  return {
    ...(until > 0 ? { drivenUntilMs: until } : {}),
    ...(drives.includes(undefined) ? { unreadable: true } : {}),
    ...(followups.some(({ vouched }) => vouched)
      ? { followedUp: true }
      : followups.length
        ? { followupUnproven: true }
        : {}),
  };
}

/** Whether a driver of the earlier line may still push at this time. */
export const isDriven = (
  { drivenUntilMs = 0, unreadable }: EarlierLine,
  nowMs: number,
): boolean => unreadable === true || drivenUntilMs > nowMs;
