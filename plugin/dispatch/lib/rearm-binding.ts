import {
  type ClaimKind,
  type ClaimTarget,
  type Deadline,
  type ListedClaim,
  listedFrom,
  publish,
} from "../../shared/records/forge-claims.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { parseMs } from "../../shared/time.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { Classified } from "./sources/ledgers.ts";
import type { Evidence } from "./types.ts";

export const REARM_REQUEST: ClaimKind = {
  name: "dispatch-rearm-request",
  opens: "<!-- jig-dispatch-rearm-request -->",
  data: "<!-- jig-dispatch-rearm-request-data",
};

export interface RearmStop {
  comment: number;
  generation: number;
}

/**
 * A running ledger a person's request may name, which this host cannot yet
 * show its driver gone: the request waits on it (`blocked`, why) rather than
 * expiring.
 */
export interface BlockedStop extends RearmStop {
  blocked: string;
}

/** The words a request waiting on a running ledger's driver carries. */
export function blockedRearmWhy(why: string): string {
  return `waiting: the drive is recorded running and this host could not show its driver gone (${why}); the request binds once it does`;
}

/** The label is the delivery signal. Publish its binding before adding or removing it. */
export async function writeRearmBinding(
  target: ClaimTarget,
  login: string | null,
  label: string,
  stop: RearmStop | null,
  options: {
    armHead?: string;
    requestId?: number;
    reason?: string;
    needsPerson?: true;
    failureStop?: RearmStop;
    deadline?: Deadline;
  } = {},
): Promise<Outcome<string | null, "refused">> {
  if (
    stop === null &&
    options.armHead === undefined &&
    options.requestId === undefined
  )
    return ok(null);
  const wrote = await publish(
    target,
    REARM_REQUEST,
    {
      key: "rearm",
      ...(stop === null ? {} : { generation: stop.generation }),
      writer: localWriter("forge", login),
      payload: {
        label,
        stopComment: stop?.comment ?? null,
        armHead: options.armHead,
        requestId: options.requestId,
        reason: options.reason,
        needsPerson: options.needsPerson,
        failureStop: options.failureStop?.comment,
        failureGeneration: options.failureStop?.generation,
      },
      text:
        options.armHead !== undefined
          ? `Requested another initial arm at head ${options.armHead}.`
          : stop === null
            ? (options.reason ?? "Withdrew the pending re-arm request.")
            : `Requested a re-arm of the drive stopped at ledger generation ${stop.generation}.`,
    },
    options.deadline,
  );
  return wrote.ok
    ? ok(wrote.value.url)
    : failed(
        "refused",
        `the rearm request record could not be written: ${wrote.failure.reason}`,
        wrote.failure.cause,
      );
}

/** These stops cannot be restarted through a person's pending re-arm request. */
export function rearmableStop(ledger: Ledger, staleConverged = false): boolean {
  const { state, exit, personStop } = ledger.driver;
  return (
    state === "stopped" &&
    personStop === undefined &&
    (exit !== DRIVE_EXIT.CONVERGED || staleConverged) &&
    exit !== DRIVE_EXIT.PR_NOT_OPEN &&
    exit !== DRIVE_EXIT.TAKEN_OVER &&
    exit !== DRIVE_EXIT.MAILBOX_STOPPED &&
    exit !== DRIVE_EXIT.MAILBOX_PAUSE_TIMEOUT
  );
}

type Payload = {
  reason?: unknown;
  needsPerson?: unknown;
  failureStop?: unknown;
  failureGeneration?: unknown;
};

/** A request a person withdrew, or that the drive itself ended with a failure to report. */
function cancelledEvidence(
  evidence: Evidence,
  payload: Payload,
  stop: RearmStop | null,
  sameStop: boolean,
): Evidence {
  const { reason, needsPerson, failureStop, failureGeneration } = payload;
  const atFailure =
    stop !== null &&
    stop.comment === failureStop &&
    stop.generation === failureGeneration;
  const report = (sameStop || atFailure) && needsPerson === true;
  return {
    ...evidence,
    rearmCancelled: true,
    ...(report && typeof reason === "string" ? { rearmFailure: reason } : {}),
    rearmExpired:
      typeof reason === "string"
        ? reason
        : "the person withdrew the rearm request",
  };
}

/** A request whose stop the drive has moved past. */
function movedEvidence(evidence: Evidence, stop: RearmStop | null): Evidence {
  return {
    ...evidence,
    rearmExpired:
      "the drive is no longer at the stop named by the rearm request",
    ...(stop !== null
      ? {
          rearmMoved: true,
          rearmMovedTo: stop.comment,
          rearmMovedGeneration: stop.generation,
        }
      : {}),
  };
}

