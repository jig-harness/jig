// Scope: the source-binding registry port over a local bare Git repository,
// through the `git` command (an argument list, never a shell). `git
// update-ref <ref> <new> <old>` is the compare-and-swap. Every call runs
// with an explicit environment: no system or global configuration, a fixed
// identity, literal pathspecs, and no replacement objects or grafts, so only
// the objects the branch names are read; a shallow repository is refused.
//
// For development and tests only. A local repository has no protection that
// governs every writer: the `receive.*` settings govern what `git push` may
// do, and a program that writes the repository's refs directly, as this
// adapter does, still rewrites or deletes the branch. So this adapter
// reports no protection and refuses nothing as a protected registry.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BranchProtection,
  type CallBounds,
  type CommitInput,
  type GitRefStore,
  RegistryOperationError,
  TransientRegistryError,
} from "../../core/source-bindings/git-ref-store.ts";
import {
  isRegistryPath,
  type RepositorySubject,
} from "../../core/source-bindings/subjects.ts";

interface Run {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "Jig source bindings",
  GIT_AUTHOR_EMAIL: "source-bindings@jig.invalid",
  GIT_COMMITTER_NAME: "Jig source bindings",
  GIT_COMMITTER_EMAIL: "source-bindings@jig.invalid",
};

/** Settings no call may change: they decide which objects and configuration git reads. */
const SAFETY = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: devNull,
  LC_ALL: "C",
};

/** The only variables a single call adds: its temporary index and its commit dates. */
type CallEnv = Partial<
  Record<"GIT_INDEX_FILE" | "GIT_AUTHOR_DATE" | "GIT_COMMITTER_DATE", string>
>;

