// Scope: the directory of one attempt: a worktree of the bound repository at
// the offered commit with its dependencies, an empty place for what the agent
// leaves, and the frozen snapshots of the evidence. The harness checks all
// three again.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isWorkerSnapshotFile,
  type WorkerSnapshotFile,
} from "@jig/protocol/worker-files";
import type { ReviewSizeBounds } from "../../../../plugin/shared/pickup/review-size.ts";
import type { HostConfig, RunnerTier } from "./config.ts";
import { prepareWorkspace, removeTree } from "./dependencies.ts";
import type { Grant } from "./hub.ts";
import { readOpenIssueWithLabels } from "./issue.ts";
import { HubReadCancelled } from "./lease.ts";
import { ProgramFailed, runTool, ToolFailed } from "./process.ts";
import { readGitHub } from "./request-limit.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { readHoldLabels, readReviewSizeBounds, readSetup } from "./setup.ts";
import type { Offer } from "./slot.ts";
import { atMost, takeTurns } from "../turns.ts";
import { openPacedGroup, type PacedGroup } from "./write-pace.ts";

/** Waits for the turn to prepare a workspace, and gives it back when disposed.
 * One that goes ahead waits only for the running one and others like it. */
export type PreparationTurns = (
  signal: AbortSignal,
  goesAhead?: boolean,
) => Promise<Disposable>;
const always: PreparationTurns = () =>
  Promise.resolve({ [Symbol.dispose]: () => undefined });

/** The host's line of preparations, one at a time unless it says how many. */
export const hostPreparations = ({
  preparations = 1,
}: Pick<HostConfig, "preparations">): PreparationTurns => atMost(preparations);

const GIT_MS = 300_000;
const inTurn = takeTurns();
export const WORKSPACE = "workspace";
export const OUTPUT = "output";

export function offeredCheckout({ target }: Offer): string {
  switch (target.targetKind) {
    case "pickup":
      return target.baseSha;
    case "followup":
      return target.mergeSha;
    case "pr-branch":
      return target.headSha;
  }
}

export function worktreeRecord(listed: string, tree: string) {
  return listed
    .split("\0\0")
    .map((part) => part.split("\0"))
    .find(([path]) => path === `worktree ${tree}`);
}

const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** The digest of a clean checkout: canonical JSON, so the names are in order. */
export const workspaceDigest = (repo: string, baseSha: string): string =>
  sha256(
    JSON.stringify({
      baseSha,
      dirtyTrackedFileHashes: [],
      headSha: baseSha,
      repo,
    }),
  );

/** What an order's snapshot says of the work beside its identity. */
export type Evidence = Pick<
  WorkerSnapshotFile,
  "tracker" | "pr" | "threads" | "failedChecks" | "followup"
