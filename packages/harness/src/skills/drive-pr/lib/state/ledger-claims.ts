/**
 * The append-only takeover claim: its comment, how it is read, and which
 * claims on a pull request are in force. A claim of the shared forge-claims
 * module (`shared/records/forge-claims.ts`), which decides it by that
 * module's one rule; `ledger.ts` reads the claims beside the ledger, and
 * `../driver/ledger.ts` arbitrates a drive by them.
 */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../../plugin/shared/outcome.ts";
import { markerText } from "../../../../../../../plugin/shared/records/envelope.ts";
import {
  arbitrate,
  type Claim,
  type ClaimKind,
  type ClaimRecord,
  type ClaimRule,
  claimBody,
  readClaim,
} from "../../../../shared/records/forge-claims.ts";
import {
  TAKEOVER_GENERATION_SHAPE,
  TAKEOVER_LEGACY_SHAPE,
  TAKEOVER_PAYLOAD_SHAPE,
} from "../../../../../../../plugin/shared/records/forge-claim-shapes.ts";
import {
  localWriter,
  type Writer,
} from "../../../../../../../plugin/shared/records/writer.ts";
import { matches } from "../../../../../../../plugin/shared/shapes.ts";
import { beatWindowMs } from "../ledger-window.ts";

export const CLAIM_MARKER = "<!-- drive-pr-takeover-claim -->";
const CLAIM_DATA = "drive-pr-takeover-claim-data";

export interface TakeoverClaim {
  actor: string;
  clone: string;
  /** The ledger generation the claimant read before claiming. */
  generation: number;
  at: string;
  /** How often the claiming driver will renew its ledger's heartbeat; absent on a claim of a release that keeps no beat. */
  beatSeconds?: number;
}

export interface ClaimComment {
  id: number;
  /** When the forge created the comment, as an ISO 8601 time; governs lapse over author-controlled `claim.at`. */
  createdAt?: string;
  claim: TakeoverClaim;
}

/** The takeover claim's key: the ledger generation its claimant read. */
export function takeoverKey(generation: number): string {
  return `takeover:${generation}`;
}

export const CLAIM_TEXT =
  "**Drive claim** · `drive-pr-takeover-claim` · a driver in another clone claims the drive of this pull request: a takeover from a driver whose ledger heartbeat is older than the lease window or whose run the claiming host shows ended, or a start where no driver of that clone held it. Of the claims on one ledger generation the earliest wins; a driver that finds a newer claim than its own stops at its next check, at most one ledger beat later.";

/**
 * Why a takeover claim's record is not one, or `null` when it is: its payload
 * fits `TAKEOVER_PAYLOAD_SHAPE`, and its key is its generation's.
 */
function takeoverFault(r: ClaimRecord): string | null {
  if (!matches(TAKEOVER_PAYLOAD_SHAPE, r.payload))
    return "it names no actor and clone";
  return matches(TAKEOVER_GENERATION_SHAPE, r.generation) &&
    r.key === takeoverKey(r.generation)
    ? null
    : `its key ${r.key} is not its generation's`;
}

/** A claim written before claims carried the envelope: its data block holds the claim alone. */
function legacyClaim(body: string): Outcome<ClaimRecord, "unreadable"> | null {
  const raw = markerText(body, CLAIM_DATA);
  if (!raw.ok) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw.value);
  } catch {
    return failed("unreadable", "a takeover claim's data is not JSON");
  }
  if (!matches(TAKEOVER_LEGACY_SHAPE, v)) return null;
  return ok({
    key: takeoverKey(v.generation),
    generation: v.generation,
    at: v.at,
    payload: { actor: v.actor, clone: v.clone },
    legacy: true,
  });
}

/**
 * The takeover claim as a kind of forge claim: the earliest trusted claim on
 * a ledger generation wins, and one made more than its lapse window after a
 * winner whose owner never wrote the ledger replaces it (`claimRule`).
 */
export const TAKEOVER_CLAIM: ClaimKind = {
  name: "drive-takeover-claim",
  opens: CLAIM_MARKER,
  data: `<!-- ${CLAIM_DATA}`,
  shape: takeoverFault,
  legacy: legacyClaim,
};

