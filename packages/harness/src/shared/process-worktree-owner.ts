/** Durable ownership of a checkout opened under shared collection admission. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { jigHome, isMapping } from "../../../../plugin/shared/config-layers.ts";
import {
  decodeIdentity,
  type ProcessIdentity,
} from "../../../../plugin/shared/liveness.ts";
import { errnoCode } from "../../../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";

const PROCESS_WORKTREE_OWNER = "jig-process-owner.json";
const LAUNCH_ID = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}$/;

export interface ProcessWorktreeOwner {
  version: 1;
  runtime: "process";
  repository: string;
  branch: string;
  launches: string[];
  /**
   * The launches whose process the opener has not yet witnessed: a launch joins
   * it when the owner is published and leaves it when its process identity is
   * recorded. Absent in a record written before the field existed.
   */
  pending?: string[];
  processes: ProcessIdentity[];
}

/** Every clone has its own root, even when another clone has the same name. */
export function processWorktreeRoot(
  repository: string,
  home = jigHome(),
): string {
  const path = resolve(repository);
  const digest = createHash("sha256").update(path).digest("hex").slice(0, 12);
  const name = basename(path).replace(/[^a-zA-Z0-9._-]/g, "-");
  return join(home, "worktrees", `${name}-${digest}`);
}

export function decodeWorktreeOwner(text: string): ProcessWorktreeOwner | null {
  const parsed = attempt(
    "owner-json",
    "invalid owner JSON",
    () => JSON.parse(text) as unknown,
  );
  if (!parsed.ok) return null;
  const value = parsed.value;
  if (
    !isMapping(value) ||
    value.version !== 1 ||
    value.runtime !== "process" ||
    typeof value.repository !== "string" ||
    !isAbsolute(value.repository) ||
    typeof value.branch !== "string" ||
    value.branch === "" ||
    !Array.isArray(value.launches) ||
    value.launches.length === 0 ||
    !value.launches.every(
      (id) => typeof id === "string" && LAUNCH_ID.test(id),
    ) ||
    !Array.isArray(value.processes) ||
    (value.pending !== undefined &&
      (!Array.isArray(value.pending) ||
        !value.pending.every(
          (id) => typeof id === "string" && LAUNCH_ID.test(id),
        )))
  )
    return null;
  const processes = value.processes.map(decodeIdentity);
  if (processes.some((identity) => identity === null)) return null;
  return {
    version: 1,
    runtime: "process",
    repository: value.repository,
    branch: value.branch,
    launches: value.launches,
    ...(value.pending === undefined ? {} : { pending: value.pending }),
    processes: processes as ProcessIdentity[],
  };
}

/** Missing means unowned; unreadable or malformed never means unowned. */
export function readWorktreeOwner(
  admin: string,
): Outcome<ProcessWorktreeOwner | null> {
  const path = join(admin, PROCESS_WORKTREE_OWNER);
  try {
    if (!lstatSync(path).isFile())
      return failed(
        "owner-unreadable",
        `${path} is not a regular owner record`,
      );
    const owner = decodeWorktreeOwner(readFileSync(path, "utf8"));
    return owner === null
      ? failed("owner-unreadable", `${path} is malformed`)
      : ok(owner);
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? ok(null)
      : failed("owner-unreadable", `cannot read ${path}`, error);
  }
}

/** When the owner record was last written, in epoch milliseconds. */
export function worktreeOwnerWrittenMs(admin: string): Outcome<number> {
  return attempt(
    "owner-unreadable",
    "cannot stat the owner record",
    () => statSync(join(admin, PROCESS_WORKTREE_OWNER)).mtimeMs,
  );
}
