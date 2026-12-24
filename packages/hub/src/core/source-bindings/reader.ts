// Scope: every call the core makes to the registry port goes through here:
// one deadline per read (5 s by default, `OP-ID-11`) and one total deadline
// per pass (15 s by default), checked before and after each call against the
// injected clock, one retry of a read the adapter calls transient, no retry of
// a write, a check of the shape of each answer, and a refusal for whatever
// fails.
import {
  type BranchProtection,
  type CallBounds,
  type GitRefStore,
  RegistryDeniedError,
  TransientRegistryError,
} from "./git-ref-store.ts";
import { authorityUnverified, messageOf, Refused } from "./refusals.ts";

/** One bounded pass over the registry: a verification, or the write that follows one. */
export interface Pass {
  store: GitRefStore;
  branch: string;
  nowMs: () => number;
  /** When the pass started: the time of its oldest evidence. */
  startedAtMs: number;
  deadlineMs: number;
  deadlineAtMs: number;
  readDeadlineMs: number;
  /** A stop: the pass reads nothing more once it is aborted. */
  signal?: AbortSignal;
}

export type Attempt<T> = { ok: true; value: T } | { ok: false; error: unknown };

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const isOid = (value: unknown): value is string =>
  typeof value === "string" && OID.test(value);
export const isOidOrNull = (value: unknown): value is string | null =>
  value === null || isOid(value);
export const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
export const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";
export const isPathList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((item) => typeof item === "string" && item.length > 0);
export const isProtection = (value: unknown): value is BranchProtection =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as BranchProtection).nonFastForwardBlocked === "boolean" &&
  typeof (value as BranchProtection).deletionBlocked === "boolean";
export const isCommit = (value: unknown): value is { parents: string[] } =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { parents?: unknown }).parents) &&
  (value as { parents: unknown[] }).parents.every(isOid);

export function startPass(
  store: GitRefStore,
  branch: string,
  nowMs: () => number,
  deadlineMs: number,
  readDeadlineMs = deadlineMs,
  signal?: AbortSignal,
): Pass {
  const startedAtMs = nowMs();
  const pass: Pass = {
    ...(signal === undefined ? {} : { signal }),
    store,
    branch,
    nowMs,
    startedAtMs,
    deadlineMs,
    deadlineAtMs: startedAtMs + deadlineMs,
    readDeadlineMs: Math.min(readDeadlineMs, deadlineMs),
  };
  return { ...pass, store: boundedStore(store, pass) };
}

/** The bounds one call gets: no more than the read's and the pass's remaining time, and the pass's stop. */
function boundsFor(pass: Pass, read: boolean): CallBounds {
  const remaining = Math.max(0, pass.deadlineAtMs - pass.nowMs());
  return {
    ...(pass.signal === undefined ? {} : { signal: pass.signal }),
    timeoutMs: read ? Math.min(pass.readDeadlineMs, remaining) : remaining,
  };
}

/** The port with every call bounded by what the pass has left. */
function boundedStore(store: GitRefStore, pass: Pass): GitRefStore {
  const readCheckpointParts = store.readCheckpointParts?.bind(store);
  const readSubjectFiles = store.readSubjectFiles?.bind(store);
  return {
    protection: (branch) => store.protection(branch, boundsFor(pass, true)),
    readRef: (branch) => store.readRef(branch, boundsFor(pass, true)),
    readCommit: (oid) => store.readCommit(oid, boundsFor(pass, true)),
    readFile: (oid, path) => store.readFile(oid, path, boundsFor(pass, true)),
    ...(readCheckpointParts === undefined
      ? {}
      : {
          readCheckpointParts: (oid, paths) =>
            readCheckpointParts(oid, paths, boundsFor(pass, true)),
        }),
    ...(readSubjectFiles === undefined
      ? {}
      : {
          readSubjectFiles: (oid, paths) =>
            readSubjectFiles(oid, paths, boundsFor(pass, true)),
        }),
    listFiles: (oid) => store.listFiles(oid, boundsFor(pass, true)),
    isAncestor: (ancestor, descendant) =>
      store.isAncestor(ancestor, descendant, boundsFor(pass, true)),
    repositoryTransferred: (subject) =>
      store.repositoryTransferred(subject, boundsFor(pass, true)),
    writeCommit: (input) => store.writeCommit(input, boundsFor(pass, false)),
    updateRef: (branch, next, expected) =>
      store.updateRef(branch, next, expected, boundsFor(pass, false)),
  };
}

