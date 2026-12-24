/**
 * The claim marker (`do_item.claim_marker`): a comment a claim posts on the
 * item before it writes the item's assignee or state, so another tool
 * reading the tracker can tell which session holds it, the dispatcher can
 * join the claim to its session, and two hosts claiming one item at once
 * agree on which of them holds it (`claim-token.ts`). It is a shared record
 * (`shared/records/envelope.ts`), written in the records codec's marker form
 * the dispatcher's launch claims use:
 *
 *   <!-- jig-claim -->
 *   <!-- jig-claim-data
 *   {"kind":"tracker-claim-marker","v":1,"key":"claim","writer":{…},"at":"…","attempt":"…","session":"…","branch":"…","claimant":"…"}
 *   -->
 *   Claimed by <claimant> · session <id> · branch <branch>
 *
 * The writer's host is a digest, as on every record the tracker keeps. A
 * claim a person started ahead of the item's open blockers
 * (`blocker-override.ts`) adds `override` to the payload: the reason, the
 * person, and each open blocker's key and state. It is a record for people:
 * the reader leaves it out of a marker's acceptance, so it never decides
 * which claim holds the item.
 *
 * Each attempt that posted a marker also records how it ended, in a comment
 * of its own, the record's outcome form, since a tracker comment is posted
 * and deleted but never edited here:
 *
 *   <!-- jig-claim-outcome
 *   {"kind":"tracker-claim-marker","v":1,"key":"claim","writer":{…},"at":"…","attempt":"…","outcome":"released"}
 *   -->
 *   Claim attempt <attempt> released
 *
 * The record names no reason: a refusal's reason can quote an assignee's name
 * or a tracker's error text, and an outcome comment stays on the item after
 * its marker is withdrawn. The reason goes to the claim's own result.
 *
 * `claimed` says the attempt holds the item and a worker runs on it;
 * `released` that it refused or stood down and holds nothing; `unresolved`
 * that it stood down after writing the item without the evidence to tell
 * whether another attempt holds it, so a person settles it.
 */
import { git } from "../../../../../plugin/shared/proc.ts";
import {
  decodeMarker,
  encodeMarker,
} from "../../../../../plugin/shared/records/envelope.ts";
import {
  PICKUP_HOLDER_SHAPE,
  type PickupHolder,
} from "../../../../../plugin/shared/records/pickup-holder-shape.ts";
import { localWriter } from "../../../../../plugin/shared/records/writer.ts";
import { type Infer, matches } from "../../../../../plugin/shared/shapes.ts";
import {
  CLAIM_MARKER_PAYLOAD_SHAPE,
  CLAIM_OVERRIDE_READ_SHAPE,
  type CLAIM_OVERRIDE_SHAPE,
  CLAIM_OUTCOME_PAYLOAD_SHAPE,
  type CLAIM_OUTCOMES,
} from "../../../../../plugin/shared/records/marker-shapes.ts";

const CLAIM_MARKER = "<!-- jig-claim -->";
const CLAIM_DATA = "jig-claim-data";
/** The marker's kind in the records registry. */
const CLAIM_MARKER_KIND = "tracker-claim-marker";
const CLAIM_MARKER_VERSION = 1;
/** What a claim marker claims: the item it is on. */
const CLAIM_MARKER_KEY = "claim";

export interface ClaimMarkerFacts<Override = MarkerOverride> {
  /**
   * The claim attempt the marker stands for, unique to it, so the claim
   * finds its own comment when it reads the item's markers back; absent on
   * a marker written before markers named their attempt.
   */
  attempt?: string;
  /** The pickup launch, the agent session id for an interactive claim, or `unknown`. */
  session: string;
  /** The branch checked out where the claim ran; `HEAD` when detached. */
  branch: string;
  /** Who the item is now assigned to. */
  claimant: string;
  holder?: PickupHolder;
  /** A claim started ahead of the item's open blockers on a person's decision. */
  override?: Override;
  at: string;
}

export type MarkerOverride = Infer<typeof CLAIM_OVERRIDE_SHAPE>;
type ReadMarkerOverride = Infer<typeof CLAIM_OVERRIDE_READ_SHAPE>;

const OUTCOME_DATA = "jig-claim-outcome";

export type ClaimOutcome = (typeof CLAIM_OUTCOMES)[number];

