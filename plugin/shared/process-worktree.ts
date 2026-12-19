/** Plain git checkout publication, kept inside collection's shared admission. */
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { sharedGcLock } from "./gc-lock.ts";
import { failed, ok, type Outcome } from "./outcome.ts";
import { OrcaError } from "./orca-workspace/envelope.ts";
import {
  assertBranchName,
  assertLinkedWorktree,
  findGitWorktree,
  samePath,
} from "./orca-workspace/git.ts";
import { gitDirOf } from "./orca-workspace/hooks.ts";
import {
  type DetachedHolder,
  releaseHiddenHolder,
} from "./orca-workspace/holder.ts";
import type { OpenPort } from "./orca-workspace/port.ts";
import {
  clearProcessWorktreePath,
  type ProtectCollision,
  worktreeCollision,
} from "./process-worktree-collision.ts";
import { output } from "./orca-workspace/runner.ts";
import {
  openWorkspace,
  type WorkspaceCheckout,
  type WorkspaceOpenOptions,
} from "./workspace-open.ts";
import {
  processWorktreeRoot,
  readWorktreeOwner,
  writeWorktreeOwner,
  withProcessOwnerLock,
} from "./process-worktree-owner.ts";

export interface ProcessWorktreeOptions extends WorkspaceOpenOptions {
  repository: string;
  launch: string;
  home?: string;
  reserve?: (worktree: WorkspaceCheckout) => Outcome<void>;
  /** A request bound before reservation failed, checked at its own destination only. */
  recoverUnowned?: (path: string) => Outcome<boolean>;
  protectCollision?: ProtectCollision;
  collisionBase?: () => string | undefined;
  retireCollision?: (path: string) => Outcome<void>;
  /** Told the moment an idle checkout is detached, so a later failure of the open still reports it. */
  onDetached?: (holder: DetachedHolder) => void;
}

function ownedCheckout(
  port: Pick<OpenPort, "host">,
  repository: string,
  path: string,
  branch: string,
): WorkspaceCheckout | null {
  assertLinkedWorktree(port.host, path, `reattach to ${branch}`);
  const owner = readWorktreeOwner(gitDirOf(port, path));
  if (!owner.ok)
    throw new OrcaError(owner.failure.reason, {
      cause: owner.failure.cause ?? owner.failure,
    });
  if (owner.value === null) return null;
  if (owner.value.repository !== repository || owner.value.branch !== branch)
    throw new OrcaError(
      `the owner of ${path} names another repository or branch`,
    );
  return { id: path, path, branch };
}