export function checkStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw new Refused(
      authorityUnverified("stopped: the verification was stopped"),
    );
}

function checkDeadline(pass: Pass): void {
  checkStopped(pass.signal);
  if (pass.nowMs() > pass.deadlineAtMs)
    throw new Refused(
      authorityUnverified(
        `deadline-passed: the registry did not answer within the ${pass.deadlineMs} ms deadline`,
      ),
    );
}

function checkReadDeadline(pass: Pass, startedAtMs: number): void {
  if (pass.nowMs() - startedAtMs > pass.readDeadlineMs)
    throw new Refused(
      authorityUnverified(
        `deadline-passed: the registry read did not answer within the ${pass.readDeadlineMs} ms deadline`,
      ),
    );
}

async function attempt<T>(
  call: () => Promise<T>,
  signal?: AbortSignal,
  read = true,
): Promise<Attempt<T>> {
  try {
    if (signal === undefined) return { ok: true, value: await call() };
    // A stop ends the wait even for a call that never settles. The call comes
    // first, so one that throws at once leaves no stop promise behind.
    const called = call();
    const stopped = Promise.withResolvers<never>();
    const onAbort = () => stopped.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      return { ok: true, value: await Promise.race([called, stopped.promise]) };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    if (read) checkStopped(signal);
    return { ok: false, error };
  }
}

/** The refusal a failed call earns: a denial, an outage, or `unreadable` for anything else. */
function failure(error: unknown, what: string, unreadable: string): Refused {
  const detail = `${what} (${messageOf(error)})`;
  if (error instanceof RegistryDeniedError)
    return new Refused(authorityUnverified(`registry-denied: ${detail}`), {
      cause: error,
    });
  if (error instanceof TransientRegistryError)
    return new Refused(authorityUnverified(`registry-unavailable: ${detail}`), {
      cause: error,
    });
  return new Refused(authorityUnverified(`${unreadable}: ${detail}`), {
    cause: error,
  });
}

/**
 * A read within the per-read and pass deadlines, retried once on a transient
 * failure, whose answer must pass `valid`. `unreadable` is the reason class
 * for any other failure.
 */
export async function read<T>(
  pass: Pass,
  what: string,
  call: () => Promise<T>,
  valid: (value: unknown) => value is T,
  unreadable = "registry-unreadable",
): Promise<T> {
  checkDeadline(pass);
  let startedAtMs = pass.nowMs();
  let result = await attempt(call, pass.signal);
  if (!result.ok && result.error instanceof TransientRegistryError) {
    checkReadDeadline(pass, startedAtMs);
    checkDeadline(pass);
    startedAtMs = pass.nowMs();
    result = await attempt(call, pass.signal);
  }
  if (!result.ok) {
    if (!(result.error instanceof RegistryDeniedError)) {
      checkReadDeadline(pass, startedAtMs);
      checkDeadline(pass);
    }
    throw failure(result.error, what, unreadable);
  }
  checkReadDeadline(pass, startedAtMs);
  checkDeadline(pass);
  if (!valid(result.value))
    throw new Refused(
      authorityUnverified(`${unreadable}: ${what} gave a malformed answer`),
    );
  return result.value;
}

/** A write within the pass's deadline, never retried: the caller settles a failure by reading back. */
export async function write<T>(
  pass: Pass,
  call: () => Promise<T>,
): Promise<Attempt<T>> {
  checkDeadline(pass);
  return attempt(call, pass.signal, false);
}
