import type { Failure } from "./outcome.ts";

const REFUSALS = {
  "invalid-request": [400, "The request is invalid"],
  "cursor-invalid": [400, "The page cursor does not match this request"],
  "invalid-cursor": [
    400,
    "The feed cursor is not one this Hub gave the caller",
  ],
  "digest-mismatch": [400, "The body does not match Content-Digest"],
  unauthorized: [401, "The caller is not authenticated"],
  "token-revoked": [401, "The viewer token has expired or been revoked"],
  "credential-revoked": [401, "The credential is no longer active"],
  "signature-expired": [401, "The signature timing window has passed"],
  "signature-invalid": [401, "The request signature is invalid"],
  "nonce-reused": [401, "The request nonce has already been used"],
  "effect-forbidden": [
    403,
    "The current evidence or device does not permit this",
  ],
  "outside-scope": [403, "The caller lacks access to this operation"],
  "owner-ineligible": [403, "The host is not eligible to hold an owner lease"],
  "grant-stale": [403, "The enabled grant changed before reply emission"],
  "grant-changed": [403, "The viewer grant changed during the request"],
  "credential-suspended": [403, "The credential is suspended"],
  "instance-mismatch": [403, "The request is for another Hub instance"],
  "csrf-failed": [403, "The browser origin or synchronizer token is invalid"],
  "not-found": [404, "The route is unavailable on this listener"],
  "method-not-allowed": [405, "The route does not accept this method"],
  "stale-recovery-epoch": [409, "The request recovery epoch is not current"],
  "stale-revision": [
    409,
    "The source revision conflicts with existing evidence",
  ],
  "scan-boundary-expired": [409, "The inventory scan boundary has expired"],
  "incarnation-fenced": [409, "The caller incarnation is not active"],
  "lease-lost": [409, "The caller does not hold this lease"],
  "lease-expired": [409, "The lease has lapsed"],
  "offer-expired": [409, "The offer has expired, was claimed or was withdrawn"],
  "budget-exhausted": [409, "The work has no remaining retry budget"],
  "work-stopped": [409, "The work is held or stopped"],
  "attempt-closed": [409, "The attempt is closed"],
  "exclusivity-held": [409, "Another attempt holds a target of this work"],
  "host-conflict": [
    409,
    "The host, its key or a source it reports is already enrolled. If the host is listed as revoked, an earlier approval for it may be unused: revoke it once more, then approve again",
  ],
  "key-reused": [409, "The idempotency key names a different request"],
  "already-consumed": [409, "The admission has been consumed"],
  "reconciliation-proof-invalid": [
    409,
    "The report does not prove the outcome of this effect",
  ],
  "payload-too-large": [413, "The request body exceeds the allowed size"],
  "version-incompatible": [
    426,
    "The request version or package is incompatible",
  ],
  "rate-limited": [429, "The caller exceeded its request quota"],
  "internal-defect": [500, "The Hub could not complete the request"],
  "hub-busy": [503, "The request lane is full"],
  "dependency-unavailable": [503, "A required host or source is unavailable"],
  "quarantine-active": [503, "The Hub is still in recovery quarantine"],
  "recovery-paused": [503, "The Hub cannot verify its recovery state"],
  "deadline-passed": [504, "The request deadline has passed"],
} as const;

export type RefusalCode = keyof typeof REFUSALS;

export const isRefusalCode = (code: string): code is RefusalCode =>
  Object.hasOwn(REFUSALS, code);

/** The step a webhook delivery failed at, for the operator's log and Health. */
export const WEBHOOK_CHECKS = [
  "http",
  "route",
  "size",
  "signature",
  "body",
  "shape",
  "scope",
  "busy",
  "deadline",
  "sender-left",
  "other",
] as const;
export type WebhookCheck = (typeof WEBHOOK_CHECKS)[number];

export interface RequestFailure extends Failure<RefusalCode> {
  readonly status: number;
  readonly retryMs?: number;
  /** The webhook check that refused it, when the refusing step knows it. */
  readonly check?: WebhookCheck;
}

export function requestFailure(
  code: RefusalCode,
  retryMs?: number,
  cause?: unknown,
): RequestFailure {
  const [status, reason] = REFUSALS[code];
  return {
    code,
    status,
    reason,
    ...(retryMs === undefined ? {} : { retryMs }),
    ...(cause === undefined ? {} : { cause }),
  };
}

/** Private request control flow converted to a failure value at dispatch. */
export class RequestRefusal extends Error {
  override name = "RequestRefusal";
  readonly failure: RequestFailure;

  constructor(
    code: RefusalCode,
    retryMs?: number,
    cause?: unknown,
    reason?: string,
    check?: WebhookCheck,
  ) {
    const failure = {
      ...requestFailure(code, retryMs, cause),
      ...(reason === undefined ? {} : { reason }),
      ...(check === undefined ? {} : { check }),
    };
    super(failure.reason, cause === undefined ? undefined : { cause });
    this.failure = failure;
  }
}

/** A webhook refusal that names the check it failed. */
export const failedCheck = (
  check: WebhookCheck,
  code: RefusalCode,
  retryMs?: number,
) => new RequestRefusal(code, retryMs, undefined, undefined, check);

/** The check a webhook refusal failed when its step did not name one. */
export function checkOf(failure: RequestFailure): WebhookCheck {
  if (failure.check) return failure.check;
  switch (failure.code) {
    case "unauthorized":
      return "signature";
    case "not-found":
    case "method-not-allowed":
      return "route";
    case "payload-too-large":
      return "size";
    case "deadline-passed":
      return "deadline";
    case "hub-busy":
    case "rate-limited":
    case "recovery-paused":
    case "quarantine-active":
    case "dependency-unavailable":
      return "busy";
    default:
      return "other";
  }
}
