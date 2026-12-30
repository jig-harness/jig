// Scope: wires the four evidence-backed operation groups (`effect_evidence`,
// `request_reason`, `inbox_message`, and `topic-person`) onto a recovered Hub.
import type { HostedRecoveryLog, RecoveryFence } from "../recovery-log/port.ts";
import type { Queries } from "./connection.ts";
import { storedViewerRequest } from "./control.ts";
import { inboxMessageOperations } from "./inbox-messages.ts";
import type {
  RecoveryEvidenceStore,
  RecoveryMutation,
  RecoveryPurge,
} from "./recovered.ts";
import { requestReasonOperations } from "./request-reason.ts";
import { effectEvidenceOperations } from "./sent-text.ts";
import { topicPersonOperations } from "./topic-people.ts";

export interface EvidenceWriterHandles {
  readonly mutate: RecoveryMutation;
  readonly purge: RecoveryPurge;
  readonly storeEvidence: RecoveryEvidenceStore;
  readonly serving: () => boolean;
}

export function recoveredEvidenceOperations(
  writer: EvidenceWriterHandles,
  read: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  now: () => number,
  random?: (size: number) => Uint8Array,
) {
  return Object.assign(
    effectEvidenceOperations(
      writer.mutate,
      read,
      log,
      fence,
      writer.purge,
      writer.serving,
      now,
    ),
    requestReasonOperations(
      writer.mutate,
      read,
      log,
      fence,
      writer.purge,
      writer.serving,
      now,
      (db, requestId) => storedViewerRequest(db, requestId, now()),
    ),
    inboxMessageOperations(
      writer.mutate,
      read,
      now,
      log,
      fence,
      writer.purge,
      writer.serving,
    ),
    topicPersonOperations(
      read,
      log,
      fence,
      writer.storeEvidence,
      writer.purge,
      writer.serving,
      random,
    ),
  );
}
