// Scope: whether a host's packages may take work or write now, beside this
// Hub's own. Each claim, renewal and protected write asks again, so a revocation
// or a changed combination counts from the next request on. It reads only this
// database: without a rollout there is no row, and the answer is yes.
import { packagesOf, revokedBy, testedAt } from "@jig/protocol/rolling-upgrade";
import type { Queries } from "./connection.ts";
import {
  readHandover,
  readInventory,
  readRevocations,
  readState,
  readTransition,
  runningSet,
} from "./rollout-rows.ts";

export type CombinationProblem =
  /** A signed revocation names one of the packages. */
  | "revoked"
  /** During a rollout, this process has not said what it runs. */
  | "unreported"
  /** No step of the transition was tested with these packages. */
  | "unlisted"
  /** The transition ended, so nothing starts that may outlast it. */
  | "expired"
  /** This Hub is about to be replaced. */
  | "handover";

interface Asked {
  readonly hostId: string;
  readonly boot: string;
  readonly nowMs: number;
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
  const components = set ? packagesOf(set) : [hubDigest];
  if (revokedBy(readRevocations(db), { components })) return "revoked";
  const transition = readTransition(db, transitionId);
  if (!transition) return undefined;
  if (!set) return "unreported";
  if (!testedAt(transition, set).length) return "unlisted";
  if (act === "continue") return undefined;
  if (transition.expiresAtMs <= host.nowMs) return "expired";
  const handover = readHandover(db);
  return handover && handover.expiresAtMs > host.nowMs ? "handover" : undefined;
}
