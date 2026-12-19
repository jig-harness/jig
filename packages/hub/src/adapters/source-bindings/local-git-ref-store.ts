// Scope: the source-binding registry port over a local bare Git repository,
// through the `git` command (an argument list, never a shell). `git
// update-ref <ref> <new> <old>` is the compare-and-swap, and the
// repository's `receive.denyNonFastForwards` and `receive.denyDeletes` are
// its protection. Every call runs with an explicit environment: no system or
// global configuration, a fixed identity, literal pathspecs, and no
// replacement objects or grafts, so only the objects the protected branch
// names are read; a shallow repository is refused.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BranchProtection,
  type CommitInput,
  type GitRefStore,
  RegistryOperationError,
  TransientRegistryError,
} from "../../core/source-bindings/git-ref-store.ts";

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

  async protection(_branch: string): Promise<BranchProtection> {
    return {
      nonFastForwardBlocked: await this.#flag("receive.denyNonFastForwards"),
      deletionBlocked: await this.#flag("receive.denyDeletes"),
    };
  }

  async readRef(branch: string): Promise<string | null> {
    const run = await this.#git([
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]);
    if (nothingFound(run)) return null;
    return this.#output(run, "rev-parse").trim();
  }

  async readCommit(oid: string): Promise<{ parents: string[] }> {
    requireOid(oid);
    const text = this.#output(
      await this.#git(["cat-file", "commit", oid]),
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

  async readFile(commitOid: string, path: string): Promise<string | null> {
    requireOid(commitOid);
    const listing = this.#output(
      await this.#git([
        "ls-tree",
        "-z",
        "--full-tree",
        `${commitOid}^{commit}`,
        "--",
        path,
      ]),
      "ls-tree",
    );
    if (listing === "") return null;
    const match = /^100644 blob ([0-9a-f]+)\t(.*)\0$/s.exec(listing);
    if (match === null || match[2] !== path)
      throw new RegistryOperationError(`${path} is not a regular file`);
    return this.#output(
      await this.#git(["cat-file", "blob", match[1] as string]),
      "cat-file blob",
    );
  }

  async listFiles(commitOid: string): Promise<string[]> {
    requireOid(commitOid);
    const listing = this.#output(
      await this.#git([
        "ls-tree",
        "-r",
        "-z",
        "--full-tree",
        `${commitOid}^{commit}`,
      ]),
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
      // Mirror the core registry layout paths (`repos/`, `trackers/`, `org-default.json`, `checkpoint.json`) so symlinks or submodules cannot hide managed state.
      const registryManaged =
        entryPath === "repos" ||
        entryPath === "trackers" ||
        entryPath.startsWith("repos/") ||
        entryPath.startsWith("trackers/") ||
        entryPath === "org-default.json" ||
        entryPath === "checkpoint.json";
      if (mode !== "100644" || kind !== "blob") {
        if (registryManaged)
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
  ): Promise<boolean> {
    requireOid(ancestorOid);
    requireOid(descendantOid);
    const descType = this.#output(
      await this.#git(["cat-file", "-t", descendantOid]),
      "cat-file -t",
    ).trim();
    if (descType !== "commit")
      throw new RegistryOperationError(`${descendantOid} is not a commit`);
    if (ancestorOid === descendantOid) return true;
    const anc = await this.#git([
      "rev-parse",
      "--verify",
      "--quiet",
      `${ancestorOid}^{commit}`,
    ]);
    if (nothingFound(anc)) return false;
    this.#output(anc, "rev-parse");
    const check = await this.#git([
      "merge-base",
      "--is-ancestor",
      ancestorOid,
      descendantOid,
    ]);
    if (check.exitCode === 1 && check.stderr === "") return false;
    if (check.exitCode !== 0)
      throw new RegistryOperationError(
        `git merge-base exited ${check.exitCode}: ${tail(check.stderr)}`,
      );
    const walk = this.#output(
      await this.#git([
        "rev-list",
        "--first-parent",
        "--topo-order",
        "--parents",
        descendantOid,
        `^${ancestorOid}`,
      ]),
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

  async writeCommit(input: CommitInput): Promise<string> {
    if (input.parent !== null) requireOid(input.parent);
    const index = join(tmpdir(), `jig-registry-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      this.#output(
        await this.#git(
          input.parent === null
            ? ["read-tree", "--empty"]
            : ["read-tree", input.parent],
          { env },
        ),
        "read-tree",
      );
      const entries: string[] = [];
      for (const [path, text] of Object.entries(input.files)) {
        const blob = this.#output(
          await this.#git(["hash-object", "-w", "--stdin"], { stdin: text }),
          "hash-object",
        ).trim();
        entries.push(`100644 ${blob}\t${path}\0`);
      }
      this.#output(
        await this.#git(["update-index", "-z", "--add", "--index-info"], {
          env,
          stdin: entries.join(""),
        }),
        "update-index",
      );
      const tree = this.#output(
        await this.#git(["write-tree"], { env }),
        "write-tree",
      ).trim();
      const date = `${Math.floor(input.timeMs / 1000)} +0000`;
      const parents = input.parent === null ? [] : ["-p", input.parent];
      return this.#output(
        await this.#git(
          ["commit-tree", tree, ...parents, "-m", input.message],
          {
            env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
          },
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
  ): Promise<"updated" | "conflict"> {
    requireOid(newOid);
    if (expectedOldOid !== null) requireOid(expectedOldOid);
    const run = await this.#git([
      "update-ref",
      `refs/heads/${branch}`,
      newOid,
      expectedOldOid ?? "0".repeat(newOid.length),
    ]);
    if (run.exitCode === 0) return "updated";
    // A refused update whose branch moved lost the race; one whose branch
    // still holds the expected commit failed for another reason (a lock
    // held a moment), which the core settles by reading back.
    if ((await this.readRef(branch)) !== expectedOldOid) return "conflict";
    throw new TransientRegistryError(
      `git update-ref failed while the branch held the expected commit: ${tail(run.stderr)}`,
    );
  }

  /** A boolean repository setting; unset reads as false. */
  async #flag(key: string): Promise<boolean> {
    const run = await this.#git(["config", "--type=bool", "--get", key]);
    if (nothingFound(run)) return false;
    return this.#output(run, "config").trim() === "true";
  }

  #output(run: Run, what: string): string {
    if (run.exitCode !== 0)
      throw new RegistryOperationError(
        `git ${what} exited ${run.exitCode}: ${tail(run.stderr)}`,
      );
    return run.stdout;
  }

  async #git(
    args: string[],
    options: { env?: CallEnv; stdin?: string } = {},
  ): Promise<Run> {
    // A shallow repository's history ends early on purpose: it cannot prove absence.
    if (await Bun.file(join(this.#gitDir, "shallow")).exists())
      throw new RegistryOperationError(
        "the registry repository is shallow, so its history is incomplete",
      );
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
        timeout: this.#timeoutMs,
        killSignal: "SIGKILL",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (child.signalCode === "SIGKILL")
      throw new TransientRegistryError(
        `git ${args[0]} was stopped, at the latest after ${this.#timeoutMs} ms`,
      );
    return { exitCode, stdout, stderr };
  }
}
