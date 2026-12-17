import { isRecord } from "../../lib/record.ts";
import type { SemanticViolation } from "./hub-protocol-semantics.ts";

function checkUnique(
  rows: unknown,
  fields: string[],
  rule: string,
  out: SemanticViolation[],
): void {
  if (!Array.isArray(rows)) return;
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const key = JSON.stringify(fields.map((field) => row[field]));
    if (seen.has(key)) {
      out.push({ rule, message: `Duplicate identity (${fields.join(", ")})` });
      return;
    }
    seen.add(key);
  }
}

function matchesCurrentState(events: unknown, state: unknown): boolean {
  if (!Array.isArray(events)) return false;
  const transitions = events
    .filter((event) => isRecord(event) && event.eventKind === "workflow")
    .sort((a, b) => a.occurredAtMs - b.occurredAtMs);
  const times = new Set(transitions.map((event) => event.occurredAtMs));
  return (
    times.size === transitions.length && transitions.at(-1)?.state === state
  );
}

function checkSourceObservation(
  kind: unknown,
  observation: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind === "tracker.observed" && isRecord(observation.deliveryHistory)) {
    const history = observation.deliveryHistory;
    if (
      history.coverage === "complete" &&
      !matchesCurrentState(history.events, observation.state)
    ) {
      out.push({
        rule: "delivery-history-gap",
        message: "Complete history must establish the current workflow state",
      });
    }
    checkUnique(history.events, ["eventId"], "delivery-event-identity", out);
  }
  if (
    kind === "forge.observed" &&
    observation.landed !== undefined &&
    observation.state !== "merged"
  ) {
    out.push({
      rule: "delivery-merge-state",
      message: "Only merged pulls have a landed range",
    });
  }
}

function checkRun(
  run: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (run.runId !== undefined && run.runId === run.parentRunId) {
    out.push({
      rule: "run-evidence-parent",
      message: "A run cannot be its own parent",
    });
  }
  if (run.charges !== undefined && run.billingClass !== "metered") {
    out.push({
      rule: "run-evidence-billing",
      message: "Only metered runs carry provider charges",
    });
  }
  checkUnique(
    run.charges,
    ["provider", "accountId", "chargeId"],
    "run-evidence-charge",
    out,
  );
  checkUnique(
    run.verification,
    ["checkId", "attempt"],
    "run-evidence-check",
    out,
  );
}

export function checkDeliveryEvidence(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (Array.isArray(payload.observations)) {
    for (const observation of payload.observations) {
      if (isRecord(observation)) checkSourceObservation(kind, observation, out);
    }
  }
  if (kind === "work.result" && isRecord(payload.runEvidence))
    checkRun(payload.runEvidence, out);
}
