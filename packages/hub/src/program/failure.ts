import type { Failure, HubStartupFailureCode } from "../server.ts";
import { ForeignInstance } from "../storage/connection.ts";

type Code =
  | HubStartupFailureCode
  | "unprovisioned-database"
  | "storage-unavailable"
  | "foreign-database"
  | "relay-incompatible"
  | "recovery-unavailable"
  | "hub-unreachable"
  | "insecure-secret-file";

// Keep the original error for diagnosis. Only closed codes and the server's
// fixed bind description may cross the command boundary.
export class Refusal extends Error {
  readonly code: Code;
  constructor(code: Code, cause?: unknown, detail?: string) {
    super(detail ? `${code}: ${detail}` : code, { cause });
    this.code = code;
  }
  static listener(failure: Failure<HubStartupFailureCode>) {
    // bind() constructs this reason solely from a HubListener. Never
    // print a driver's cause or the reason of a different failure.
    return new Refusal(
      failure.code,
      failure,
      failure.code === "listener-bind-failed" ? failure.reason : undefined,
    );
  }
}

export function checked<T>(code: Code, action: () => T): T {
  try {
    return action();
  } catch (cause) {
    if (cause instanceof Refusal) throw cause;
    throw new Refusal(
      cause instanceof ForeignInstance ? "foreign-database" : code,
      cause,
    );
  }
}

// A failing disposer wraps the primary exception in a SuppressedError.
export function primary(error: unknown): unknown {
  while (error instanceof SuppressedError) error = error.suppressed;
  return error;
}

export function diagnostic(error: unknown) {
  const failure = primary(error);
  return failure instanceof Refusal ? failure.message : "internal-defect";
}
