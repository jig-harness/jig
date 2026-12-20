// Scope: a deterministic registry in memory, for tests and for any caller
// that needs one without a forge: commits are content-addressed (the oid is
// the SHA-256 of the commit's content) and `updateRef` is a true
// compare-and-swap. The methods after the port's are test controls: they
// switch protection, deny or break reads, and rewrite the branch the way a
// non-fast-forward push would.
import { sha256Hex } from "./digest.ts";
import {
  type BranchProtection,
  type CommitInput,
  type GitRefStore,
  RegistryDeniedError,
  RegistryOperationError,
  TransientRegistryError,
} from "./git-ref-store.ts";

interface StoredCommit {
  parents: readonly string[];
  files: ReadonlyMap<string, string>;
}

const PROTECTED: BranchProtection = {
  nonFastForwardBlocked: true,
  deletionBlocked: true,
};

function byPath(a: [string, string], b: [string, string]): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

export class MemoryGitRefStore implements GitRefStore {
  readonly #commits = new Map<string, StoredCommit>();
  readonly #refs = new Map<string, string>();
  readonly #protection = new Map<string, BranchProtection>();
  readonly #unreadable = new Set<string>();
  readonly #denied = new Set<string>();
  #transientFailures = 0;

  async protection(branch: string): Promise<BranchProtection> {
    this.#read();
    return { ...(this.#protection.get(branch) ?? PROTECTED) };
  }

  async readRef(branch: string): Promise<string | null> {
    this.#read();
    return this.#refs.get(branch) ?? null;
  }

  async readCommit(oid: string): Promise<{ parents: string[] }> {
    this.#read();
    return { parents: [...this.#commit(oid).parents] };
  }

  async readFile(commitOid: string, path: string): Promise<string | null> {
    this.#read();
    if (this.#denied.has(path))
      throw new RegistryDeniedError(`reading ${path} was denied`);
    return this.#commit(commitOid).files.get(path) ?? null;
  }

  async listFiles(commitOid: string): Promise<string[]> {
    this.#read();
    return [...this.#commit(commitOid).files.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  }

  async isAncestor(
    ancestorOid: string,
    descendantOid: string,
  ): Promise<boolean> {
    this.#read();
    const seen = new Set<string>();
    let current: string | undefined = descendantOid;
    while (current !== undefined) {
      if (seen.has(current)) return false;
      seen.add(current);
      const commit = this.#commit(current);
      if (current === ancestorOid) return true;
      if (commit.parents.length > 1) return false;
      current = commit.parents[0];
    }
    return false;
  }

  async writeCommit(input: CommitInput): Promise<string> {
    const parents = input.parent === null ? [] : [input.parent];
    const base =
      input.parent === null ? [] : [...this.#commit(input.parent).files];
    return this.#store(
      parents,
      new Map([...base, ...Object.entries(input.files)]),
      input.message,
      input.timeMs,
    );
  }

  async updateRef(
    branch: string,
    newOid: string,
    expectedOldOid: string | null,
  ): Promise<"updated" | "conflict"> {
    this.#commit(newOid);
    if ((this.#refs.get(branch) ?? null) !== expectedOldOid) return "conflict";
    this.#refs.set(branch, newOid);
    return "updated";
  }

  /** Test control: changes the protection the branch reports (both flags start true). */
  setProtection(branch: string, flags: Partial<BranchProtection>): void {
    this.#protection.set(branch, {
      ...(this.#protection.get(branch) ?? PROTECTED),
      ...flags,
    });
  }

  /** Test control: every later read of `path` is denied. */
  deny(path: string): void {
    this.#denied.add(path);
  }

  /** Test control: the commit can no longer be read, as if its history were missing. */
  makeUnreadable(oid: string): void {
    this.#unreadable.add(oid);
  }

  /** Test control: the next `count` reads fail transiently. */
  failNextReads(count: number): void {
    this.#transientFailures = count;
  }

  /** Test control: a commit with exactly `files` as its tree, deletions included. */
  async forgeCommit(input: {
    parents: string[];
    files: Record<string, string>;
  }): Promise<string> {
    return this.#store(
      input.parents,
      new Map(Object.entries(input.files)),
      "forged",
      0,
    );
  }

  /** Test control: points the branch at `oid` without a compare-and-swap, as a non-fast-forward push would. */
  forceRewrite(branch: string, oid: string): void {
    this.#commit(oid);
    this.#refs.set(branch, oid);
  }

  #read(): void {
    if (this.#transientFailures === 0) return;
    this.#transientFailures -= 1;
    throw new TransientRegistryError("the registry did not answer in time");
  }

  #commit(oid: string): StoredCommit {
    const commit = this.#commits.get(oid);
    if (commit === undefined || this.#unreadable.has(oid))
      throw new RegistryOperationError(`commit ${oid} cannot be read`);
    return commit;
  }

  async #store(
    parents: readonly string[],
    files: ReadonlyMap<string, string>,
    message: string,
    timeMs: number,
  ): Promise<string> {
    const sorted = [...files].sort(byPath);
    const oid = await sha256Hex(
      JSON.stringify({ parents, files: sorted, message, timeMs }),
    );
    this.#commits.set(oid, { parents: [...parents], files: new Map(sorted) });
    return oid;
  }
}
