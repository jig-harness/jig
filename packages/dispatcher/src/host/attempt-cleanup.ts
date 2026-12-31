import { existsSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import type { HostPorts } from "./attempt.ts";
import { removeTree } from "./dependencies.ts";
import { unpublishedFiles } from "./finished.ts";
import type { Grant, ReleaseReason } from "./hub.ts";
import { fewTimes, untilSettled } from "./lease.ts";
import { ProgramFailed } from "./process.ts";
import type { CleanupNote, Held, Offer, Slot } from "./slot.ts";
import { unreported } from "./usage.ts";
import { OUTPUT, offeredCheckout, type Workspace } from "./workspace.ts";
import {
  type CleanupIdentity,
  cleanupIdentity,
  hasUnknownEntries,
  hasUnsentOutput,
  safeCleanup,
  sameCleanupIdentity,
} from "./workspace-cleanup.ts";

type Leftover = Extract<Held, { phase: "cleanup" }>;

const isAttemptDirectory = (leaseId: string) => /^[a-f0-9]{32}$/.test(leaseId);

const closedLease = (code: string) =>
  code === "attempt-closed" || code === "lease-expired";

function remainsSafe(
  root: string,
  unpublished: string,
  expected: CleanupIdentity,
) {
  const identity = cleanupIdentity(root);
  return (
    !!identity &&
    sameCleanupIdentity(expected, identity) &&
    !hasUnsentOutput(root, unpublished) &&
    !hasUnknownEntries(root)
  );
}

function stageDirectory(original: string, stage: string) {
  const parent = dirname(stage);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (
    !cleanupIdentity(parent) ||
    (lstatSync(parent).mode & 0o077) !== 0 ||
    lstatSync(stage, { throwIfNoEntry: false })
  )
    throw new ProgramFailed("The local cleanup directory is unavailable");
  renameSync(original, stage);
}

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
  workspace: (held: Leftover, root: string) => Workspace,
  signal: AbortSignal,
) {
  let offset = 0;

  async function hasCandidate(held: Leftover, sinceAtMs: number) {
    const { workId } = held.grant;
    const { repo } = held.offer;
    const branch = branchOf(held);
    const answer = await hub.gcCandidates(repo, sinceAtMs, signal);
    return (
      answer.repo === repo &&
      answer.candidates.some(
        (candidate) =>
          candidate.workId === workId &&
          (branch === undefined || candidate.branch === branch) &&
          candidate.safeToPruneAfterAtMs >= sinceAtMs &&
          candidate.safeToPruneAfterAtMs <= answer.serverTimeMs,
      )
    );
  }

  async function releaseBoundary(slot: Slot, held: Leftover): Promise<number> {
    if (held.releasedAtMs !== undefined) return held.releasedAtMs;
    // The signed grant bounds the candidate query. The Hub still has to say
    // the attempt is safe to prune before anything is removed.
    if (held.waitForLapse) return held.grant.serverTimeMs;
    let releasedAtMs: number;
    try {
      releasedAtMs = await hub.release(
        held.grant,
        held.reason,
        held.retryAtMs,
        signal,
      );
    } catch (error) {
      if (!(error instanceof HubRefusal) || !closedLease(error.code))
        throw error;
      releasedAtMs = held.grant.serverTimeMs;
    }
    slot.write({ ...held, releasedAtMs });
    return releasedAtMs;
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

  const stillOurs = (held: Leftover) =>
    !signal.aborted &&
    held.grant.hostId === hub.hostId() &&
    !heldHere(held.grant) &&
    !outlives?.(held);

  function plan(held: Leftover) {
    const { grant, offer } = held;
    return {
      original: join(config.attempts, grant.leaseId),
      stage: join(config.attempts, ".cleanup", grant.leaseId),
      unpublished: join(config.unpublished, grant.leaseId),
      head: offeredCheckout(offer),
    };
  }

  type Paths = ReturnType<typeof plan>;

  async function retireMissing(
    held: Leftover,
    { original, unpublished, head }: Paths,
  ) {
    const absent = () =>
      stillOurs(held) &&
      !lstatSync(original, { throwIfNoEntry: false }) &&
      !hasUnsentOutput(original, unpublished);
    if (!stillOurs(held) || hasUnsentOutput(original, unpublished))
      return false;
    await workspace(held, original).removeRegistration(head, signal, absent);
    return stillOurs(held) && !hasUnsentOutput(original, unpublished);
  }

  async function clearStage(
    held: Leftover,
    paths: Paths,
    expected: CleanupIdentity,
  ) {
    const { stage, original, unpublished, head } = paths;
    const safe = () =>
      stillOurs(held) && remainsSafe(stage, unpublished, expected);
    if (!safe()) return false;
    const checkout = workspace(held, stage);
    if (cleanupIdentity(stage)?.workspace) {
      await checkout.repairMovedRegistration(original, head, signal, safe);
      const checked = await safeCleanup(
        config,
        held.offer,
        stage,
        unpublished,
        expected,
        signal,
      );
      if (checked === "keep" || checked === "gone" || !safe()) return false;
      await checkout.removeRegistration(head, signal, safe);
    } else if (expected.workspace && !(await retireMissing(held, paths))) {
      return false;
    }
    // Git was asynchronous. A renamed or newly written directory stays.
    if (!safe()) return false;
    removeTree(stage);
    return true;
  }

  function moveForSweep(
    slot: Slot,
    held: Leftover,
    paths: Paths,
    checked: CleanupIdentity,
  ) {
    const { original, stage, unpublished } = paths;
    if (!stillOurs(held) || !remainsSafe(original, unpublished, checked))
      return false;
    slot.write({ ...held, cleanup: { ...held.cleanup, identity: checked } });
    stageDirectory(original, stage);
    return true;
  }

  async function collect(slot: Slot) {
    const held = slot.read();
    if (held?.phase !== "cleanup") return;
    const { grant, cleanup } = held;
    const { workId, attempt, leaseId } = grant;
    if (
      !isAttemptDirectory(leaseId) ||
      !stillOurs(held) ||
      (cleanup.exitObserved !== true && !ledger?.launchEnded?.(workId, attempt))
    )
      return;
    const paths = plan(held);
    const staged = cleanupIdentity(paths.stage);
    const checked = staged
      ? (cleanup.identity ?? "keep")
      : await safeCleanup(
          config,
          held.offer,
          paths.original,
          paths.unpublished,
          cleanup.identity,
          signal,
        );
    if (checked === "keep" || !stillOurs(held)) return;
    const since = await releaseBoundary(slot, held);
    if (!stillOurs(held) || !(await hasCandidate(held, since))) return;
    if (
      checked !== "gone" &&
      !staged &&
      !moveForSweep(
        slot,
        held.waitForLapse ? held : { ...held, releasedAtMs: since },
        paths,
        checked,
      )
    )
      return;
    const removed =
      checked === "gone"
        ? await retireMissing(held, paths)
        : await clearStage(held, paths, checked);
    if (!removed) return;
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

/** Release and cleanup survive independently once the host ends its attempt. */
export function attemptRelease(
  ports: HostPorts,
  workspace: (offer: Offer, grant: Grant) => Pick<Workspace, "remove">,
  signal: AbortSignal,
) {
  const { config, hub, log, ledger, disk } = ports;
  const rootOf = ({ leaseId }: Grant) => join(config.attempts, leaseId);

  function cleanupOf(grant: Grant): CleanupIdentity | null | undefined {
    if (!isAttemptDirectory(grant.leaseId)) return null;
    try {
      return cleanupIdentity(rootOf(grant)) ?? null;
    } catch (error) {
      log("cleanup-identity-unavailable", {
        workId: grant.workId,
        reason: String(error),
      });
      // Keep the obligation. Once access returns, a verified registration
      // can establish the workspace's identity.
      return undefined;
    }
  }

  function cleanupNote(
    previous: Held | undefined,
    grant: Grant,
    exitObserved: boolean,
  ): CleanupNote | undefined {
    const saved = previous?.phase === "ending" ? previous.cleanup : undefined;
    const prepared =
      previous?.phase === "granted" || previous?.phase === "launched"
        ? previous.workspace
        : undefined;
    const identity = saved?.identity ?? prepared?.identity ?? cleanupOf(grant);
    if (identity === null && !saved && !prepared) return undefined;
    return { identity: identity ?? undefined, exitObserved };
  }

  function sawExit(previous: Held | undefined, { workId, attempt }: Grant) {
    if (previous?.phase === "ending" && previous.cleanup?.exitObserved === true)
      return true;
    if (
      previous?.phase === "granted" &&
      previous.workspace?.setupEnded === true
    )
      return true;
    return ledger?.launchEnded?.(workId, attempt) === true;
  }

  async function removeAtRelease(
    previous: Held | undefined,
    offer: Offer,
    grant: Grant,
    note: CleanupNote | undefined,
  ): Promise<CleanupNote | undefined> {
    if (previous?.phase === "ending" && previous.cleanup) return note;
    if (!note?.identity || !note.exitObserved) return note;
    // What the agent proposed is still in there.
    if (disk.unmoved.delete(grant.leaseId)) return note;
    try {
      await workspace(offer, grant).remove();
      return undefined;
    } catch (error) {
      log("cleanup-failed", {
        workId: grant.workId,
        attempt: grant.attempt,
        reason: String(error),
      });
      return note;
    }
  }

  /** Name what an agent left that no process publishes, for a person to find. */
  function sayLeft(grant: Grant) {
    const { workId, attempt, leaseId } = grant;
    const files = unpublishedFiles(config, leaseId);
    const output = join(rootOf(grant), OUTPUT);
    try {
      if (!isAttemptDirectory(leaseId)) return;
      if (!hasUnsentOutput(rootOf(grant), files)) return;
      log("files-kept", {
        workId,
        attempt,
        files: existsSync(files) ? files : output,
      });
    } catch (error) {
      // A disk that cannot be read keeps no lease.
      log("files-unread", { workId, attempt, reason: String(error) });
    }
  }

  async function returnLease(
    grant: Grant,
    reason: ReleaseReason,
    retryAtMs: number | undefined,
  ) {
    const { workId, attempt } = grant;
    let releasedAtMs: number | undefined;
    const isBack = await untilSettled(
      async () => {
        await ledger?.recover();
        releasedAtMs = await hub.release(grant, reason, retryAtMs);
      },
      signal,
      (code) => {
        log("release-refused", { workId, attempt, code });
        if (closedLease(code)) releasedAtMs = grant.serverTimeMs;
      },
    );
    if (isBack) log("released", { workId, attempt, reason });
    return releasedAtMs;
  }

  async function release(
    slot: Slot,
    offer: Offer,
    grant: Grant,
    reason: ReleaseReason,
    locallyEnded = true,
    namedRetryAtMs?: number,
  ) {
    const previous = slot.read();
    // The next process names the time that this one saved.
    const retryAtMs =
      namedRetryAtMs ??
      (previous?.phase === "ending" ? previous.retryAtMs : undefined);
    const note = cleanupNote(
      previous,
      grant,
      locallyEnded || sawExit(previous, grant),
    );
    const measured = unreported(previous, rootOf(grant), grant, reason);
    const isSaved = await disk.until(grant, () => {
      // A refused removal is retried before a slot write needs that space.
      ports.discardUnfinishedAnswer?.(grant);
      slot.write({
        phase: "ending",
        offer,
        grant,
        reason,
        retryAtMs,
        measured,
        cleanup: note,
      });
      ports.over?.(grant);
    });
    // The slot stays as it is, for the next process of this host.
    if (!isSaved) return;
    const isLeft = !locallyEnded || disk.unmoved.has(grant.leaseId);
    if (isLeft && reason !== "completed") sayLeft(grant);
    const cleanup = locallyEnded
      ? await removeAtRelease(previous, offer, grant, note)
      : note;
    const releasedAtMs = await returnLease(grant, reason, retryAtMs);
    if (measured)
      await untilSettled(
        fewTimes(async () => ports.measure?.(grant, measured)),
        signal,
        (code) =>
          log("usage-refused", {
            workId: grant.workId,
            attempt: grant.attempt,
            code,
          }),
      );
    await disk.until(grant, () =>
      cleanup
        ? slot.write({
            phase: "cleanup",
            offer,
            grant,
            reason,
            retryAtMs,
            cleanup,
            releasedAtMs,
          })
        : slot.clear(),
    );
  }

  /** Let the lease of an unstarted attempt lapse. The decision is on disk when
   * this returns, so a dispatcher killed later sends no release. What it returns
   * removes the workspace; one that stays is a cleanup obligation. */
  function leaveToLapse(slot: Slot, offer: Offer, grant: Grant) {
    const previous = slot.read();
    const cleanup = cleanupNote(previous, grant, true);
    ports.discardUnfinishedAnswer?.(grant);
    if (cleanup)
      slot.write({
        phase: "cleanup",
        offer,
        grant,
        reason: "refused-before-launch",
        cleanup,
        waitForLapse: true,
      });
    else slot.clear();
    return async () => {
      await disk.until(grant, () => ports.over?.(grant));
      const found = cleanupOf(grant);
      const isUnchanged =
        !!cleanup?.identity &&
        !!found &&
        sameCleanupIdentity(cleanup.identity, found);
      const left = isUnchanged
        ? await removeAtRelease(previous, offer, grant, cleanup)
        : cleanup;
      if (!left) await disk.until(grant, () => slot.clear());
      log("left-to-lapse", { workId: grant.workId, attempt: grant.attempt });
    };
  }

  return { release, cleanupOf, leaveToLapse };
}
