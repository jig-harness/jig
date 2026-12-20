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
  const { state, effectKind, invocationId } = effect;
  if (state !== "escalated" || invocationId === null)
    throw new InvalidCommand(
      `this effect is ${state}, and only an escalated one waits for a decision`,
    );
  if (!applied && effectKind === "launch")
    throw new InvalidCommand(
      "a launch may have run: use --applied to say how its worker ended",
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
  return await operations.resolveEffect(
    applied
      ? { ...decided, decision: "applied", targetRef: text(input, "applied") }
      : {
          ...decided,
          decision: "absent",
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
        },
  );
}

export const effectCommands = { "resolve-effect": resolve };
