const REFUSALS = {
  "invalid-request": [400, "The request is invalid"],
  "digest-mismatch": [400, "The body does not match Content-Digest"],
  unauthorized: [401, "The caller is not authenticated"],
  "credential-revoked": [401, "The credential is no longer active"],
  "signature-expired": [401, "The signature timing window has passed"],
  "signature-invalid": [401, "The request signature is invalid"],
  "nonce-reused": [401, "The request nonce has already been used"],
  "outside-scope": [403, "The caller lacks access to this operation"],
  "credential-suspended": [403, "The credential is suspended"],
  "instance-mismatch": [403, "The request is for another Hub instance"],
  "csrf-failed": [403, "The browser origin or synchronizer token is invalid"],
  "not-found": [404, "The route is unavailable on this listener"],
  "method-not-allowed": [405, "The route does not accept this method"],
  "stale-recovery-epoch": [409, "The request recovery epoch is not current"],
  "incarnation-fenced": [409, "The caller incarnation is not active"],
  "payload-too-large": [413, "The request body exceeds the allowed size"],
  "version-incompatible": [
    426,
    "The request version or package is incompatible",
  ],
  "rate-limited": [429, "The caller exceeded its request quota"],
  "internal-defect": [500, "The Hub could not complete the request"],
  "hub-busy": [503, "The request lane is full"],
  "quarantine-active": [503, "The Hub is still in recovery quarantine"],
  "recovery-paused": [503, "The Hub cannot verify its recovery state"],
  "deadline-passed": [504, "The request deadline has passed"],
} as const;

export type RefusalCode = keyof typeof REFUSALS;

export class RequestRefusal extends Error {
  override name = "RequestRefusal";
  readonly code: RefusalCode;
  readonly status: number;
  readonly retryMs: number | undefined;

  constructor(code: RefusalCode, retryMs?: number) {
    const [status, reason] = REFUSALS[code];
    super(reason);
    this.code = code;
    this.status = status;
    this.retryMs = retryMs;
  }
}
