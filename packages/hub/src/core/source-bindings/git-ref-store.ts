// Scope: the port the source-binding core reads and writes the registry
// through: a protected Git repository whose branch is append-only and whose
// ref update is a compare-and-swap. An adapter implements it over a forge or
// a local repository; any method may throw, and the core turns every failure
// into a refusal.

/** Branch protection as the forge reports it: append-only needs both. */
export interface BranchProtection {
  nonFastForwardBlocked: boolean;
  deletionBlocked: boolean;
}

export interface CommitInput {
  parent: string | null;
  /** Files replaced or added in the parent's tree. */
  files: Record<string, string>;
  message: string;
  timeMs: number;
}

export interface GitRefStore {
  protection(branch: string): Promise<BranchProtection>;
  /** The commit the branch points at, or null when the branch does not exist. */
  readRef(branch: string): Promise<string | null>;
  readCommit(oid: string): Promise<{ parents: string[] }>;
  /** The file's text in that commit, or null when it is confirmed absent there. */
  readFile(commitOid: string, path: string): Promise<string | null>;
  /** The regular files of that commit, sorted: each one at the root and in a record directory. Anything else at a path the registry uses is an error. */
  listFiles(commitOid: string): Promise<string[]>;
  /** Whether `descendantOid` descends from `ancestorOid` along single-parent commits (true when equal once readable). */
  isAncestor(ancestorOid: string, descendantOid: string): Promise<boolean>;
  /** Writes an unreferenced commit whose tree is the parent's with `files` replaced or added. */
  writeCommit(input: CommitInput): Promise<string>;
  /** Points the branch at `newOid` only while it still points at `expectedOldOid` (null: it must not exist). */
  updateRef(
    branch: string,
    newOid: string,
    expectedOldOid: string | null,
  ): Promise<"updated" | "conflict">;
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
