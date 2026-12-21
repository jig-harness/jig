// Scope: whether a host's packages may take work or write now, beside this
// Hub's own. Each claim, renewal and protected write asks again, so a revocation
// or a changed combination counts from the next request on. It reads only this
// database: without a rollout there is no row, and the answer is yes.
import {
  packagesOf,
  type Revocation,
  revokedBy,
  type RunningSet,
  testedAt,
  type Transition,
} from "@jig/protocol/rolling-upgrade";
import type { Queries } from "./connection.ts";
import {
  pendingHandover,
  readInventory,
  readManifest,
  readRevocations,
  readState,
  readSwitches,
  readTransition,
  releasesOf,
  runningSet,
} from "./rollout-rows.ts";

export type CombinationProblem =
  /** A signed revocation names a package, its release or the transition. */
  | "revoked"
  /** During a rollout, this process has not said what it runs. */
  | "unreported"
  /** No step of the transition was tested with these packages. */
  | "unlisted"
  /** The transition ended, or the last check of the revocations is too old. */
  | "expired"
  /** This host may be installing other packages right now. */
  | "switching"
  /** This Hub is about to be replaced. */
  | "handover";

interface Asked {
  readonly hostId: string;
  readonly boot: string;
  readonly nowMs: number;
}

/** Whether this one release lists everything that runs. */
function isWholeRelease(db: Queries, digest: string, set: RunningSet): boolean {
  const listed = readManifest(db, digest)?.components.map((c) => c.digest);
  return Boolean(
    listed && packagesOf(set).every((each) => listed.includes(each)),
  );
}

/** Whether a revocation withdraws what runs here: one of its packages, or the
 * release or transition that it rests on. All of one release rests on that
 * release alone. A mixture rests on the transition and both its releases. */
export function isWithdrawn(
  db: Queries,
  revocations: readonly Revocation[],
  transition: Transition | undefined,
  set: RunningSet,
): boolean {
  if (revokedBy(revocations, { components: packagesOf(set) })) return true;
  if (!transition)
    return revocations
      .flatMap(({ manifestDigests }) => manifestDigests)
      .some((digest) => isWholeRelease(db, digest, set));
  const { transitionId, sourceManifestDigest, targetManifestDigest } =
    transition;
  const releases = [sourceManifestDigest, targetManifestDigest];
  const revoked = revokedBy(revocations, {
    transitions: [transitionId],
    manifests: releases,
  });
  return (
    revoked !== undefined &&
    !releases.some(
      (digest) =>
        !revokedBy(revocations, { manifests: [digest] }) &&
        isWholeRelease(db, digest, set),
    )
  );
}

/** Whether a dispatcher that names nothing but itself may not come back: it is
 * revoked, or each release that lists it is. */
export function isDispatcherWithdrawn(db: Queries, digest: string): boolean {
  const revocations = readRevocations(db);
  if (!revocations.length) return false;
  if (revokedBy(revocations, { components: [digest] })) return true;
  const releases = releasesOf(db, digest);
  return (
    releases.length > 0 &&
    releases.every((each) => revokedBy(revocations, { manifests: [each] }))
  );
}

/** What holds up new work while a host or the Hub changes its packages. */
function moving(
  db: Queries,
  { hostId, nowMs }: Asked,
): CombinationProblem | undefined {
  // The host held no work when it was permitted, and must still hold none.
  const mayInstall = readSwitches(db, "open").some(
    (s) =>
      s.hostId === hostId && s.status === "permitted" && s.expiresAtMs > nowMs,
  );
  if (mayInstall) return "switching";
  return pendingHandover(db, nowMs) ? "handover" : undefined;
}

/** `start` asks for new work; `continue` for what already runs. */
export function combinationProblem(
  db: Queries,
  host: Asked,
  act: "start" | "continue",
): CombinationProblem | undefined {
  const state = readState(db);
  if (!state) return undefined;
  const { hubDigest, transitionId } = state;
  const inventory = readInventory(db, host);
  const set = inventory && runningSet(inventory.installed, hubDigest);
  const revocations = readRevocations(db);
  const transition = readTransition(db, transitionId);
  if (
    set
      ? isWithdrawn(db, revocations, transition, set)
      : revokedBy(revocations, { components: [hubDigest] })
  )
    return "revoked";
  if (!transition) return undefined;
  if (!set) return "unreported";
  if (!testedAt(transition, set).length) return "unlisted";
  const { sourceManifestDigest, targetManifestDigest, expiresAtMs } =
    transition;
  const isOver =
    Math.min(expiresAtMs, state.revocationsDueMs ?? 0) <= host.nowMs;
  // Only the transition lets the two releases work together.
  if (act === "continue")
    return isOver &&
      !isWholeRelease(db, sourceManifestDigest, set) &&
      !isWholeRelease(db, targetManifestDigest, set)
      ? "expired"
      : undefined;
  return isOver ? "expired" : moving(db, host);
}