/** Whether a claim outcome ends the attempt so its marker holds nothing. */
export function isTerminalClaimOutcome(outcome: ClaimOutcome): boolean {
  return outcome === "released" || outcome === "unresolved";
}

export interface ClaimOutcomeFacts {
  /** The attempt the outcome is of, as its marker names it. */
  attempt: string;
  outcome: ClaimOutcome;
  at: string;
}

/** The branch checked out at `root`; `HEAD` when detached or unreadable. */
export async function claimBranch(root: string): Promise<string> {
  const head = await git(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], {
    stderr: "pipe",
    timeoutSec: 10,
  });
  const name = head.stdout.trim();
  return head.code === 0 && name !== "" ? name : "HEAD";
}

/** The comment a claim posts. */
export function claimMarkerBody(facts: ClaimMarkerFacts): string {
  const data = encodeMarker(
    CLAIM_DATA,
    {
      kind: CLAIM_MARKER_KIND,
      v: CLAIM_MARKER_VERSION,
      key: CLAIM_MARKER_KEY,
      writer: localWriter("tracker"),
      at: facts.at,
    },
    {
      ...(facts.attempt === undefined ? {} : { attempt: facts.attempt }),
      session: facts.session,
      branch: facts.branch,
      claimant: facts.claimant,
      ...(facts.holder === undefined ? {} : { holder: facts.holder }),
      ...(facts.override === undefined ? {} : { override: facts.override }),
    },
  );
  const line = `Claimed by ${facts.claimant} · session ${facts.session} · branch ${facts.branch}`;
  return `${CLAIM_MARKER}\n${data}\n${line}\n`;
}

/**
 * The facts a comment's claim marker states; `null` when the comment holds
 * none, or one that does not read. What it names is data: nothing reads a
 * field of it as an act.
 */
export function readClaimMarker(
  body: string,
  host?: string,
): ClaimMarkerFacts<ReadMarkerOverride> | null {
  if (!body.includes(`<!-- ${CLAIM_DATA}`)) return null;
  const read = decodeMarker(body, CLAIM_DATA, CLAIM_MARKER_KIND);
  if (
    !read.ok ||
    (host !== undefined && read.value.envelope.writer.host !== host)
  )
    return null;
  const { override, holder, ...held } = read.value.payload as Record<
    string,
    unknown
  >;
  if (!matches(CLAIM_MARKER_PAYLOAD_SHAPE, held)) return null;
  const { attempt, session, branch, claimant } = held;
  return {
    ...(typeof attempt === "string" ? { attempt } : {}),
    session,
    branch,
    claimant,
    ...(matches(PICKUP_HOLDER_SHAPE, holder) ? { holder } : {}),
    ...(matches(CLAIM_OVERRIDE_READ_SHAPE, override) ? { override } : {}),
    at: read.value.envelope.at,
  };
}

/** The comment an attempt posts to record how it ended. */
export function claimOutcomeBody(facts: ClaimOutcomeFacts): string {
  const data = encodeMarker(
    OUTCOME_DATA,
    {
      kind: CLAIM_MARKER_KIND,
      v: CLAIM_MARKER_VERSION,
      key: CLAIM_MARKER_KEY,
      writer: localWriter("tracker"),
      at: facts.at,
    },
    {
      attempt: facts.attempt,
      outcome: facts.outcome,
    },
  );
  const line = `Claim attempt ${facts.attempt} ${facts.outcome}`;
  return `${data}\n${line}\n`;
}

/** The outcome a comment records; `null` when it holds none, or one that does not read. */
export function readClaimOutcome(
  body: string,
  host?: string,
): ClaimOutcomeFacts | null {
  if (!body.includes(`<!-- ${OUTCOME_DATA}`)) return null;
  const read = decodeMarker(body, OUTCOME_DATA, CLAIM_MARKER_KIND);
  if (
    !read.ok ||
    (host !== undefined && read.value.envelope.writer.host !== host)
  )
    return null;
  if (!matches(CLAIM_OUTCOME_PAYLOAD_SHAPE, read.value.payload)) return null;
  const { attempt, outcome } = read.value.payload;
  return {
    attempt,
    outcome: outcome as ClaimOutcome,
    at: read.value.envelope.at,
  };
}
