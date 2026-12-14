/**
 * What backs a claim a host replays on `hello`: the forge's own claim, as
 * the world view holds it
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * The world view keeps each comment on a pull request as a `comment:<id>`
 * fact with its author's association and its body. A drive's launch claim
 * and a merge's follow-up marker are such comments, their record in a
 * hidden data marker (`plugin/shared/records/launch-claims.ts`) carrying the
 * record envelope (`plugin/shared/records/envelope.ts`) and naming the
 * claiming host. That host is named by a digest of the dispatcher database's
 * instance id, the same instance id a host's `hello` presents as its
 * incarnation, so the hub matches a comment's host against the digest of
 * the replaying `hello`'s incarnation. The incarnation is not secret (the
 * source feed shows it), so `claims.ts` first ties it to the host: it must
 * not be one another enrolled host's reports were acknowledged under, and,
 * once the hub acknowledged any of this host's reports, must be one of
 * them. Where the hub acknowledged none, as after a new database or a
 * restored backup, it takes the first `hello`'s incarnation as the host's
 * own: that is the trust the replay rests on.
 *
 * This reader is the portable part of those records the replay needs: the
 * data marker, the kind, key and attempt, the pull request, the host, and
 * whether an end was written. A comment counts only from an author the
 * forge vouches for (owner, member or collaborator). A follow-up marker
 * reads as attempt 1, so a follow-up the hub granted again (attempt 2 or
 * later) is never backed. A pickup's tracker claim names no host the world
 * view can attribute, so nothing backs a pickup's replay.
 */
import { VOUCHED_ASSOCIATIONS } from "../../shared/author-association.ts";
import { attempt } from "../../shared/outcome.ts";
import { asObject } from "./host-wire.ts";
import { sha256 } from "./sha256.ts";

/** The launch claim's data marker and record kind. */
export const LAUNCH_DATA_MARKER = "jig-dispatch-launch-claim-data";
const LAUNCH_KIND = "dispatch-launch-claim";
/** The follow-up marker's data marker and record kind. */
export const FOLLOWUP_DATA_MARKER = "jig-dispatch-followup-data";
const FOLLOWUP_KIND = "dispatch-followup";

/** A forge claim a comment carries, as far as the replay reads it. */
export interface ForgeClaim {
  readonly stage: "drive" | "followup";
  readonly pr: number;
  readonly attempt: number;
  /** The claiming host as its claims name it. */
  readonly host: string;
  /** Whether its host wrote an end onto it (an exit, a death, a follow-up's answer). */
  readonly ended: boolean;
}

/** The host as a host's forge claims name it: `sha256:` and the first 16 hex digits of its incarnation's digest. */
export function claimHostOf(incarnation: string): string {
  return `sha256:${sha256(incarnation).slice(0, 16)}`;
}

/** The record inside the data marker `marker` in `body`, or null. */
function markerRecord(
  body: string,
  marker: string,
): Record<string, unknown> | null {
  const text = body.replaceAll("\r", "");
  const open = `<!-- ${marker}\n`;
  const start = text.indexOf(open);
  if (start === -1) return null;
  const close = text.indexOf("\n-->", start + open.length);
  if (close === -1) return null;
  const parsed = attempt("not-json", "the record is not JSON", (): unknown =>
    JSON.parse(text.slice(start + open.length, close)),
  );
  return parsed.ok ? asObject(parsed.value) : null;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const named = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** The forge claim a comment's body carries, or null where it carries none that reads. */
export function forgeClaimIn(body: string): ForgeClaim | null {
  const launch = markerRecord(body, LAUNCH_DATA_MARKER);
  if (
    launch !== null &&
    launch.kind === LAUNCH_KIND &&
    launch.key === "drive" &&
    count(launch.generation) &&
    count(launch.pr) &&
    named(launch.host)
  )
    return {
      stage: "drive",
      pr: launch.pr,
      attempt: launch.generation,
      host: launch.host,
      ended: launch.end !== undefined,
    };
  const followup = markerRecord(body, FOLLOWUP_DATA_MARKER);
  if (
    followup !== null &&
    followup.kind === FOLLOWUP_KIND &&
    followup.run === "tick" &&
    count(followup.pr) &&
    named(followup.host)
  )
    return {
      stage: "followup",
      pr: followup.pr,
      attempt: 1,
      host: followup.host,
      ended: followup.outcome !== undefined,
    };
  return null;
}

/** One `comment:<id>` fact's value, as the world view holds it. */
interface CommentValue {
  readonly association: string | null;
  readonly body: string;
}

function commentOf(value: unknown): CommentValue | null {
  const comment = asObject(value);
  if (comment === null || typeof comment.body !== "string") return null;
  return {
    association:
      typeof comment.association === "string" ? comment.association : null,
    body: comment.body,
  };
}

/**
 * Whether a vouched comment among `facts` (a pull request's facts in the
 * world view) carries the forge's claim on `stage` at `attempt` of `pr`,
 * naming `claimHost`, with no end written onto it.
 */
export function forgeBacks(
  facts: Readonly<Record<string, { readonly value: unknown }>>,
  wanted: {
    readonly stage: "drive" | "followup";
    readonly pr: number;
    readonly attempt: number;
    readonly claimHost: string;
  },
): boolean {
  for (const [name, fact] of Object.entries(facts)) {
    if (!name.startsWith("comment:")) continue;
    const comment = commentOf(fact.value);
    if (
      comment === null ||
      comment.association === null ||
      !VOUCHED_ASSOCIATIONS.has(comment.association)
    )
      continue;
    const claim = forgeClaimIn(comment.body);
    if (
      claim !== null &&
      claim.stage === wanted.stage &&
      claim.pr === wanted.pr &&
      claim.attempt === wanted.attempt &&
      claim.host === wanted.claimHost &&
      !claim.ended
    )
      return true;
  }
  return false;
}
