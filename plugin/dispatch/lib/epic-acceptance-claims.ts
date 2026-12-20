/** The issue comment that reserves an acceptance launch and records its end. */
import { createHash } from "node:crypto";
import {
  encodeEpicAcceptClaim,
  type EpicAcceptClaimPayload,
} from "../../shared/epic-closure.ts";
import {
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../shared/outcome.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  acceptanceDecision,
  activeEpicClaim,
  readAcceptanceComments,
  sameEpicBinding,
  winningEpicClaims,
  type EpicAcceptClaim,
  type EpicAcceptanceBinding,
  type EpicAcceptanceComments,
} from "./epic-acceptance-decision.ts";
import type { ReadRecord } from "./launches.ts";
import {
  OWNER_WAIT,
  ownerEffectSignal,
  runOwnerEffect,
  type OwnerPermit,
} from "./owner-effects.ts";
import { endOfRecord } from "./shared-launch-ends.ts";
import { failureText } from "./text.ts";

export type EpicClaimTracker = Pick<
  Tracker,
  "viewer" | "issueComments" | "postComment" | "editComment"
>;

/** Time for the accepted launch to start and its bounded pass to be cleaned up. */
const LEASE_GRACE_MS = 120_000;

/** Use the dispatcher's stable host identity in the claim protocol's full digest form. */
export function epicClaimHost(host: string): string {
  return `sha256:${createHash("sha256").update(host).digest("hex")}`;
}

interface ClaimInput {
  key: string;
  binding: EpicAcceptanceBinding;
  requestUrl: string | null;
  host: string;
  launchId: string;
  passDeadlineSec: number;
  signal: AbortSignal;
  permit?: OwnerPermit | undefined;
}

type ClaimFailure = "held" | "unreadable";

export async function readEpicClaimHistory(
  tracker: Pick<Tracker, "issueComments">,
  key: string,
  host: string,
  signal: AbortSignal,
): Promise<Outcome<EpicAcceptanceComments, "unreadable">> {
  try {
    const { comments } = await tracker.issueComments(key, signal);
    return readAcceptanceComments(key, comments, { host });
  } catch (error) {
    return failed("unreadable", failureText(error), error);
  }
}

type ClaimEnd = { state: "ended" | "died"; at: string; stoodDown?: true };

/** The end of a claim that lost its window: it consumed no request and no retry. */
const stoodDownAt = (at: string): ClaimEnd => ({
  state: "died",
  at,
  stoodDown: true,
});

function claimText(
  header: Parameters<typeof encodeEpicAcceptClaim>[0],
  payload: EpicAcceptClaimPayload,
): string {
  const heading =
    payload.stoodDown === true
      ? "The epic acceptance launch stood down for an earlier claim."
      : payload.outcome === "ended"
        ? "The epic acceptance pass ended."
        : payload.outcome === "died"
          ? "The epic acceptance launch stopped without an exit."
          : "The dispatcher reserved an epic acceptance pass.";
  return `${heading}\n\n${encodeEpicAcceptClaim(header, payload)}`;
}

/** A write-verified claim is edited only by the host that owns it. */
export async function settleEpicAcceptanceClaim(
  tracker: Pick<Tracker, "editComment">,
  key: string,
  claim: EpicAcceptClaim,
  end: ClaimEnd,
  signal: AbortSignal,
  permit?: OwnerPermit,
): Promise<Outcome<void, ClaimFailure>> {
  if (claim.payload.outcome != null) return ok(undefined);
  const edit = tracker.editComment?.bind(tracker);
  if (edit === undefined)
    return failed(
      "unreadable",
      "the tracker cannot edit epic acceptance claims",
    );
  const { envelope } = claim;
  const text = claimText(
    { key, writer: envelope.writer, at: envelope.at },
    {
      ...claim.payload,
      outcome: end.state,
      endedAt: end.at,
      ...(end.stoodDown === true ? { stoodDown: true } : {}),
    },
  );
  try {
    const written = await runOwnerEffect(permit, "epic-accept", async () => {
      await edit(key, claim.comment.id, text, ownerEffectSignal(signal));
      return true;
    });
    return written === true ? ok(undefined) : failed("held", OWNER_WAIT);
  } catch (error) {
    return failed("unreadable", failureText(error), error);
  }
}

