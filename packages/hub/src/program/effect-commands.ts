// Scope: the administrator's command about an effect that nothing else settles,
// as the administration socket runs it: list them, show one, and record what
// the administrator verified of it. It never makes the effect.
import type { Administration } from "../identity/index.ts";
import { type Input, InvalidCommand, text } from "./administration-input.ts";

const MAX_WORDS = 512;

function words(input: Input, field: string, what: string): string {
  const value = input[field];
  if (typeof value !== "string" || !value.trim() || value.length > MAX_WORDS)
    throw new InvalidCommand(
      `--${field} must say ${what}, in at most ${MAX_WORDS} characters`,
    );
  return value;
}

async function resolve(operations: Administration, input: Input) {
  if (input.reservationId === undefined)
    return await operations.escalatedEffects();
  const reservationId = text(input, "reservationId");
  const effect = await operations.effect(reservationId);
  const applied = input.applied !== undefined;
  if (!applied && input.notApplied !== true) return effect;
  if (applied && input.notApplied === true)
    throw new InvalidCommand("an effect is either applied or not applied");
  const { state, effectKind, invocationId, hostRevoked } = effect;
  if (state !== "escalated")
    throw new InvalidCommand(
      `this effect is ${state}, and only an escalated one waits for a decision`,
    );
  if (effectKind === "launch" && !hostRevoked)
    throw new InvalidCommand(
      "only its host can prove that a launch ended: restart the dispatcher's service there, or the host's machine if the launch stays held, and the dispatcher settles it. If the host never returns, revoke it first",
    );
  if (applied && (effectKind === "launch" || invocationId === null))
    throw new InvalidCommand(
      invocationId === null
        ? "the Hub never let the host begin this effect, so it can only be not applied"
        : "a launch is no write: once nothing of it runs any more, record it as not applied",
    );
  const decided = {
    reservationId,
    invocationId,
    operatorId: text(input, "actor"),
    externalCheckSummary: words(
      input,
      "checked",
      "what you looked at and what it showed",
    ),
  };
  if (applied)
    return await operations.resolveApplied(decided, text(input, "applied"));
  return await operations.resolveAbsent({
    ...decided,
    senderExclusionProof: words(
      input,
      "sender",
      "why nothing can still send it",
    ),
    destinationExclusionProof: words(
      input,
      "destination",
      "why it can no longer arrive",
    ),
  });
}

async function acknowledgeContradiction(
  operations: Administration,
  input: Input,
) {
  if (input.applied !== undefined || input.notApplied === true)
    throw new InvalidCommand(
      "A merge contradiction has its own acknowledgment",
    );
  return await operations.acknowledgeMergeContradiction(
    text(input, "reservationId"),
    text(input, "actor"),
    words(input, "checked", "the result you verified on GitHub"),
  );
}
export const effectCommands = {
  "resolve-effect": (operations: Administration, input: Input) =>
    input.mergeContradiction === true
      ? acknowledgeContradiction(operations, input)
      : resolve(operations, input),
};
