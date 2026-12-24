// Scope: the source-binding registry port over a repository on github.com.
// GitHub's rulesets are its protection, the Git data API writes its commits,
// and `updateRefs` with a `beforeOid` is the compare-and-swap: GitHub
// refuses it when the branch is anywhere else, even where every move would
// be a fast-forward. Every operation first proves that the repository it
// reached is the registry the operator configured, by its stable IDs.
import { CHECKPOINT_FILE_BYTES } from "../../core/source-bindings/checkpoint-files.ts";
import {
  type BranchProtection,
  type CallBounds,
  type CommitInput,
  type GitRefStore,
  RegistryOperationError,
} from "../../core/source-bindings/git-ref-store.ts";
import { isOid } from "../../core/source-bindings/reader.ts";
import type { RepositorySubject } from "../../core/source-bindings/subjects.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";
import {
  type GitHubConnection,
  RegistryCalls,
  registryError,
} from "./github-calls.ts";
import { COMMIT_TREE, IDENTITY, REF, UPDATE_REFS } from "./github-documents.ts";
import { RegistryObjects } from "./github-objects.ts";
import { readProtection } from "./github-protection.ts";

/** Below the 5 s the core gives each read, so a call that hangs still ends with an answer. */
const DEFAULT_TIMEOUT_MS = 4_000;

/** What `updateRefs` takes for a ref that must not exist. */
const NO_COMMIT = "0".repeat(40);

/** How far down the branch an update that failed is looked for before another writer's commits are taken to have replaced it. */
const MOST_LATER_COMMITS = 100;

const AUTHOR = {
  name: "Jig source bindings",
  email: "source-bindings@jig.invalid",
};

/** The adapter's connection; one port operation takes at most `timeoutMs`, 4 s when left out. */
export type GitHubRefStoreOptions = Omit<GitHubConnection, "timeoutMs"> & {
  timeoutMs?: number;
};

/** The commit a branch points at in GitHub's answer, or null when GitHub says it has no such branch. */
function headOf(repository: Fields, branch: string): string | null {
  if (repository.ref === null) return null;
  const target = fieldsOf(fieldsOf(repository.ref)?.target);
  if (target?.__typename !== "Commit" || !isOid(target.oid))
    throw new RegistryOperationError(
      `GitHub did not say which commit ${branch} points at`,
    );
  return target.oid;
}

export class GitHubRefStore implements GitRefStore {
  readonly #connection: GitHubConnection;
  readonly #objects = new RegistryObjects();

  constructor(options: GitHubRefStoreOptions) {
    if (options.registry.location.forgeId !== "github.com")
      throw new RegistryOperationError(
        "the GitHub registry requires forgeId github.com",
      );
    this.#connection = { timeoutMs: DEFAULT_TIMEOUT_MS, ...options };
  }

