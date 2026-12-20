// Scope: what an administrator does on the server with an effect that nothing
// else settles: look at it, and record what became of it.
import type { IdentityContext } from "../identity/context.ts";
import { accepted } from "../identity/refusals.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { OperatorDecision } from "../storage/operator-resolution.ts";

export function effectAdministration({ hub }: IdentityContext) {
  async function effect(reservationId: string) {
    const found = hub.describedEffect(reservationId);
    if (!found) throw new RequestRefusal("not-found");
    return found;
  }
  return {
    effect,
    escalatedEffects: () => Promise.all(hub.escalatedEffects().map(effect)),
    async resolveEffect(decision: OperatorDecision) {
      accepted(await hub.resolveEffect(decision));
      return await effect(decision.reservationId);
    },
  };
}