/** The last part of a command's error output, for a failure's message. */
function tail(text: string): string {
  return text.trim().slice(-400);
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Rejects anything other than a raw 40- or 64-hex Git object ID so flags or revision syntax never reach git. */
function requireOid(oid: string): void {
  if (!OID.test(oid))
    throw new RegistryOperationError(`invalid object ID: ${oid}`);
}

/** Whether a lookup found nothing: exit 1 and no output at all. Anything else git says is an error. */
function nothingFound(run: Run): boolean {
  return run.exitCode === 1 && run.stdout === "" && run.stderr === "";
}

/** Far above what any one command takes, so only one that hangs reaches it. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** One call's deadline: what is left of the caller's bound or the adapter's own default. */
interface Timer {
  signal?: AbortSignal;
  remaining(): number;
  limit: number;
}

export class LocalGitRefStore implements GitRefStore {
  readonly #gitDir: string;
  readonly #timeoutMs: number;

  /** A `git` command that takes longer than `timeoutMs` is stopped and fails as an outage. */
  constructor(
    gitDir: string,
    { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {},
  ) {
    this.#gitDir = gitDir;
    this.#timeoutMs = timeoutMs;
  }

  /** Nothing in a local repository governs every writer, so it never claims protection. */
  async protection(
    _branch: string,
    _bounds?: CallBounds,
  ): Promise<BranchProtection> {
    return { nonFastForwardBlocked: false, deletionBlocked: false };
  }

  async readRef(branch: string, bounds?: CallBounds): Promise<string | null> {
    const timer = this.#timer(bounds);
    const run = await this.#git(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
      timer,
    );
    if (nothingFound(run)) return null;
    return this.#output(run, "rev-parse").trim();
  }

  async readCommit(
    oid: string,
    bounds?: CallBounds,
  ): Promise<{ parents: string[] }> {
    requireOid(oid);
    const timer = this.#timer(bounds);
    const text = this.#output(
      await this.#git(["cat-file", "commit", oid], timer),
      "cat-file commit",
    );
    const header = text.slice(0, text.indexOf("\n\n"));
    return {
      parents: header
        .split("\n")
        .filter((line) => line.startsWith("parent "))
        .map((line) => line.slice("parent ".length)),
    };
  }

  async readFile(
    commitOid: string,
    path: string,
    bounds?: CallBounds,
  ): Promise<string | null> {
    requireOid(commitOid);
    const timer = this.#timer(bounds);
    const listing = this.#output(
      await this.#git(
        ["ls-tree", "-z", "--full-tree", `${commitOid}^{commit}`, "--", path],
        timer,
      ),
      "ls-tree",
    );
    if (listing === "") return null;
    const match = /^100644 blob ([0-9a-f]+)\t(.*)\0$/s.exec(listing);
    if (match === null || match[2] !== path)
      throw new RegistryOperationError(`${path} is not a regular file`);
    return this.#output(
      await this.#git(["cat-file", "blob", match[1] as string], timer),
      "cat-file blob",
    );
  }

  async listFiles(commitOid: string, bounds?: CallBounds): Promise<string[]> {
    requireOid(commitOid);
    const timer = this.#timer(bounds);
    const listing = this.#output(
      await this.#git(
        ["ls-tree", "-r", "-z", "--full-tree", `${commitOid}^{commit}`],
        timer,
      ),
      "ls-tree",
    );
    if (listing === "") return [];
    const paths: string[] = [];
    for (const entry of listing.split("\0")) {
      if (entry === "") continue;
      const match = /^([0-9]+) ([a-z]+) ([0-9a-f]+)\t(.*)$/s.exec(entry);
      if (match === null)
        throw new RegistryOperationError(
          `malformed ls-tree entry in commit ${commitOid}`,
        );
      const [, mode, kind, , path] = match;
      const entryPath = path as string;
      if (mode !== "100644" || kind !== "blob") {
        if (isRegistryPath(entryPath))
          throw new RegistryOperationError(
            `${entryPath} is not a regular file`,
          );
        continue;
      }
      paths.push(entryPath);
    }
    return paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async isAncestor(
    ancestorOid: string,
    descendantOid: string,
    bounds?: CallBounds,
  ): Promise<boolean> {
    requireOid(ancestorOid);
    requireOid(descendantOid);
    const timer = this.#timer(bounds);
    const descType = this.#output(
      await this.#git(["cat-file", "-t", descendantOid], timer),
      "cat-file -t",
    ).trim();
    if (descType !== "commit")
      throw new RegistryOperationError(`${descendantOid} is not a commit`);
    if (ancestorOid === descendantOid) return true;
    const anc = await this.#git(
      ["rev-parse", "--verify", "--quiet", `${ancestorOid}^{commit}`],
      timer,
    );
    if (nothingFound(anc)) return false;
    this.#output(anc, "rev-parse");
    const check = await this.#git(
      ["merge-base", "--is-ancestor", ancestorOid, descendantOid],
      timer,
    );
    if (check.exitCode === 1 && check.stderr === "") return false;
    if (check.exitCode !== 0)
      throw new RegistryOperationError(
        `git merge-base exited ${check.exitCode}: ${tail(check.stderr)}`,
      );
    const walk = this.#output(
      await this.#git(
        [
          "rev-list",
          "--first-parent",
          "--topo-order",
          "--parents",
          descendantOid,
          `^${ancestorOid}`,
        ],
        timer,
      ),
      "rev-list",
    ).trim();
    if (walk === "") return false;
    let expected = descendantOid;
    for (const line of walk.split("\n")) {
      const parts = line.split(" ");
      if (parts.length !== 2 || parts[0] !== expected) return false;
      expected = parts[1] as string;
    }
    return expected === ancestorOid;
  }

  async writeCommit(input: CommitInput, bounds?: CallBounds): Promise<string> {
    if (input.parent !== null) requireOid(input.parent);
    const timer = this.#timer(bounds);
    const index = join(tmpdir(), `jig-registry-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      this.#output(
        await this.#git(
          input.parent === null
            ? ["read-tree", "--empty"]
            : ["read-tree", input.parent],
          timer,
          { env },
        ),
        "read-tree",
      );
      const entries: string[] = [];
      for (const [path, text] of Object.entries(input.files)) {
        const blob = this.#output(
          await this.#git(["hash-object", "-w", "--stdin"], timer, {
            stdin: text,
          }),
          "hash-object",
        ).trim();
        entries.push(`100644 ${blob}\t${path}\0`);
      }
      this.#output(
        await this.#git(
          ["update-index", "-z", "--add", "--index-info"],
          timer,
          { env, stdin: entries.join("") },
        ),
        "update-index",
      );
      const tree = this.#output(
        await this.#git(["write-tree"], timer, { env }),
        "write-tree",
      ).trim();
      const date = `${Math.floor(input.timeMs / 1000)} +0000`;
      const parents = input.parent === null ? [] : ["-p", input.parent];
      return this.#output(
        await this.#git(
          ["commit-tree", tree, ...parents, "-m", input.message],
          timer,
          { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
        ),
        "commit-tree",
      ).trim();
    } finally {
      await rm(index, { force: true });
    }
  }

  async updateRef(
    branch: string,
    newOid: string,
    expectedOldOid: string | null,
    bounds?: CallBounds,
  ): Promise<"updated" | "conflict"> {
    requireOid(newOid);
    if (expectedOldOid !== null) requireOid(expectedOldOid);
    const timer = this.#timer(bounds);
    const run = await this.#git(
      [
        "update-ref",
        `refs/heads/${branch}`,
        newOid,
        expectedOldOid ?? "0".repeat(newOid.length),
      ],
      timer,
    );
    if (run.exitCode === 0) return "updated";
    // A refused update whose branch moved lost the race; one whose branch
    // still holds the expected commit failed for another reason (a lock
    // held a moment), which the core settles by reading back.
    if ((await this.readRef(branch, bounds)) !== expectedOldOid)
      return "conflict";
    throw new TransientRegistryError(
      `git update-ref failed while the branch held the expected commit: ${tail(run.stderr)}`,
    );
  }

  /** A local repository has no forge transfer history: the development stand-in reports none. */
  async repositoryTransferred(
    _subject: RepositorySubject,
    _bounds?: CallBounds,
  ): Promise<boolean> {
    return false;
  }

  #output(run: Run, what: string): string {
    if (run.exitCode !== 0)
      throw new RegistryOperationError(
        `git ${what} exited ${run.exitCode}: ${tail(run.stderr)}`,
      );
    return run.stdout;
  }

  #timer(bounds?: CallBounds): Timer {
    const limit = Math.min(
      this.#timeoutMs,
      Math.max(1, bounds?.timeoutMs ?? this.#timeoutMs),
    );
    const deadline = performance.now() + limit;
    return {
      ...(bounds?.signal === undefined ? {} : { signal: bounds.signal }),
      limit,
      remaining: () => Math.max(1, Math.ceil(deadline - performance.now())),
    };
  }

  async #git(
    args: string[],
    timer: Timer,
    options: { env?: CallEnv; stdin?: string } = {},
  ): Promise<Run> {
    // A shallow repository's history ends early on purpose: it cannot prove absence.
    if (await Bun.file(join(this.#gitDir, "shallow")).exists())
      throw new RegistryOperationError(
        "the registry repository is shallow, so its history is incomplete",
      );
    if (timer.signal?.aborted)
      throw new TransientRegistryError(`git ${args[0]} was stopped`);
    const child = Bun.spawn(
      [
        "git",
        "-c",
        "advice.graftFileDeprecated=false",
        `--git-dir=${this.#gitDir}`,
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          ...IDENTITY,
          ...options.env,
          ...SAFETY,
        },
        stdin:
          options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: timer.remaining(),
        killSignal: "SIGKILL",
      },
    );
    const stop = () => {
      child.kill("SIGKILL");
    };
    timer.signal?.addEventListener("abort", stop, { once: true });
    if (timer.signal?.aborted) stop();
    let stdout: string;
    let stderr: string;
    let exitCode: number;
    try {
      [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
    } finally {
      timer.signal?.removeEventListener("abort", stop);
    }
    if (timer.signal?.aborted)
      throw new TransientRegistryError(`git ${args[0]} was stopped`);
    if (child.signalCode === "SIGKILL")
      throw new TransientRegistryError(
        `git ${args[0]} was stopped, at the latest after ${timer.limit} ms`,
      );
    return { exitCode, stdout, stderr };
  }
}