function isBlocked(stop: RearmStop | BlockedStop | null): stop is BlockedStop {
  return stop !== null && "blocked" in stop;
}

/** A request this ledger does not bind: waiting on a running ledger it names, or expired. */
function unboundEvidence(
  evidence: Evidence,
  stop: RearmStop | BlockedStop | null,
  sameStop: boolean,
  armHead: unknown,
): Evidence {
  if (isBlocked(stop) && sameStop)
    return { ...evidence, rearmBlocked: stop.blocked };
  if (typeof armHead === "string")
    return {
      ...evidence,
      rearmExpired:
        "the pull request is no longer unarmed at the requested head",
    };
  return movedEvidence(evidence, isBlocked(stop) ? null : stop);
}

/** Read the newest trusted binding for the carried label from the tick's comment listing. */
export function rearmBinding(
  target: ClaimTarget,
  login: string | null,
  comments: readonly unknown[],
  label: string,
  stop: RearmStop | BlockedStop | null,
  unarmedHead?: string,
): Evidence {
  const records = rearmRecords(target, login, comments, label);
  const newest = latestRequest(records);
  const evidence = {
    rearmLabel: label,
    ...(newest === undefined ? {} : { rearmRequestId: newest.id }),
  };
  if (newest === undefined || !newest.record.ok)
    return {
      ...evidence,
      rearmExpired: "the rearm label has no readable request binding",
    };
  const { generation, payload, at } = newest.record.value;
  const cancelled = records.findLast(
    ({ id, record }) =>
      id > newest.id &&
      record.ok &&
      record.value.payload.stopComment === null &&
      record.value.payload.requestId === newest.id,
  );
  const sameStop =
    stop !== null &&
    payload.stopComment === stop.comment &&
    generation === stop.generation;
  if (cancelled?.record.ok)
    return cancelledEvidence(
      evidence,
      cancelled.record.value.payload,
      stop,
      sameStop,
    );
  const requestedAt = parseMs(newest.createdAt || at);
  const armHead = payload.armHead;
  const sameHead =
    typeof armHead === "string" && armHead !== "" && armHead === unarmedHead;
  if (!sameHead && (!sameStop || isBlocked(stop)))
    return unboundEvidence(evidence, stop, sameStop, armHead);
  if (!Number.isFinite(requestedAt))
    return { ...evidence, rearmExpired: "the rearm request time did not read" };
  return {
    ...evidence,
    rearm: true,
    ...(sameHead ? { rearmUnarmed: true } : {}),
    rearmRequestedAt: requestedAt,
    noCause: false,
    legacyNoCause: false,
  };
}

/** Find the request or cancellation a person would act on. */
export function latestRearmBinding(
  target: ClaimTarget,
  login: string | null,
  comments: readonly unknown[],
  label: string,
): ListedClaim | undefined {
  return latestRequest(rearmRecords(target, login, comments, label));
}

function rearmRecords(
  target: ClaimTarget,
  login: string | null,
  comments: readonly unknown[],
  label: string,
): ListedClaim[] {
  return listedFrom(REARM_REQUEST, comments, target, login).filter(
    ({ trusted, record }) =>
      trusted && (!record.ok || record.value.payload.label === label),
  );
}

function latestRequest(
  records: readonly ListedClaim[],
): ListedClaim | undefined {
  return records.findLast(
    ({ record }) =>
      !record.ok ||
      record.value.payload.stopComment !== null ||
      typeof record.value.payload.armHead === "string",
  );
}

/**
 * What the request changes about the stop, leaving unresolved parks on the
 * notification path. `shownGone` is whether this host shows a silent drive's
 * driver gone: one whose heartbeat alone says it died stays silent, since
 * only a takeover replaces it.
 */
export function classifyRearm(
  classified: Classified,
  request: Evidence,
  staleConverged = false,
  shownGone = true,
): Classified {
  if (classified.class === "unplaced") return classified;
  if (classified.class === "parked")
    return request.rearm === true
      ? {
          ...classified,
          why: `${classified.why}. The explicit re-arm request ${String(request.rearmRequestId ?? "unknown")} cannot proceed while a park still needs a current answer`,
        }
      : classified;
  if (typeof request.rearmFailure === "string")
    return { class: "needs-person", why: request.rearmFailure };
  if (request.rearm === true && staleConverged) return classified;
  if (request.rearm === true && classified.class === "silent" && !shownGone)
    return {
      ...classified,
      why: `${classified.why}, and a person's rearm request asks for its drive`,
    };
  if (request.rearm === true)
    return {
      class: "re-armable",
      why: "a person's rearm request asks to restart this stopped drive",
    };
  return classified;
}