/** Post a reservation and read the complete order back before the caller can start its pass. */
export async function claimEpicAcceptance(
  tracker: EpicClaimTracker,
  input: ClaimInput,
): Promise<Outcome<EpicAcceptClaim, ClaimFailure>> {
  if (tracker.editComment === undefined)
    return failed(
      "unreadable",
      "the tracker cannot settle an epic acceptance claim",
    );
  const {
    key,
    binding,
    requestUrl,
    host,
    launchId,
    passDeadlineSec,
    signal,
    permit,
  } = input;
  const before = await readEpicClaimHistory(tracker, key, host, signal);
  if (!before.ok) return before;
  const decision = acceptanceDecision(before.value, binding, currentMs(), true);
  if (decision.kind !== "launch" || decision.requestUrl !== requestUrl)
    return failed(
      "held",
      "epic acceptance changed while the launch was prepared",
    );

  let at: string;
  let viewer: Awaited<ReturnType<Tracker["viewer"]>>;
  let payload: EpicAcceptClaimPayload;
  try {
    viewer = await tracker.viewer(signal);
    const now = currentMs();
    at = isoFromMs(now);
    payload = {
      ...binding,
      host,
      launchId,
      requestUrl,
      leaseExpiresAt: isoFromMs(now + passDeadlineSec * 1000 + LEASE_GRACE_MS),
    };
    const writer = { ...localWriter("tracker", viewer.name), host };
    const body = claimText({ key, writer, at }, payload);
    const written = await runOwnerEffect(permit, "epic-accept", async () => {
      await tracker.postComment(key, body, ownerEffectSignal(signal));
      return true;
    });
    if (written !== true) return failed("held", OWNER_WAIT);
  } catch (error) {
    return failed("unreadable", failureText(error), error);
  }

  const confirmed = await readEpicClaimHistory(tracker, key, host, signal);
  if (!confirmed.ok) return confirmed;
  const own = confirmed.value.claims.find(
    (claim) =>
      claim.payload.launchId === launchId &&
      claim.payload.host === host &&
      claim.envelope.at === at &&
      claim.payload.outcome == null &&
      claim.payload.leaseExpiresAt === payload.leaseExpiresAt &&
      (claim.payload.requestUrl ?? null) === requestUrl &&
      sameEpicBinding(claim.payload, binding) &&
      (claim.comment.author?.id === viewer.id || claim.comment.self === true),
  );
  if (own === undefined)
    return failed(
      "unreadable",
      "the launch's write-verified claim did not read back",
    );
  const winner = activeEpicClaim(
    confirmed.value.claims,
    binding.childWatermark,
    currentMs(),
  );
  if (winner?.comment.id === own.comment.id) return ok(own);
  const lost = !winningEpicClaims(confirmed.value.claims).some(
    (claim) => claim.comment.id === own.comment.id,
  );
  const stoodDown = await settleEpicAcceptanceClaim(
    tracker,
    key,
    own,
    lost
      ? stoodDownAt(isoFromMs(currentMs()))
      : { state: "died", at: isoFromMs(currentMs()) },
    signal,
    permit,
  );
  return stoodDown.ok
    ? failed(
        "held",
        lost
          ? "an earlier epic acceptance claim won"
          : "the epic acceptance claim's lease elapsed",
      )
    : stoodDown;
}

interface KnownClaims {
  key: string;
  host: string;
  claims: readonly EpicAcceptClaim[];
  records: readonly ReadRecord[];
  nowMs: number;
  signal: AbortSignal;
  permit?: OwnerPermit | undefined;
  alreadySettled?: ReadonlySet<string>;
}