function findOwnedCheckout(
  port: Pick<OpenPort, "host">,
  repository: string,
  existing: string | null,
  branch: string,
  atDestination: boolean,
  recover?: ProcessWorktreeOptions["recoverUnowned"],
): Outcome<WorkspaceCheckout | null> {
  if (existing === null) return ok(null);
  try {
    const owned = ownedCheckout(port, repository, existing, branch);
    if (owned || !atDestination || !recover) return ok(owned);
    const retry = recover(existing);
    if (!retry.ok) return retry;
    if (!retry.value)
      return worktreeCollision(
        existing,
        "the unowned checkout belongs to another request",
      );
    return ok({ id: existing, path: existing, branch });
  } catch (error) {
    if (!atDestination) throw error;
    return worktreeCollision(
      existing,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

function prepareCheckout(
  port: Pick<OpenPort, "host">,
  repository: string,
  options: ProcessWorktreeOptions,
  worktree: WorkspaceCheckout,
): void {
  const admin = gitDirOf(port, worktree.path);
  const previous = readWorktreeOwner(admin);
  if (!previous.ok)
    throw new OrcaError(previous.failure.reason, {
      cause: previous.failure.cause ?? previous.failure,
    });
  const owner = previous.value ?? {
    version: 1 as const,
    runtime: "process" as const,
    repository,
    branch: options.branch,
    launches: [],
    processes: [],
  };
  const reserved = options.reserve?.(worktree);
  if (reserved !== undefined && !reserved.ok)
    throw new OrcaError(reserved.failure.reason, {
      cause: reserved.failure.cause,
    });
  // A record written before `pending` was kept has no per-launch association:
  // leaving it absent keeps its launches unwitnessed until the grace ends,
  // instead of replacing the uncertainty with only this launch.
  const pending =
    owner.pending === undefined && previous.value !== null
      ? undefined
      : [...new Set([...(owner.pending ?? []), options.launch])];
  const written = writeWorktreeOwner(admin, {
    ...owner,
    launches: [...new Set([...owner.launches, options.launch])],
    ...(pending === undefined ? {} : { pending }),
  });
  if (!written.ok)
    throw new OrcaError(written.failure.reason, {
      cause: written.failure.cause ?? written.failure,
    });
}

/** Publication is part of admission, so a stalled publisher must cooperate. */
const PUBLICATION_TIMEOUT_MS = 30_000;

/**
 * `publish` must persist this launch's checkout before returning success.
 * Admission is held through the owner, the hook and that publication, including
 * reattachment. A failure leaves an owner naming the uncompleted launch, which
 * keeps collection closed until the launch can be reconciled.
 */
export async function openProcessWorktree(
  port: Pick<OpenPort, "host" | "runHook" | "drivers" | "holders">,
  options: ProcessWorktreeOptions,
  publish: (
    worktree: WorkspaceCheckout,
    signal: AbortSignal,
  ) => Outcome<void> | Promise<Outcome<void>>,
): Promise<
  Outcome<{
    worktree: WorkspaceCheckout;
    reattached: boolean;
    hookRan: boolean;
    /** An idle checkout of another opener held the branch, and this open detached it there. */
    detached?: DetachedHolder;
  }>
> {
  if (!/^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}$/.test(options.launch))
    return failed(
      "invalid-launch",
      "the worktree opener needs a valid launch record id",
    );
  let release: (() => void) | undefined;
  try {
    release = sharedGcLock("worktrees");
    const repository = realpathSync(options.repository);
    const root = processWorktreeRoot(repository, options.home);
    const locked = await withProcessOwnerLock(
      port.host,
      repository,
      async () => {
        let detached: DetachedHolder | undefined;
        const branch = options.branch;
        assertBranchName(port.host, branch);
        const digest = createHash("sha256")
          .update(branch)
          .digest("hex")
          .slice(0, 12);
        const name = `${branch.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80)}-${digest}`;
        const destination = join(root, name);
        const existing = findGitWorktree(port.host, repository, branch);
        const existingAtDestination =
          existing !== null && samePath(existing, destination);
        const found = findOwnedCheckout(
          port,
          repository,
          existing,
          branch,
          existingAtDestination,
          options.recoverUnowned,
        );
        if (!found.ok) return found;
        const retained = found.value;
        // An owned checkout reattaches. Otherwise clear the destination before
        // releasing a branch held by another opener.
        if (retained === null) {
          const cleared = await clearProcessWorktreePath(
            port,
            repository,
            destination,
            options.collisionBase ?? (() => options.base),
            options.protectCollision,
            options.retireCollision,
          );
          if (!cleared.ok) return cleared;
        }
        const opened = openWorkspace(port, repository, options, {
          existing: () => {
            if (retained !== null) return retained;
            if (existing === null || existingAtDestination) return null;
            detached = releaseHiddenHolder(
              {
                ...port,
                where: "",
                orcaCall: () =>
                  failed("no-envelope", "process opener makes no Orca calls"),
              },
              repository,
              branch,
              existing,
              repository,
              (left) => options.onDetached?.(left),
            );
            return null;
          },
          prepare: (worktree) =>
            prepareCheckout(port, repository, options, worktree),
          create: (branch, from, start) => {
            mkdirSync(root, { recursive: true, mode: 0o700 });
            const path = destination;
            const done = port.host.run([
              "git",
              "-C",
              repository,
              "worktree",
              "add",
              ...(start === "create-from-base"
                ? ["-b", branch]
                : start === "create-from-origin"
                  ? ["-B", branch]
                  : []),
              "--",
              path,
              from,
            ]);
            if (done.status !== 0)
              throw new OrcaError(`cannot open ${path}: ${output(done)}`);
            return { id: path, path, branch };
          },
        });
        // Do not race publication: a publisher that ignores cancellation
        // remains under admission rather than continuing after collection is
        // allowed to enter. The publisher's contract is to settle only after
        // it has stopped its own work.
        const signal = AbortSignal.timeout(PUBLICATION_TIMEOUT_MS);
        const published = await publish(opened.worktree, signal);
        return signal.aborted
          ? failed(
              "publish-timed-out",
              "worktree publication exceeded its deadline",
            )
          : published.ok
            ? ok(detached === undefined ? opened : { ...opened, detached })
            : published;
      },
    );
    return locked === null
      ? failed(
          "open-busy",
          "another opener holds the worktree publication lock; retry",
        )
      : locked.value;
  } catch (error) {
    return failed(
      "open-failed",
      error instanceof Error ? error.message : String(error),
      error,
    );
  } finally {
    release?.();
  }
}
