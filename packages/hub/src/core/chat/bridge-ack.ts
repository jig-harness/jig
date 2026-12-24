// Scope: two-phase Slack Socket Mode acknowledgement helper for `bridge.ts`.
// Persists durable ack intent (`unacked -> acking`) before sending the Slack
// ack frame. Recovery requires durable confirmation after the send. Revert to
// `unacked` when the ack was definitely not sent.
import type { HubClock, startDeadline } from "../clock.ts";
import { type Outcome, failed, ok } from "../outcome.ts";
import type {
  BridgeActionOutcome,
  BridgeFailureCode,
  BridgeFailureEvidence,
  ChatInteractionJournal,
  SlackInteractionEnvelope,
  SlackInteractionResponder,
} from "./bridge-types.ts";

export type BridgeDiagnostic = (event: {
  readonly phase: "ack" | "journal" | "reply" | "membership" | "retention";
  readonly code: string;
}) => void;

export function reportBridgeDiagnostic(
  report: BridgeDiagnostic | undefined,
  phase: "ack" | "journal" | "reply" | "membership" | "retention",
  code: string,
): void {
  try {
    report?.({ phase, code });
  } catch {
    // Diagnostics never alter authorization or receipt outcomes.
  }
}

export function safeBridgeErrorCode(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z0-9_.-]{1,64}$/.test(error.name)) {
    return error.name;
  }
  return "unexpected-error";
}

export async function acknowledgeJournalPhase(
  journal: ChatInteractionJournal,
  workspaceId: string,
  interactionId: string,
  clock: HubClock,
  phase: "confirm" | "cancel",
  signal: AbortSignal,
  onDiagnostic: BridgeDiagnostic | undefined,
): Promise<void> {
  const marked = await journal.acknowledge(
    {
      workspaceId,
      interactionId,
      acknowledgedAtMs: clock.wallMs(),
      phase,
    },
    signal,
  );
  if (!marked.ok) {
    reportBridgeDiagnostic(
      onDiagnostic,
      "journal",
      phase === "confirm" ? "ack-persist-failed" : "ack-cancel-failed",
    );
  }
}

async function sendAckSafely(
  responder: SlackInteractionResponder,
  envelopeId: string,
  ackSignal: AbortSignal,
  onDiagnostic: BridgeDiagnostic | undefined,
): Promise<"sent" | "not-sent" | "unknown"> {
  try {
    const sent = await responder.ack(envelopeId, ackSignal);
    if (sent === false) {
      reportBridgeDiagnostic(onDiagnostic, "ack", "ack-not-sent");
      return "not-sent";
    }
    return "sent";
  } catch (error) {
    reportBridgeDiagnostic(onDiagnostic, "ack", safeBridgeErrorCode(error));
    return "unknown";
  }
}

export async function sendAckWithIntent(input: {
  readonly journal: ChatInteractionJournal;
  readonly workspaceId: string;
  readonly envelope: SlackInteractionEnvelope;
  readonly responder: SlackInteractionResponder;
  readonly clock: HubClock;
  readonly needsAckIntent: boolean;
  readonly ackDeadline: ReturnType<typeof startDeadline>;
  readonly ackSignal: AbortSignal;
  readonly actionSignal: AbortSignal;
  readonly onDiagnostic: BridgeDiagnostic | undefined;
}): Promise<Outcome<void, BridgeFailureCode, BridgeFailureEvidence>> {
  const {
    journal,
    workspaceId,
    envelope,
    responder,
    clock,
    needsAckIntent,
    ackDeadline,
    ackSignal,
    actionSignal,
    onDiagnostic,
  } = input;
  if (needsAckIntent) {
    const begun = await journal.acknowledge(
      {
        workspaceId,
        interactionId: envelope.interactionId,
        acknowledgedAtMs: clock.wallMs(),
        phase: "begin",
      },
      ackSignal,
    );
    if (!begun.ok) {
      return failed("store-unavailable", {
        reason: "Failed to persist interaction acknowledgement intent.",
        acknowledged: false,
      });
    }
  }
  if (ackDeadline.expired() || ackDeadline.aborted()) {
    if (needsAckIntent) {
      await acknowledgeJournalPhase(
        journal,
        workspaceId,
        envelope.interactionId,
        clock,
        "cancel",
        actionSignal,
        onDiagnostic,
      );
    }
    return failed("deadline-passed", {
      reason: "Slack acknowledgement deadline expired before ack.",
      acknowledged: false,
    });
  }
  const ackOutcome = await sendAckSafely(
    responder,
    envelope.envelopeId,
    ackSignal,
    onDiagnostic,
  );
  if (ackOutcome !== "sent") {
    if (needsAckIntent && ackOutcome === "not-sent") {
      await acknowledgeJournalPhase(
        journal,
        workspaceId,
        envelope.interactionId,
        clock,
        "cancel",
        actionSignal,
        onDiagnostic,
      );
    }
    return failed(
      ackDeadline.expired() || ackDeadline.aborted()
        ? "deadline-passed"
        : "internal-defect",
      {
        reason: "Failed to acknowledge Slack Socket Mode envelope.",
        acknowledged: false,
      },
    );
  }
  return ok(undefined);
}

/** ADR-0022: an interaction a crash interrupted is finished or refused. Its
 * ack send was never recorded and Slack did not redeliver it in time. */
export async function refuseUnconfirmedAck(
  journal: ChatInteractionJournal,
  workspaceId: string,
  interactionId: string,
  signal: AbortSignal,
  onDiagnostic: BridgeDiagnostic | undefined,
): Promise<BridgeActionOutcome> {
  const reason =
    "Jig could not confirm this interaction's acknowledgement before a restart and did not run it. Try again.";
  const settled = await journal.settle(
    {
      workspaceId,
      interactionId,
      status: "refused",
      refusalCode: "confirmation-required",
      refusalReason: reason,
    },
    signal,
  );
  if (!settled.ok) {
    reportBridgeDiagnostic(onDiagnostic, "journal", settled.failure.code);
  }
  return failed("confirmation-required", { reason, acknowledged: true });
}
