/**
 * Every root a checkout's content can appear in: the roots a clone declares,
 * the primary checkout, and the directories derived from it for the agent
 * tool and the process opener. A checkout is content, not machine policy,
 * wherever it sits, so verifier authorization excludes all of them.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { attempt } from "../../../../../plugin/shared/outcome.ts";
import type { Resource } from "../types.ts";
import { processWorktreeRoot } from "../../shared/process-worktree-owner.ts";

/** Where Claude Code's agent tool makes a worktree for each isolated subagent. */
const AGENT_TOOL_DIR = [".claude", "worktrees"] as const;

export interface CheckoutRoots {
  declared: string[];
  primary: string;
  agent: string;
  process: string;
}

/** A root as Git spells it: links resolved, and short names expanded on Windows. */
function canonicalRoot(root: string): string {
  try {
    return realpathSync.native(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return root;
    throw error;
  }
}

/** The roots of the primary checkout `primary`, its declared roots and its derived ones. */
export function checkoutRoots(
  primary: string,
  declared: readonly string[],
  repository: string,
): CheckoutRoots {
  return {
    declared: declared.map(canonicalRoot),
    primary: canonicalRoot(primary),
    agent: canonicalRoot(join(primary, ...AGENT_TOOL_DIR)),
    process: canonicalRoot(processWorktreeRoot(repository)),
  };
}

/** Every path a verifier may not resolve under: any root a checkout lives in. */
export function checkoutExclusions(
  roots: CheckoutRoots,
  worktrees: readonly string[],
): string[] {
  return [
    ...new Set([
      ...roots.declared,
      roots.primary,
      roots.agent,
      roots.process,
      ...worktrees.map(canonicalRoot),
    ]),
  ];
}

/** A descendant, excluding the root itself. */
export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/** The opt-in covers plain worktrees beneath the physical approved root. */
export function inactiveWorktree(
  resource: Resource,
  roots: readonly string[],
): boolean {
  if (
    roots.length === 0 ||
    !isMapping(resource.details) ||
    (resource.details.runtime !== undefined &&
      resource.details.runtime !== "none") ||
    resource.details.claim !== undefined
  )
    return false;
  const path = attempt("unreadable", "worktree path", () =>
    realpathSync.native(resource.id),
  );
  return (
    path.ok &&
    path.value === resource.id &&
    // The declared roots are lexical; the checkout's path is physical.
    roots.some((root) => within(path.value, canonicalRoot(root)))
  );
}
