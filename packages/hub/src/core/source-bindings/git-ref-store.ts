// Scope: the port the source-binding core reads and writes the registry
// through: a protected Git repository whose branch is append-only and whose
// ref update is a compare-and-swap. An adapter implements it over a forge or
// a local repository; any method may throw, and the core turns every failure
// into a refusal.

import type { RepositorySubject } from "./subjects.ts";

/** Branch protection as the forge reports it: append-only needs both. */
export interface BranchProtection {
  nonFastForwardBlocked: boolean;
  deletionBlocked: boolean;
}

/**
 * Bounds one call into the registry: a stop signal the adapter watches, and
 * how many milliseconds the call may still take. Adapters cap their own
 * default and stop the work in flight (a request, a child process) when
 * either ends it.
 */
export interface CallBounds {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CommitInput {
  parent: string | null;
  /** Files replaced or added in the parent's tree. */
  files: Record<string, string>;
  message: string;
  timeMs: number;
}

export interface GitRefStore {
  protection(branch: string, bounds?: CallBounds): Promise<BranchProtection>;
  /** The commit the branch points at, or null when the branch does not exist. */
  readRef(branch: string, bounds?: CallBounds): Promise<string | null>;
  readCommit(oid: string, bounds?: CallBounds): Promise<{ parents: string[] }>;
  /** The file's text in that commit, or null when it is confirmed absent there. */
  readFile(
    commitOid: string,
    path: string,
    bounds?: CallBounds,
  ): Promise<string | null>;
  /** The named checkpoint parts in order, with the same absence rules as readFile. */
  readCheckpointParts?(
    commitOid: string,
    paths: readonly string[],
    bounds?: CallBounds,
  ): Promise<(string | null)[]>;
  /** The named subject records in order, with the same absence rules as readFile. */
  readSubjectFiles?(
    commitOid: string,
    paths: readonly string[],
    bounds?: CallBounds,
  ): Promise<(string | null)[]>;
  /** The regular files of that commit, sorted: each one at the root and in a record directory. Anything else at a path the registry uses is an error. */
  listFiles(commitOid: string, bounds?: CallBounds): Promise<string[]>;
  /** Whether `descendantOid` descends from `ancestorOid` along single-parent commits (true when equal once readable). */
  isAncestor(
    ancestorOid: string,
    descendantOid: string,
    bounds?: CallBounds,
  ): Promise<boolean>;
  /** Writes an unreferenced commit whose tree is the parent's with `files` replaced or added. */
  writeCommit(input: CommitInput, bounds?: CallBounds): Promise<string>;
  /** Points the branch at `newOid` only while it still points at `expectedOldOid` (null: it must not exist). */
  updateRef(
    branch: string,
    newOid: string,
    expectedOldOid: string | null,
    bounds?: CallBounds,
  ): Promise<"updated" | "conflict">;
  /**
   * Whether the forge records that `subject` moved from a namespace other
   * than the registry's own. Null means the forge confirms the repository and
   * current owner but cannot supply complete transfer history.
   */
  repositoryTransferred(
    subject: RepositorySubject,
    bounds?: CallBounds,
  ): Promise<boolean | null>;
}

/** A failure the adapter expects to pass: the core retries a read once and never retries a write blindly. */
export class TransientRegistryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransientRegistryError";
  }
}

/** The forge refused the lookup or the write (a narrow token's hidden repository included): it proves nothing. */
export class RegistryDeniedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RegistryDeniedError";
  }
}

/** Any other operation the registry could not complete: a missing or unreadable object, a failed command. */
export class RegistryOperationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RegistryOperationError";
  }
}
