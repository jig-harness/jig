// Scope: the closed reasons an enrollment command can end with.
export type EnrollmentFailureCode =
  | "invalid-arguments"
  | "already-enrolled"
  | "not-enrolled"
  | "leaving"
  | "hub-unreachable"
  | "unverified-reply"
  | "join-denied"
  | "join-expired"
  | "join-uncertain";

export class EnrollmentFailure extends Error {
  readonly code: string;
  constructor(code: EnrollmentFailureCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}

/** A refusal the hub signed, so it is the hub's own decision. */
export class HubRefusal extends Error {
  readonly code: string;
  readonly retryMs: number | undefined;
  constructor(code: string, reason: string, retryMs?: number) {
    super(reason);
    this.code = code;
    this.retryMs = retryMs;
  }
}