/**
 * The rule the takeover claims are decided by: a claim whose owner never wrote
 * the ledger lapses after the lease window of the beat it declares, or the
 * long window where it declares none (`../ledger-window.ts`).
 */
export function claimRule(): ClaimRule {
  return { lapseMs: (winner) => beatWindowMs(winner.payload?.beatSeconds) };
}

function claimPayload(claim: TakeoverClaim): Record<string, unknown> {
  return {
    actor: claim.actor,
    clone: claim.clone,
    ...(claim.beatSeconds === undefined
      ? {}
      : { beatSeconds: claim.beatSeconds }),
  };
}

/** The append-only takeover claim's comment body. `writer` is the envelope's. */
export function renderClaim(
  claim: TakeoverClaim,
  writer: Writer = localWriter("forge"),
): string {
  return `${claimBody(TAKEOVER_CLAIM, {
    key: takeoverKey(claim.generation),
    generation: claim.generation,
    writer,
    at: claim.at,
    payload: claimPayload(claim),
    text: `\n${CLAIM_TEXT}`,
  })}\n`;
}

/** The takeover claim a read claim record is. */
function takeoverOf(r: ClaimRecord): TakeoverClaim {
  return {
    actor: String(r.payload.actor),
    clone: String(r.payload.clone),
    generation: r.generation ?? 0,
    at: r.at,
    ...(typeof r.payload.beatSeconds === "number"
      ? { beatSeconds: r.payload.beatSeconds }
      : {}),
  };
}

/** A trusted takeover claim the forge-claims module read, as the ledger carries it. */
export function claimComment(c: Claim): ClaimComment {
  return { id: c.id, createdAt: c.createdAt, claim: takeoverOf(c) };
}

export function parseClaim(body: string): TakeoverClaim | null {
  const read = readClaim(TAKEOVER_CLAIM, body);
  return read?.ok === true ? takeoverOf(read.value) : null;
}

/**
 * The claims in force, by the forge-claims rule: of the claims on one ledger
 * generation, the earliest (lowest id) wins and every later one has stood
 * down, so it counts for nothing. A winner whose owner never wrote the ledger
 * past that generation is abandoned (its seeding failed, or it died before
 * its first write): a claim on the same generation posted more than its
 * lapse window after it (`claimRule`) wins in its place, so an abandoned
 * claim never holds the drive for good.
 */
export function effectiveClaims(
  claims: readonly ClaimComment[],
): ClaimComment[] {
  const weighed = claims.map((c) => ({
    id: c.id,
    key: takeoverKey(c.claim.generation),
    generation: c.claim.generation,
    createdAt: c.createdAt ?? "",
    payload: claimPayload(c.claim),
    comment: c,
  }));
  return arbitrate(weighed, claimRule()).map((c) => c.comment);
}

/**
 * The claim that ends this driver's drive: one in force, from another
 * clone, newer than `floor` (this driver's own claim, or the newest claim
 * in force when it started); or, when this driver took the drive by its own
 * claim (`own`), a rival's earlier claim on the same generation, which won
 * even if the read after posting did not show it yet. `own` is counted
 * whether or not the listing shows it, so a rival it beat never reads as in
 * force.
 */
export function newerClaim(
  claims: readonly ClaimComment[],
  floor: number,
  ownClone: string,
  own: ClaimComment | null = null,
): ClaimComment | null {
  const all =
    own === null || claims.some((c) => c.id === own.id)
      ? claims
      : [...claims, own];
  const inForce = effectiveClaims(all);
  const beaten = inForce.find(
    (c) =>
      own !== null &&
      c.claim.generation === own.claim.generation &&
      c.id !== own.id &&
      c.claim.clone !== ownClone,
  );
  return (
    beaten ??
    inForce.find((c) => c.id > floor && c.claim.clone !== ownClone) ??
    null
  );
}

/** The highest id among the claims in force, `0` for none. */
export function claimFloor(claims: readonly ClaimComment[]): number {
  return effectiveClaims(claims).reduce((max, c) => Math.max(max, c.id), 0);
}