  protection(branch: string, bounds?: CallBounds): Promise<BranchProtection> {
    return readProtection(
      new RegistryCalls(this.#connection, bounds),
      branch,
      this.#connection.registry.rulesetAttestations,
    );
  }

  readRef(branch: string, bounds?: CallBounds): Promise<string | null> {
    return this.#head(new RegistryCalls(this.#connection, bounds), branch);
  }

  async readCommit(
    oid: string,
    bounds?: CallBounds,
  ): Promise<{ parents: string[] }> {
    return {
      parents: await this.#objects.parents(
        new RegistryCalls(this.#connection, bounds),
        oid,
      ),
    };
  }

  readFile(
    commitOid: string,
    path: string,
    bounds?: CallBounds,
  ): Promise<string | null> {
    return this.#objects.file(
      new RegistryCalls(this.#connection, bounds),
      commitOid,
      path,
    );
  }

  readCheckpointParts(
    oid: string,
    paths: readonly string[],
    bounds?: CallBounds,
  ): Promise<(string | null)[]> {
    return this.#objects.checkpointParts(
      new RegistryCalls(this.#connection, bounds),
      oid,
      paths,
    );
  }

  readSubjectFiles(
    oid: string,
    paths: readonly string[],
    bounds?: CallBounds,
  ): Promise<(string | null)[]> {
    return this.#objects.subjectFiles(
      new RegistryCalls(this.#connection, bounds),
      oid,
      paths,
    );
  }

  listFiles(commitOid: string, bounds?: CallBounds): Promise<string[]> {
    return this.#objects.files(
      new RegistryCalls(this.#connection, bounds),
      commitOid,
    );
  }

  isAncestor(
    ancestorOid: string,
    descendantOid: string,
    bounds?: CallBounds,
  ): Promise<boolean> {
    return this.#objects.descends(
      new RegistryCalls(this.#connection, bounds),
      ancestorOid,
      descendantOid,
    );
  }

  async writeCommit(input: CommitInput, bounds?: CallBounds): Promise<string> {
    for (const [path, content] of Object.entries(input.files))
      if (new TextEncoder().encode(content).length > CHECKPOINT_FILE_BYTES)
        throw new RegistryOperationError(
          `${path} is longer than ${CHECKPOINT_FILE_BYTES} bytes, and GitHub would not give it back whole`,
        );
    const calls = new RegistryCalls(this.#connection, bounds);
    const base = await this.#baseTree(calls, input.parent);
    const tree = await calls.create("tree", {
      ...base,
      tree: Object.entries(input.files).map(([path, content]) => ({
        path,
        mode: "100644",
        type: "blob",
        content,
      })),
    });
    const signature = {
      ...AUTHOR,
      date: Temporal.Instant.fromEpochMilliseconds(input.timeMs).toString({
        smallestUnit: "second",
      }),
    };
    return calls.create("commit", {
      message: input.message,
      tree,
      parents: input.parent === null ? [] : [input.parent],
      author: signature,
      committer: signature,
    });
  }

  async updateRef(
    branch: string,
    newOid: string,
    expectedOldOid: string | null,
    bounds?: CallBounds,
  ): Promise<"updated" | "conflict"> {
    const calls = new RegistryCalls(this.#connection, bounds);
    const { id } = await calls.repository(IDENTITY);
    const failure = await calls.mutate("updateRefs", UPDATE_REFS, {
      repositoryId: id,
      refUpdates: [
        {
          name: `refs/heads/${branch}`,
          beforeOid: expectedOldOid ?? NO_COMMIT,
          afterOid: newOid,
          force: false,
        },
      ],
    });
    if (failure === null) return "updated";
    const error = registryError(failure, `updating ${branch}`);
    // A lost answer is for the core to settle by reading back, and a denial
    // is no sign that the branch had moved.
    if (!(error instanceof RegistryOperationError)) throw error;
    // A stop or a spent deadline ends this operation: the core reads back
    // with a fresh pass, so no further request is sent in this one.
    if (calls.expired) throw error;
    // No error of GitHub's says that the branch had moved: the branch does.
    const head = await this.#head(calls, branch);
    if (head === expectedOldOid) throw error;
    // Another writer may have proposed the same commit. Only the service
    // knows which commit it gave a unique attempt ID.
    if (await this.#holds(calls, head, newOid, expectedOldOid)) throw error;
    return "conflict";
  }

  async repositoryTransferred(
    subject: RepositorySubject,
    bounds?: CallBounds,
  ): Promise<null> {
    if (subject.forgeId !== this.#connection.registry.location.forgeId)
      throw new RegistryOperationError(
        `repository ${subject.repoId} is on forge ${subject.forgeId}, not ${this.#connection.registry.location.forgeId}`,
      );
    await new RegistryCalls(this.#connection, bounds).requireRepositoryOwner(
      subject.repoId,
      subject.ownerId,
    );
    // GitHub shows the current owner, but exposes no complete transfer history.
    return null;
  }

  async #head(calls: RegistryCalls, branch: string): Promise<string | null> {
    return headOf(
      await calls.repository(REF, { ref: `refs/heads/${branch}` }),
      branch,
    );
  }

  /** The tree a new commit starts from: its parent's, or none for a first commit. */
  async #baseTree(
    calls: RegistryCalls,
    parent: string | null,
  ): Promise<Fields> {
    if (parent === null) {
      await calls.repository(IDENTITY);
      return {};
    }
    const { object } = await calls.repository(COMMIT_TREE, { oid: parent });
    const tree = fieldsOf(fieldsOf(object)?.tree)?.oid;
    if (!isOid(tree))
      throw new RegistryOperationError(
        `the registry has no commit ${parent} to write on`,
      );
    return { base_tree: tree };
  }

  /** Whether the branch, now at `head`, came to it from `before` through `oid`. */
  async #holds(
    calls: RegistryCalls,
    head: string | null,
    oid: string,
    before: string | null,
  ): Promise<boolean> {
    let at = head;
    for (let count = 0; count < MOST_LATER_COMMITS; count += 1) {
      if (at === null || at === before) return false;
      if (at === oid) return true;
      at = (await this.#objects.parents(calls, at))[0] ?? null;
    }
    return false;
  }
}
