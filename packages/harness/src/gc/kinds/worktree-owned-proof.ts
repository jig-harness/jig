/** Git proof bound to the checkout identity that a coordinated removal will use. */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { errnoCode, swallow } from "../../../../../plugin/shared/errors.ts";
import { processWorktreeIdle } from "../process-worktrees.ts";
import type { Proof, Resource } from "../types.ts";
import { goneProof } from "../vanished.ts";
import { localWorktreeVeto } from "./worktree-evidence.ts";
import { onDisk } from "./worktree-guard.ts";
import {
  ignoredContentOf,
  orcaLiveness,
  runtimeWorktreeProof,
  trackedState,
  unchangedSinceProof,
  worktreeIdentity,
  worktreeProof,
  type WorktreeIdentity,
  type WorktreePolicy,
} from "./worktree-proof.ts";

/** Report local work during launch grace without running verifiers or granting collection. */
async function startingCheckoutReason(
  path: string,
  identity: WorktreeIdentity,
  policy: WorktreePolicy,
  reason: string,
): Promise<string> {
  const tracked = await trackedState(path, identity.admin);
  const ignored = await ignoredContentOf(
    path,
    { regenerablePaths: policy.regenerablePaths },
    true,
  );
  // Only observations that succeeded can add to the existing launch hold.
  const veto = localWorktreeVeto({
    dirty: tracked.ok && tracked.value.dirty,
    hiddenIndexChanges: tracked.ok && tracked.value.hiddenIndexChanges,
    operation: tracked.ok ? tracked.value.operation : null,
    ignoredContent: ignored.ok
      ? ignored.value
      : { rebuildable: [], setAside: [], other: [] },
  });
  return veto === null
    ? reason
    : `${reason}. Local evidence shows ${veto.reason}`;
}

export async function ownedCheckoutProof(
  path: string,
  repository: string,
  policy: WorktreePolicy,
  idleDays: number,
  agentTool: boolean,
  processOwned: boolean,
  inactive: boolean,
): Promise<Outcome<{ proof: Proof; identity: WorktreeIdentity | null }>> {
  const seen =
    agentTool || processOwned || inactive
      ? await worktreeIdentity(path)
      : ok(null);
  if (!seen.ok) return seen;
  if (processOwned) {
    if (seen.value === null)
      return failed(
        "identity-missing",
        "the process owner has no checkout identity",
      );
    const idle = await processWorktreeIdle(repository, seen.value);
    if (!idle.ok && idle.failure.code === "owner-starting")
      return failed(
        idle.failure.code,
        await startingCheckoutReason(
          path,
          seen.value,
          policy,
          idle.failure.reason,
        ),
      );
    if (!idle.ok) return idle;
  }
  const result = await worktreeProof(
    path,
    policy,
    idleDays,
    false,
    agentTool,
    processOwned,
    inactive,
  );
  if (!result.ok) return result;
  if (seen.value === null || result.value.state !== "dead")
    return ok({ proof: result.value, identity: null });
  const same = await unchangedSinceProof(path, seen.value);
  return same.ok ? ok({ proof: result.value, identity: seen.value }) : same;
}

/** Proof for a checkout Orca manages: the identity is read before the proof, so its own reads run inside it. */
export async function managedCheckoutProof(
  path: string,
  policy: WorktreePolicy,
  idleDays: number,
  orca: string,
): Promise<Outcome<{ proof: Proof; identity: WorktreeIdentity | null }>> {
  const seen = await worktreeIdentity(path);
  if (!seen.ok) return seen;
  const proof = await runtimeWorktreeProof(path, policy, idleDays, { orca });
  if (!proof.ok) return proof;
  if (proof.value.state !== "dead")
    return ok({ proof: proof.value, identity: null });
  const same = await unchangedSinceProof(path, seen.value);
  return same.ok ? ok({ proof: proof.value, identity: seen.value }) : same;
}

/**
 * The proof of a process-owned checkout Orca also lists (`dualListed`), once the process
 * owner's evidence and Git have judged it dead: Orca's registry must agree,
 * with no agent at work and no live terminal in it. Neither runtime's evidence
 * stands in for the other's, so a registry that cannot be read keeps the
 * checkout as unverified, naming Orca, and a proof that was not dead is left
 * as it is.
 */
export async function withOrcaEvidence(
  path: string,
  orca: string | undefined,
  dualListed: boolean,
  proved: { proof: Proof; identity: WorktreeIdentity | null },
): Promise<{ proof: Proof; identity: WorktreeIdentity | null }> {
  if (orca === undefined || !dualListed || proved.proof.state !== "dead")
    return proved;
  const registry = await orcaLiveness(orca, path, true);
  if (registry !== null) return { proof: registry, identity: null };
  return {
    proof: {
      ...proved.proof,
      reason: `${proved.proof.reason}; Orca also lists it, and its registry shows no agent or live terminal in it`,
    },
    identity: proved.identity,
  };
}

/**
 * `prove` for resources whose id is a worktree's path, answering `gone` when
 * that path is deleted before or during the proof, whatever the proof then
 * said, or when it threw a missing-path error. Any other error the proof
 * throws is its own failure and is thrown, deleted path or not. A resource
 * `early` settles needs no worktree on the disk.
 */
export function whileOnDisk(
  early: (resource: Resource) => Proof | Promise<Proof> | null,
  prove: (resource: Resource) => Promise<Proof>,
): (resource: Resource) => Promise<Proof> {
  const gone = goneProof("worktree root");
  return async (resource) => {
    const settled = early(resource);
    if (settled !== null) return settled;
    if (!onDisk(resource.id)) return gone;
    try {
      const proof = await prove(resource);
      return onDisk(resource.id) ? proof : gone;
    } catch (error) {
      if (errnoCode(error) !== "ENOENT" || onDisk(resource.id)) throw error;
      swallow(error, "the worktree was deleted during its proof");
      return gone;
    }
  };
}
