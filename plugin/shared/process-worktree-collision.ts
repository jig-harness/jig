/** Resolve an occupied process worktree path while publication holds admission. */
import { lstatSync, realpathSync } from "node:fs";
import { errnoCode } from "./errors.ts";
import { removalVeto, type TreeDrivers } from "./idle-holder.ts";
import {
  defaultBase,
  parseGitWorktreeList,
  refreshBaseRef,
  repoIdentity,
} from "./orca-workspace/git.ts";
import { gitDirOf } from "./orca-workspace/hooks.ts";
import type { OpenPort } from "./orca-workspace/port.ts";
import { output } from "./orca-workspace/runner.ts";
import { failed, ok, type Outcome } from "./outcome.ts";

function occupiedPath(path: string): "directory" | "other" | "absent" {
  try {
    return lstatSync(path).isDirectory() ? "directory" : "other";
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "absent";
    throw error;
  }
}

function registeredCollision(
  port: Pick<OpenPort, "host">,
  repository: string,
  path: string,
): Outcome<{ path: string; branch: string | null; admin: string }> {
  const canonical = realpathSync(path);
  const listed = port.host.run([
    "git",
    "-C",
    repository,
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  if (listed.status !== 0)
    return failed(
      "worktree-unreadable",
      `linked worktrees could not be listed: ${output(listed)}`,
    );
  const row = parseGitWorktreeList(listed.stdout).find(
    (entry) => entry.path === canonical,
  );
  return row === undefined
    ? failed(
        "worktree-unregistered",
        "the path is not a registered worktree of this repository",
      )
    : ok({ ...row, admin: gitDirOf(port, canonical) });
}

function collisionRef(
  port: Pick<OpenPort, "host">,
  repository: string,
  configuredBase: () => string | undefined,
): Outcome<string> {
  const base = configuredBase() ?? defaultBase(port.host, repository);
  const branch = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(base)?.[1];
  if (branch === undefined || branch === "HEAD")
    return failed(
      "base-unverified",
      `no origin tracking branch can be verified for ${base}`,
    );
  const ref = `refs/remotes/origin/${branch}`;
  refreshBaseRef(port.host, repository, ref);
  return ok(ref);
}

type CollisionHold = { release(): Outcome<undefined> };

export type ProtectCollision = (
  path: string,
  branch: string | null,
  admin: string,
) => Promise<Outcome<CollisionHold>>;

export async function clearProcessWorktreePath(
  port: Pick<OpenPort, "host" | "drivers">,
  repository: string,
  path: string,
  configuredBase: () => string | undefined,
  protect?: ProtectCollision,
  retired?: (path: string) => Outcome<void>,
): Promise<Outcome<void>> {
  try {
    return await clearOccupiedPath(
      port,
      repository,
      path,
      configuredBase,
      protect,
      retired,
    );
  } catch (error) {
    return worktreeCollision(
      path,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

export function worktreeCollision(path: string, why: string, cause?: unknown) {
  return failed("worktree-collision", `cannot prune ${path}: ${why}`, {
    path,
    why,
    cause,
  });
}

async function clearOccupiedPath(
  port: Pick<OpenPort, "host" | "drivers">,
  repository: string,
  path: string,
  configuredBase: () => string | undefined,
  protect?: ProtectCollision,
  retired?: (path: string) => Outcome<void>,
): Promise<Outcome<void>> {
  const refuse = (why: string) => worktreeCollision(path, why);
  const directory = occupiedPath(path);
  if (directory === "absent") return ok(undefined);
  if (directory === "other") return refuse("the path is not a directory");
  const registered = registeredCollision(port, repository, path);
  if (!registered.ok) return refuse(registered.failure.reason);
  const { path: canonical, branch, admin } = registered.value;
  const drivers = port.drivers;
  if (drivers === undefined || protect === undefined)
    return refuse("process and session holders cannot be verified");
  const ref = collisionRef(port, repository, configuredBase);
  if (!ref.ok) return refuse(ref.failure.reason);
  const commonDir = repoIdentity(port.host, repository);
  if (admin === commonDir)
    return refuse("the path is the repository's primary checkout");
  const hold = await protect(canonical, branch, admin);
  if (!hold.ok)
    return worktreeCollision(path, hold.failure.reason, hold.failure);
  const removed = removeHeldCheckout(path, hold.value, () =>
    removeVerifiedCheckout(
      port,
      repository,
      canonical,
      commonDir,
      ref.value,
      drivers,
    ),
  );
  return removed.ok && retired !== undefined ? retired(canonical) : removed;
}

function removeHeldCheckout(
  path: string,
  hold: CollisionHold,
  remove: () => Outcome<void>,
): Outcome<void> {
  let removed: Outcome<void>;
  let released: ReturnType<CollisionHold["release"]>;
  try {
    removed = remove();
  } catch (error) {
    removed = failed(
      "removal-unreadable",
      error instanceof Error ? error.message : String(error),
      error,
    );
  } finally {
    released = hold.release();
  }
  if (!released.ok) {
    const why = removed.ok
      ? released.failure.reason
      : `${removed.failure.reason}; ${released.failure.reason}`;
    return worktreeCollision(path, why, { removed, release: released.failure });
  }
  return removed.ok
    ? removed
    : worktreeCollision(path, removed.failure.reason, removed.failure);
}

function removeVerifiedCheckout(
  port: Pick<OpenPort, "host">,
  repository: string,
  path: string,
  commonDir: string,
  base: string,
  drivers: TreeDrivers,
): Outcome<void> {
  const veto = removalVeto(port.host, path, commonDir, base, drivers);
  if (veto !== null) return failed("removal-veto", veto);
  const removed = port.host.run([
    "git",
    "-C",
    repository,
    "worktree",
    "remove",
    "--",
    path,
  ]);
  return removed.status === 0
    ? ok(undefined)
    : failed("removal-refused", `git refused removal: ${output(removed)}`);
}
