// Scope: what an administrator does on the server with an effect that nothing
// else settles: look at it, and record what became of it.
import type { IdentityContext } from "../identity/context.ts";
import { accepted } from "../identity/refusals.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type {
  AbsentDecision,
  DecidedEffect,
} from "../storage/operator-resolution.ts";
import { readMade } from "./forge-reading.ts";

/** The forge does not show what the administrator says was made. */
export class NotShown extends Error {}

export function effectAdministration({ hub, forge, now }: IdentityContext) {
  async function effect(reservationId: string) {
    const found = hub.describedEffect(reservationId);
    if (!found) throw new RequestRefusal("not-found");
    return found;
  }
  return {
    effect,
    async acknowledgeMergeContradiction(
      requestId: string,
      actor: string,
      checked: string,
    ) {
      const result = await hub.acknowledgeMergeContradiction(
        requestId,
        actor,
        checked,
      );
      // This merge waits for no administrator, or not yet.
      if (!result.ok && result.code === "effect-forbidden")
        throw new RequestRefusal(result.code);
      accepted(result);
      return { requestId, acknowledged: true };
    },
    escalatedEffects: () => Promise.all(hub.escalatedEffects().map(effect)),
    async resolveAbsent(decision: AbsentDecision) {
      accepted(
        await hub.resolveEffect({ ...decision, decision: "absent" as const }),
      );
      return await effect(decision.reservationId);
    },
    /** Look at the commit or the pull request `named`, and record it only when
     * it is what this effect was to make. */
    async resolveApplied(decision: DecidedEffect, named: string) {
      const { target } = await effect(decision.reservationId);
      if (!forge)
        throw new NotShown(
          "this Hub has no GitHub source to read the result from",
        );
      const reading = await readMade(forge, target, named, now());
      if (!reading)
        throw new NotShown(
          "GitHub did not show it: check the number, the Hub's access and GitHub itself",
        );
      const { observed, proof } = reading;
      const unfit = () =>
        new NotShown(
          `GitHub shows ${JSON.stringify(observed)}, which is not what this effect was to make`,
        );
      if (
        !proof ||
        (proof.kind === "git-push-applied" && proof.observedCommitSha !== named)
      )
        throw unfit();
      const result = await hub.resolveEffect({
        ...decision,
        decision: "applied",
        proof,
      });
      if (!result.ok && result.code === "reconciliation-proof-invalid")
        throw unfit();
      accepted(result);
      return { ...(await effect(decision.reservationId)), observed };
    },
  };
}