/** The owner's next tick writes any end the wrapper left behind. */
export async function settleKnownEpicClaims(
  tracker: Pick<Tracker, "editComment">,
  input: KnownClaims,
): Promise<{
  records: string[];
  failures: Failure<ClaimFailure>[];
  written: boolean;
}> {
  const { claims, key, host, signal, permit } = input;
  const records = new Map(input.records.map((r) => [r.record.id, r]));
  const winners = new Set(
    winningEpicClaims(claims).map((claim) => claim.comment.id),
  );
  const settled: string[] = [];
  const failures: Failure<ClaimFailure>[] = [];
  let written = false;
  for (const claim of claims) {
    if (claim.payload.host !== host) continue;
    const id = claim.payload.launchId;
    if (input.alreadySettled?.has(id)) continue;
    if (claim.payload.outcome != null) {
      settled.push(id);
      continue;
    }
    const record = records.get(id);
    const end = endOfEpicRecord(record, isoFromMs(input.nowMs));
    if (end === null) continue;
    const marked = await settleEpicAcceptanceClaim(
      tracker,
      key,
      claim,
      winners.has(claim.comment.id) ? end : stoodDownAt(end.at),
      signal,
      permit,
    );
    if (marked.ok) {
      settled.push(id);
      written = true;
    } else
      failures.push({
        ...marked.failure,
        reason: `claim ${claim.comment.id} could not be settled (${marked.failure.reason})`,
      });
  }
  return { records: settled, failures, written };
}

/** A wrapper that refused before its stage, or a session that failed as it started, ran no acceptance pass. */
export function endOfEpicRecord(
  record: ReadRecord | undefined,
  now: string,
): ClaimEnd | null {
  if (record?.state.kind === "ended") {
    const { exit } = record.state;
    if (exit.beforeStage === true || exit.startup !== undefined)
      return { state: "died", at: exit.at };
  }
  return endOfRecord(record, now);
}

/** An ended record remains an obligation even if its epic has left the served queue. */
export async function settleEpicRecordClaim(
  tracker: Pick<EpicClaimTracker, "issueComments" | "editComment">,
  record: ReadRecord,
  host: string,
  signal: AbortSignal,
  permit?: OwnerPermit,
): Promise<Outcome<void, ClaimFailure>> {
  const { item, id, epicAccept } = record.record;
  const end = endOfEpicRecord(record, isoFromMs(currentMs()));
  if (end === null)
    return failed("held", "the launch's end could not be confirmed");
  if (item === null || epicAccept === undefined)
    return failed(
      "unreadable",
      "the launch record names no epic acceptance claim",
    );
  try {
    const { comments } = await tracker.issueComments(item, signal);
    const posted = comments.filter((c) => c.id === epicAccept.comment);
    // A deleted claim holds nothing, so there is no end to write.
    if (posted.length === 0) return ok(undefined);
    const read = readAcceptanceComments(item, posted, { host });
    const claim = read.ok
      ? read.value.claims.find(
          (c) => c.payload.host === host && c.payload.launchId === id,
        )
      : undefined;
    if (claim === undefined)
      // Past its lease a claim ends by itself, whether or not it still reads.
      return parseMs(epicAccept.leaseExpiresAt) <= currentMs()
        ? ok(undefined)
        : read.ok
          ? failed(
              "unreadable",
              "the launch's write-verified claim did not read back",
            )
          : read;
    return settleEpicAcceptanceClaim(tracker, item, claim, end, signal, permit);
  } catch (error) {
    return failed("unreadable", failureText(error), error);
  }
}

/** A delayed wrapper cannot run past the lease by starting late. */
export function epicLeaseSeconds(
  lease: string | undefined,
  nowMs: number,
): number {
  const expires = parseMs(lease ?? "");
  // Wrapper cleanup may take ten seconds after the pass deadline.
  return Number.isFinite(expires)
    ? Math.floor((expires - nowMs) / 1000) - 15
    : 0;
}
