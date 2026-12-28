// Scope: additive viewer read for one pull request's review rounds
// (`work.rounds`). Outside the frozen Hub 1.0 contract so older clients keep
// working and older Hubs answer 404 without breaking Work detail.
//
// Round boundary definition:
// A pull request's review history is partitioned into ordered rounds
// (`round = 1, 2, ...`), one per distinct `headSha` observed on trusted `forge`
// reads in chronological order. Consecutive observations of the same `headSha`
// belong to the same round; observing a different `headSha` ends the active
// round (`endedAtMs = nextRound.startedAtMs`) and starts the next round.
// The final round ends at `landed.occurredAtMs` once merged, else at `closedAtMs`
// (or the earliest trusted merged or closed observation time when absent), or
// stays open (`endedAtMs: null`) while active.
// At most `MAX_WORK_ROUNDS` (500) newest rounds are returned; `totalRounds` and
// `truncated` report when older rounds were omitted.
//
// Per-round measurement states:
// - `measured`: a known non-negative integer count (measured 0 included).
// - `absent`: no complete evidence was read for this round (a gap, never 0).
// - `withheld`: rests on work outside the viewer's current grant.
// - `withdrawn`: evidence for this round was purged/withdrawn at `atMs`.
//
// `newComments` counts the comments written on the round's commit that opened a
// review thread, and what their author added to one. A reply by anybody else is an answer, not a new
// comment. `openThreads` is what the last read inside the round showed. Both are
// `absent` for the active round while the newest read of the pull failed.
// A round that was only read once it was over has `readLater`: comments deleted
// before that read are missing. A Hub sends it to a client that asks with
// `ROUND_READS_HEADER: 1`, because older clients refuse a field they do not know.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const WORK_ROUNDS_PATH = "/feed/work/rounds";
export const MAX_WORK_ROUNDS = 500;
export const ROUND_READS_HEADER = "x-jig-round-reads";
export const OPEN_COMMENTS_HEADER = "x-jig-review-open-comments";

const id = text(IDENTIFIER_PATTERN);
const digest = text(DIGEST_PATTERN);
const sha40 = text(/^[0-9a-f]{40}$/);
const repoSlug = boundedString(3, 256);

const MEASURED_COUNT = closed({
  kind: literal("measured"),
  count: safeInt(0),
});

const ABSENT_COUNT = closed({
  kind: literal("absent"),
});

const WITHHELD_COUNT = closed({
  kind: literal("withheld"),
});

const WITHDRAWN_COUNT = closed({
  kind: literal("withdrawn"),
  atMs: safeInt(0),
});

function roundMeasuredCount(
  value: unknown,
  at: string,
):
  | { readonly ok: true; readonly value: RoundMeasuredCount }
  | { readonly ok: false; readonly at: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, at };
  switch ((value as { kind?: unknown }).kind) {
    case "measured":
      return MEASURED_COUNT(value, at);
    case "absent":
      return ABSENT_COUNT(value, at);
    case "withheld":
      return WITHHELD_COUNT(value, at);
    case "withdrawn":
      return WITHDRAWN_COUNT(value, at);
    default:
      return { ok: false, at };
  }
}

export type RoundMeasuredCount =
  | ReadShape<typeof MEASURED_COUNT>
  | ReadShape<typeof ABSENT_COUNT>
  | ReadShape<typeof WITHHELD_COUNT>
  | ReadShape<typeof WITHDRAWN_COUNT>;

const WORK_ROUND = closed(
  {
    round: safeInt(1),
    headSha: sha40,
    startedAtMs: safeInt(0),
    endedAtMs: nullable(safeInt(0)),
    newComments: roundMeasuredCount,
    openThreads: roundMeasuredCount,
    failures: roundMeasuredCount,
    conflicts: roundMeasuredCount,
  },
  { readLater: literal(true), openComments: roundMeasuredCount },
);
export type WorkRound = ReadShape<typeof WORK_ROUND>;

const WORK_ROUNDS_REQUEST = closed({
  kind: literal("work.rounds"),
  v: literal(1),
  id,
  payload: closed({
    workId: boundedString(1, 256),
  }),
});
export type WorkRoundsRequest = ReadShape<typeof WORK_ROUNDS_REQUEST>;

const WORK_ROUNDS_PAYLOAD = closed({
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: digest,
  serverTimeMs: safeInt(0),
  workId: boundedString(1, 256),
  prNumber: nullable(safeInt(1)),
  covers: listOf(repoSlug, 0, 500),
  totalRounds: safeInt(0),
  truncated: bool,
  /** Set when reads of earlier rounds are no longer kept: the counted rounds
   * begin here, so neither their number nor their numbering is the whole. */
  keptFromMs: nullable(safeInt(0)),
  rounds: listOf(WORK_ROUND, 0, MAX_WORK_ROUNDS),
});
export type WorkRoundsPayload = ReadShape<typeof WORK_ROUNDS_PAYLOAD>;

const WORK_ROUNDS_REPLY = closed({
  kind: literal("work.rounds"),
  v: literal(1),
  id,
  replyTo: id,
  payload: WORK_ROUNDS_PAYLOAD,
});
export type WorkRoundsReply = ReadShape<typeof WORK_ROUNDS_REPLY>;

const isWorkRoundsRequest = (value: unknown): value is WorkRoundsRequest =>
  WORK_ROUNDS_REQUEST(value, "work.rounds").ok;

const isWorkRoundsReply = (value: unknown): value is WorkRoundsReply =>
  WORK_ROUNDS_REPLY(value, "work.rounds").ok;

export const WORK_ROUNDS_ROUTE = {
  name: "work.rounds",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: WORK_ROUNDS_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["work.read"],
  request: { kind: "work.rounds", check: isWorkRoundsRequest },
  replies: [{ kind: "work.rounds", check: isWorkRoundsReply }],
  deliveries: [],
} satisfies RouteBinding;
