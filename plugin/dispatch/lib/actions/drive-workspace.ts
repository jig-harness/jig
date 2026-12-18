/**
 * The workspace a drive launch runs in: an existing one proven to belong to
 * the pull request (the tree a stop left work in, the stopped driver's
 * original tree, or the one workspace joined to the pull request on its head
 * branch), or one the runtime opens. A failed proof never runs anything in the
 * tree it could not prove.
 */
import {
  openWithinBudget,
  type ApplyState,
  outOfTime,
  timeLeftMs,
} from "./launch.ts";
import type { Opened } from "./launch.ts";
import { originalTree } from "./rearm-worktree.ts";
import { workspaceOfTree } from "../stall-tree.ts";
import type { Dispatched, SessionsReport, Workspace } from "../runtime/port.ts";
import type { RepoTarget } from "../types.ts";
import { failureText } from "../../../shared/failure-text.ts";

/** Only a recorded head permits the runtime to recover a superseded checkout. */
export async function unproven(
  state: ApplyState,
  repo: RepoTarget,
  workspace: { id: string; path: string },
  pr: number,
  head: string,
  previous?: readonly string[],
): Promise<{ why: string; structural: boolean } | null> {
  const late = outOfTime(state);
  if (late !== null) return { why: late, structural: false };
  let why: string | null;
  try {
    why = await state.runtime.verifyWorkspace(
      repo,
      workspace,
      { pr, head, ...(previous ? { previous } : {}) },
      timeLeftMs(state) ?? undefined,
    );
  } catch (error) {
    return { why: failureText(error), structural: false };
  }
  if (why === null) return null;
  // A failed forge or Git proof establishes no checkout mismatch. Only a
  // completed clone or ancestry comparison may age a rearm toward retirement.
  const structural =
    why.includes(" belongs to the clone at ") ||
    why.includes(" neither the pull request head ") ||
    why.includes("origin does not point at the head repository ");
  return {
    why: `the workspace ${workspace.path} is not proven to be PR #${pr}'s checkout, so nothing runs in it and its work stays as it is: ${why}`,
    structural,
  };
}

/** An existing workspace the launch runs in once it is proven, or its refusal. */
async function provenWorkspace(
  state: ApplyState,
  repo: RepoTarget,
  pr: number,
  head: string,
  found: { id: string; path: string },
  recovery?: readonly string[] | string,
): Promise<Opened> {
  const workspace = { id: found.id, path: found.path };
  const proof = await unproven(
    state,
    repo,
    workspace,
    pr,
    head,
    typeof recovery === "string" ? undefined : recovery,
  );
  if (proof === null) return { workspace };
  return {
    refused:
      typeof recovery === "string" ? `${proof.why}; ${recovery}` : proof.why,
    structural: proof.structural,
  };
}

/** A stall or a deadline that left work runs where the work is, or not at all: a fresh tree would not carry it. */
function workTree(
  state: ApplyState,
  repo: RepoTarget,
  pr: number,
  head: string,
  sessions: SessionsReport,
  tree: string,
): Promise<Opened> {
  const own = sessions.ok
    ? workspaceOfTree(sessions.workspaces, tree)
    : undefined;
  return own === undefined
    ? Promise.resolve({
        refused: `the stop left work in its tree (${tree}), which no open workspace holds now; a fresh tree would not carry it`,
      })
    : provenWorkspace(state, repo, pr, head, own);
}

/**
 * The workspace a drive launch runs in: an existing one (the tree a stop left
 * work in, the stopped driver's original tree, or the one workspace joined to
 * the pull request on its head branch), proven before it is used, or one the
 * runtime opens.
 */
export async function workspaceFor(
  state: ApplyState,
  repo: RepoTarget,
  pr: number,
  head: string,
  sessions: SessionsReport,
  named: Dispatched,
  tree: string | undefined,
  originalActor: string | null,
  originalClone: string,
  verify = true,
  previous?: readonly string[],
  previousActor?: string,
): Promise<Opened & { missingOriginal?: true }> {
  if (tree !== undefined && originalActor === null)
    return workTree(state, repo, pr, head, sessions, tree);
  const candidates = sessions.ok
    ? sessions.workspaces.filter(
        (w) =>
          w.prs.includes(pr) && (originalActor !== null || w.branch === head),
      )
    : [];
  const verified = await Promise.all(
    candidates.map((w) =>
      originalActor === null
        ? Promise.resolve(null)
        : originalTree(w.path, originalActor, originalClone),
    ),
  );
  const matched = candidates.filter((_, i) => verified[i] === null);
  const mismatched = verified.filter((v) => v !== null);
  const held = matched[0];
  if (matched.length === 1 && held !== undefined) {
    if (!verify) return { workspace: held };
    const recovery = await recoveryProof(
      held,
      previous,
      previousActor,
      originalActor,
      originalClone,
    );
    return provenWorkspace(state, repo, pr, head, held, recovery);
  }
  if (originalActor !== null)
    return {
      ...(sessions.ok && originalGone(candidates.length, mismatched)
        ? { missingOriginal: true }
        : {}),
      waits: `recovery requires exactly one existing tree linked to the pull request and matching the stopped driver's actor and clone; no replacement workspace is opened${mismatched.length === 0 ? "" : `: ${mismatched.map((v) => v.why).join("; ")}`}`,
    };
  return openWithinBudget(state, repo, { pr, head, dispatched: named });
}

/** Whether no listed workspace could be the stopped driver's tree: none is linked, or every one is proven another. */
function originalGone(
  candidates: number,
  mismatched: { proven: boolean }[],
): boolean {
  return (
    candidates === 0 ||
    (mismatched.length === candidates && mismatched.every((v) => v.proven))
  );
}

/** The explicit re-arm has already checked identity. A joined workspace needs the same proof before it can move. */
async function recoveryProof(
  held: Workspace,
  previous: readonly string[] | undefined,
  previousActor: string | undefined,
  originalActor: string | null,
  originalClone: string,
): Promise<readonly string[] | string | undefined> {
  if (!previous || !previousActor) return undefined;
  if (held.agents.length || held.unverifiableTerminals)
    return "a session or an unverifiable terminal may still hold the tree";
  if (originalActor !== null)
    return originalActor === previousActor
      ? previous
      : "the original actor changed";
  const mismatch = await originalTree(held.path, previousActor, originalClone);
  return mismatch?.why ?? previous;
}