>;

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted)
    return Promise.reject(new ToolFailed("The read timed out"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ToolFailed("The read timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Serialized git commands and commit fetch on one repository clone. */
function cloneAccess(git: string, clone: string, timeoutMs = GIT_MS) {
  // A hook of the repository would run as this host, outside every boundary.
  // Several attempts share the clone, and git may not prune the worktrees of
  // one while it adds another's.
  const inLine =
    (line: string) =>
    (
      args: readonly string[],
      signal: AbortSignal,
      env?: Readonly<Record<string, string>>,
      guard?: () => boolean,
      pace?: PacedGroup,
    ) =>
      raceAbort(
        inTurn(line, () => {
          if (signal.aborted) throw new ToolFailed("The read timed out");
          if (guard?.() === false)
            throw new ProgramFailed(
              "The attempt directory changed before Git ran",
            );
          const inHere = [
            "-C",
            clone,
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ];
          const [program = git, ...rest] = pace?.within(git, inHere) ?? [
            git,
            ...inHere,
          ];
          return runTool(program, rest, {
            signal,
            timeoutMs,
            ...(env === undefined ? {} : { env }),
          });
        }),
        signal,
      );

  const inClone = inLine(clone);
  // A fetch waits for the origin, so it is in turn with other fetches alone. It
  // moves no branch and no worktree, and a checkout goes on beside it.
  const fetching = inLine(`fetch ${clone}`);

  /** Have a commit in the clone, from its origin if it must be. */
  async function have(sha: string, signal: AbortSignal) {
    try {
      await inClone(["cat-file", "-e", `${sha}^{commit}`], signal);
    } catch (error) {
      if (!(error instanceof ProgramFailed) || signal.aborted) throw error;
      await fetching(["fetch", "--no-tags", "origin", sha], signal);
    }
  }

  return { inClone, have };
}

/** Git in one clone, in turn with every other command there. */
export const cloneGit =
  (git: string, clone: string, signal: AbortSignal, timeoutMs: number) =>
  (args: readonly string[]) =>
    cloneAccess(git, clone, timeoutMs).inClone(args, signal);

/** Git in one clone beside its other commands, not in turn with them: only for
 * a fetch into a ref nothing else uses, so that an origin that is slow to answer
 * keeps no attempt waiting. */
export const cloneGitBeside =
  (git: string, clone: string, signal: AbortSignal, timeoutMs: number) =>
  (args: readonly string[]) =>
    runTool(git, ["-C", clone, "-c", "core.hooksPath=/dev/null", ...args], {
      signal,
      timeoutMs,
    });

/** Hold labels configured by `.config/jig.yaml` at `base` in `clone`. */
export async function readBaseHoldLabels(
  git: string,
  clone: string,
  base: string,
  signal: AbortSignal,
  timeoutMs = GIT_MS,
): Promise<readonly string[]> {
  const { inClone, have } = cloneAccess(git, clone, timeoutMs);
  await have(base, signal);
  return await readHoldLabels(inClone, base, signal);
}

/** Size reviews and repairs from the immutable comparison named by the offer. */
export function reviewTierReads(
  config: Pick<HostConfig, "git" | "repositories">,
) {
  const known = new Map<string, { base: string; bounds?: ReviewSizeBounds }>();
  return async (
    repo: string,
    { baseSha, headSha }: { baseSha: string; headSha: string },
    limits: { signal: AbortSignal; timeoutMs: number },
  ): Promise<RunnerTier | undefined> => {
    const signal = AbortSignal.any([
      limits.signal,
      AbortSignal.timeout(limits.timeoutMs),
    ]);
    const { inClone, have } = cloneAccess(
      config.git,
      config.repositories[repo] ?? "",
      limits.timeoutMs,
    );
    let entry = known.get(repo);
    if (entry?.base !== baseSha) {
      await have(baseSha, signal);
      const bounds = await readReviewSizeBounds(inClone, baseSha, signal);
      entry = { base: baseSha, ...(bounds ? { bounds } : {}) };
      known.set(repo, entry);
    }
    if (!entry.bounds) return undefined;
    try {
      await have(headSha, signal);
      const patch = await inClone(
        [
          "diff",
          "--patch",
          "--text",
          "--unified=0",
          "--inter-hunk-context=0",
          "--submodule=short",
          "--diff-algorithm=myers",
          "--no-indent-heuristic",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--ignore-submodules=none",
          `${baseSha}...${headSha}`,
          "--",
        ],
        signal,
        { LC_ALL: "C" },
      );
      return withinReviewBounds(patch, entry.bounds) ? "simple" : "standard";
    } catch (error) {
      if (!(error instanceof ProgramFailed) || limits.signal.aborted)
        throw error;
      return "standard";
    }
  };
}

/** Count the file and hunk headers. Zero context makes the hunk lengths
 * the number of deleted and added lines, even for files Git calls binary. */
function withinReviewBounds(
  patch: string,
  { maxLines, maxFiles }: ReviewSizeBounds,
) {
  let files = 0;
  let lines = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) files += 1;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) lines += Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1);
    if (files > maxFiles || lines > maxLines) return false;
  }
  return true;
}

/** Reads `.config/jig.yaml` hold labels at `baseSha` once per repository and
 * base commit, then runs `read` within the remaining deadline. */
export function holdLabelReads(
  config: Pick<HostConfig, "git" | "repositories">,
) {
  const known = new Map<string, readonly string[]>();
  return async <T>(
    repo: string,
    baseSha: string,
    limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
    read: (
      holdLabels: readonly string[],
      remaining: { readonly signal: AbortSignal; readonly timeoutMs: number },
    ) => Promise<T>,
    isRunning = false,
  ): Promise<T> => {
    if (isRunning) return await read([], limits);
    const deadline = AbortSignal.any([
      limits.signal,
      AbortSignal.timeout(limits.timeoutMs),
    ]);
    const started = performance.now();
    const base = `${repo}@${baseSha}`;
    const holdLabels =
      known.get(base) ??
      (await readBaseHoldLabels(
        config.git,
        config.repositories[repo] ?? "",
        baseSha,
        deadline,
        limits.timeoutMs,
      ));
    known.set(base, holdLabels);
    const timeoutMs = Math.max(
      1,
      Math.ceil(limits.timeoutMs - (performance.now() - started)),
    );
    return await read(holdLabels, { signal: deadline, timeoutMs });
  };
}

/** Reads open GitHub issues against the hold labels configured at the offer's
 * base commit. Those cannot change, so git is asked once: again, after the
 * claim, it would wait behind whatever another attempt does in the clone. A
 * read reads the answer's headers too, so that a refusal for a request limit
 * says how long it lasts. */
export function issueReads(
  config: Pick<HostConfig, "gh" | "git" | "repositories">,
  withHolds = holdLabelReads(config),
  now: () => number = currentMs,
) {
  return (
    repo: string,
    { itemId, baseSha }: { readonly itemId: string; readonly baseSha: string },
    limits: { signal: AbortSignal; timeoutMs: number },
    /** The Hub acts on a hold that comes while the agent runs. */
    isRunning = false,
  ) =>
    withHolds(
      repo,
      baseSha,
      limits,
      (holdLabels, remaining) =>
        readOpenIssueWithLabels(
          config.gh,
          repo,
          itemId,
          remaining,
          holdLabels,
          {
            includeHeaders: true,
            run: (args) => readGitHub(config.gh, args, remaining, now),
          },
        ),
      isRunning,
    );
}

