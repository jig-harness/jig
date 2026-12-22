// Scope: the checks that depend on bytes on disk at launch: the installed
// tools and plugins and the prepared checkout. The scan runs cancellably
// through bounded non-blocking reads, captures the identity of everything it
// verified, and returns a handoff that revalidates that identity, and the
// selected tool and plugin, synchronously immediately before the agent starts.
import { type CheckedOut, checkoutRules, verifyCheckout } from "./checkout.ts";
import { type Installed, managedProblem, toolSetDrift } from "./installed.ts";
import type { Prepared } from "./prepare.ts";
import type { Order } from "./protocol.ts";
import { ok, type Outcome } from "./refusal.ts";
import { type Checkpoint, checkPoint, endingOf } from "./time.ts";
import type { Ending } from "./watch.ts";

/** A verified launch whose inputs can be revalidated synchronously at handoff. */
export interface VerifiedLaunch {
  /** Why the verified set no longer stands, or the ending that stopped it. */
  confirm(checkpoint?: Checkpoint): Ending | undefined;
  /** A digest of what the checkout accepted below the installed dependency directories. */
  readonly dependencies: string;
  /** The git directories, the commit and the branch that were verified. */
  readonly binding: CheckedOut;
}

/**
 * Why the installed set and prepared checkout are not what the order needs,
 * or the verified launch whose handoff rechecks them right before it starts.
 */
export async function verifyLaunch(
  order: Order,
  prepared: Prepared,
  installed: Installed,
  checkpoint?: Checkpoint,
): Promise<Outcome<VerifiedLaunch> | Ending> {
  try {
    checkPoint(checkpoint);
    const installedDrift = managedProblem(installed, checkpoint);
    if (installedDrift !== undefined) return installedDrift;
    checkPoint(checkpoint);
    const checkout = await verifyCheckout(
      prepared.workspace,
      order,
      prepared.snapshot,
      checkoutRules(installed.record),
      checkpoint,
    );
    if (!("ok" in checkout) || !checkout.ok) return checkout;
    const { manifest } = installed;
    const { tool } = prepared;
    return ok({
      dependencies: checkout.value.dependencies,
      binding: checkout.value.binding,
      confirm: (at?: Checkpoint): Ending | undefined => {
        try {
          checkPoint(at);
          const drift = toolSetDrift(manifest, tool, at);
          if (drift !== undefined) return drift;
          return checkout.value.confirm(at);
        } catch (error) {
          return endingOf(error);
        }
      },
    });
  } catch (error) {
    return endingOf(error);
  }
}
