import { join } from "node:path";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import type { HostPorts } from "./attempt.ts";
import type { Grant } from "./hub.ts";
import type { Held, Slot } from "./slot.ts";
import {
  cleanupIdentity,
  hasUnknownEntries,
  hasUnsentOutput,
  safeCleanup,
  sameCleanupIdentity,
} from "./workspace-cleanup.ts";

type Leftover = Extract<Held, { phase: "cleanup" }>;

export const isAttemptDirectory = (leaseId: string) =>
  /^[a-f0-9]{32}$/.test(leaseId);

function branchOf({ offer: { target }, grant }: Leftover): string | undefined {
  switch (target.targetKind) {
    case "pickup":
      return attemptBranch(grant.workId, grant.attempt);
    case "pr-branch":
      return target.branch;
    case "followup":
      // Its checkout is the merged commit on the opening base. The Hub
      // identifies the pull request by work ID and names its head branch.
      return undefined;
  }
}

/** Collect on this host alone; the slot records the completed release and
 * the Hub only advises whether this work may be collected now. */
export function attemptCleanup(
  { config, slots, hub, ledger, log, outlives }: HostPorts,
  remove: (held: Leftover, hasWorkspace: boolean) => Promise<void>,
  signal: AbortSignal,
) {
  let offset = 0;

  async function hasCandidate(held: Leftover) {
    const { workId } = held.grant;
    const { repo } = held.offer;
    const branch = branchOf(held);
    const answer = await hub.gcCandidates(repo, held.releasedAtMs, signal);
    return (
      answer.repo === repo &&
      answer.candidates.some(
        (candidate) =>
          candidate.workId === workId &&
          (branch === undefined || candidate.branch === branch) &&
          candidate.safeToPruneAfterAtMs >= held.releasedAtMs &&
          candidate.safeToPruneAfterAtMs <= answer.serverTimeMs,
      )
    );
  }

  function heldHere({ leaseId, workId }: Grant) {
    return slots.held().some((slot) => {
      const current = slot.read();
      if (!current || current.phase === "cleanup") return false;
      return current.phase === "claiming"
        ? current.claim.workId === workId
        : current.grant.leaseId === leaseId;
    });
  }

  async function collect(slot: Slot) {
    const held = slot.read();
    if (held?.phase !== "cleanup") return;
    const { grant, offer, cleanup } = held;
    const { workId, attempt, leaseId, hostId } = grant;
    if (
      !isAttemptDirectory(leaseId) ||
      hostId !== hub.hostId() ||
      heldHere(grant) ||
      outlives?.(held) ||
      (cleanup.exitObserved !== true && !ledger?.launchEnded?.(workId, attempt))
    )
      return;
    const root = join(config.attempts, leaseId);
    const unpublished = join(config.unpublished, leaseId);
    const checked = await safeCleanup(
      config,
      offer,
      root,
      unpublished,
      cleanup.identity,
      signal,
    );
    if (checked === "gone") {
      slot.clear();
      return;
    }
    if (checked === "keep" || signal.aborted || !(await hasCandidate(held)))
      return;
    const current = cleanupIdentity(root);
    if (
      !current ||
      !sameCleanupIdentity(checked, current) ||
      hasUnsentOutput(root, unpublished) ||
      hasUnknownEntries(root) ||
      signal.aborted ||
      hostId !== hub.hostId() ||
      heldHere(grant) ||
      outlives?.(held)
    )
      return;
    await remove(held, !!current.workspace);
    log("cleanup-removed", { workId, attempt });
    slot.clear();
  }

  return async () => {
    const waiting = slots.cleanup();
    if (!waiting.length) return;
    // A held or inaccessible directory must not starve the others.
    for (
      let checked = 0;
      checked < Math.min(waiting.length, 8) && !signal.aborted;
      checked++
    ) {
      const index = offset % waiting.length;
      offset = index + 1;
      const slot = waiting[index];
      if (!slot) continue;
      try {
        await collect(slot);
      } catch (error) {
        if (!signal.aborted)
          log("cleanup-retry-failed", { reason: String(error) });
      }
    }
  };
}