/** `registries` are those the host's owner added for the repository.
 * `preparing` gives the turns that the host's preparations share. */
export function attemptWorkspace(
  git: string,
  clone: string,
  root: string,
  registries: readonly string[],
  preparing: PreparationTurns = always,
) {
  const { inClone, have } = cloneAccess(git, clone);

  const checkout = (sha: string, signal: AbortSignal, pace?: PacedGroup) =>
    inClone(
      ["worktree", "add", "--detach", join(root, WORKSPACE), sha],
      signal,
      undefined,
      undefined,
      pace,
    );

  return {
    /** Read repository routing from the offered commit without running setup. */
    async checkout(sha: string, signal: AbortSignal) {
      await have(sha, signal);
      using pace = openPacedGroup();
      await checkout(sha, signal, pace);
      return join(root, WORKSPACE);
    },

    /** Check out `sha` and prepare it. How is the word of `base`, the base
     * commit the order names, and never of `sha` when that is another one. */
    async create(
      { sha, base }: { sha: string; base: string },
      signal: AbortSignal,
      checkedOut?: () => void,
    ): Promise<void> {
      mkdirSync(join(root, OUTPUT), { recursive: true, mode: 0o700 });
      mkdirSync(join(root, "snapshots"), { mode: 0o700 });
      // The checkout and the install write much in a short time, so they wait
      // for the host's other preparations.
      const beforeTurn = async () => {
        await have(sha, signal);
        if (base !== sha) await have(base, signal);
        const setup = await readSetup(inClone, base, signal);
        return { setup, turn: await preparing(signal) };
      };
      const { setup, turn } = await beforeTurn().catch((error: unknown) => {
        if (!signal.aborted) throw error;
        // It started nothing, so a pickup gets its try back for having waited.
        throw new HubReadCancelled(
          signal.reason,
          "The workspace was stopped before its turn to be prepared",
        );
      });
      using _turn = turn;
      const at = join(root, WORKSPACE);
      using pace = openPacedGroup();
      await checkout(sha, signal, pace);
      checkedOut?.();
      await prepareWorkspace(root, at, setup, signal, { registries, pace });
    },

    /** Freeze what the evidence says now, and how an order names the file. */
    freeze(
      name: string,
      offer: Offer,
      grant: Grant,
      evidence: Evidence,
      now: number,
    ) {
      const snapshot: WorkerSnapshotFile = {
        snapshotId: sha256(`${grant.leaseId}:${name}`).slice(7, 39),
        workId: grant.workId,
        repo: offer.repo,
        evidenceRevision: grant.evidenceRevision,
        authorityGeneration: grant.authorityGeneration,
        observedAtMs: now,
        ...evidence,
      };
      if (!isWorkerSnapshotFile(snapshot))
        throw new ProgramFailed(
          "The evidence does not fit a worker's snapshot",
        );
      const body = JSON.stringify(snapshot);
      const snapshotRef = `snapshots/${name}.json`;
      writeFileSync(join(root, snapshotRef), body, { flag: "wx", mode: 0o444 });
      const delivery = {
        mode: "file-ref" as const,
        snapshotDigest: sha256(body),
        evidenceRevision: grant.evidenceRevision,
        snapshotRef,
      };
      return { snapshot, delivery };
    },

    async remove(): Promise<void> {
      removeTree(root);
      await inClone(["worktree", "prune"], AbortSignal.timeout(GIT_MS));
    },

    /** After moving the attempt, repair only the registration that followed its
     * worktree. A restart can leave the pointer at either path. */
    async repairMovedRegistration(
      original: string,
      head: string,
      signal: AbortSignal,
      guard: () => boolean,
    ) {
      const tree = join(root, WORKSPACE);
      const listed = await inClone(
        ["worktree", "list", "--porcelain", "-z"],
        signal,
      );
      const moved = worktreeRecord(listed, tree);
      if (moved) {
        expectDetached(moved, head);
        return;
      }
      const prior = worktreeRecord(listed, join(original, WORKSPACE));
      expectDetached(prior, head);
      await inClone(
        ["worktree", "repair", "--", tree],
        signal,
        undefined,
        guard,
      );
    },

    /** Let Git refuse a dirty or locked worktree. The caller collects the
     * rest of the attempt after revalidating its directory. */
    async removeRegistration(
      head: string,
      signal: AbortSignal,
      guard: () => boolean,
    ) {
      const tree = join(root, WORKSPACE);
      const registration = worktreeRecord(
        await inClone(["worktree", "list", "--porcelain", "-z"], signal),
        tree,
      );
      if (!registration) return;
      expectDetached(registration, head);
      await inClone(
        ["-c", "core.fsmonitor=false", "worktree", "remove", "--", tree],
        signal,
        undefined,
        guard,
      );
    },
  };
}

function expectDetached(
  registration: readonly string[] | undefined,
  head: string,
) {
  if (
    !registration?.includes("detached") ||
    !registration.includes(`HEAD ${head}`) ||
    registration.some((field) => /^locked( |$)/.test(field))
  )
    throw new ProgramFailed("The leftover worktree registration changed");
}

export type Workspace = ReturnType<typeof attemptWorkspace>;
