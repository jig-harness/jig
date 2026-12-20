import type { Failure, HubStartupFailureCode } from "../server.ts";
import { ForeignInstance } from "../storage/connection.ts";

type Code =
  | HubStartupFailureCode
  | "unprovisioned-database"
  | "storage-unavailable"
  | "foreign-database"
  | "relay-incompatible"
  | "recovery-unavailable"
  | "restore-required"
  | "registry-unavailable"
  | "backup-exists"
  | "hub-unreachable"
  | "insecure-secret-file";

const restoreHint =
  "this database came from a backup or cannot be told from one. Stop the Hub, then run: main.js restore <configuration>";

const unsafeHint =
  "this database and the recovery log disagree, or the log is damaged. Stop the Hub, put a backup of this Hub at databasePath, then run: main.js restore <configuration>";

const registryHint =
  "the binding of a configured source could not be read from its registry, so nothing was restored and the Hub stays closed. The lines above name each source. Make its registry reachable, replace the token in registryTokenFile, or take the source out of the configuration. That token only has to read: a restore needs no registry-write credential. Then run again: main.js restore <configuration>";

// Keep the original error for diagnosis. Only closed codes and the server's
// fixed bind description may cross the command boundary.
export class Refusal extends Error {
  readonly code: Code;
  constructor(code: Code, cause?: unknown, detail?: string) {
    super(detail ? `${code}: ${detail}` : code, { cause });
    this.code = code;
  }
  static restore(cause?: unknown) {
    return new Refusal("restore-required", cause, restoreHint);
  }
  static unsafe(cause?: unknown) {
    return new Refusal("recovery-unsafe", cause, unsafeHint);
  }
  static registry() {
    return new Refusal("registry-unavailable", undefined, registryHint);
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
