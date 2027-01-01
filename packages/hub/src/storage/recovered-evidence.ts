// Scope: wires the operation groups that keep evidence (`effect_evidence`,
// `request_reason`, `inbox_message`, `topic-person` and the texts of a topic)
// onto a recovered Hub.
import { randomBytes } from "node:crypto";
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
import { topicAnswerReads } from "./topic-answer-reads.ts";
import { topicAnswerOperations } from "./topic-answers.ts";
import { topicPersonOperations } from "./topic-people.ts";
import { topicArchiveOperations } from "./topic-archive.ts";
import { topicPageReads } from "./topic-page-reads.ts";
import { topicReportOperations } from "./topic-reports.ts";
import { topicSessionReads } from "./topic-session-reads.ts";
import { topicTaskReads } from "./topic-task-reads.ts";
import { topicTaskOperations } from "./topic-tasks.ts";
import { textReader } from "./topic-texts.ts";
import { topicWaitReads } from "./topic-wait-reads.ts";
import { topicWriteOperations } from "./topic-writes.ts";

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
  random: (size: number) => Uint8Array = randomBytes,
) {
  const readText = textReader(read, log, fence, writer.serving);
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
    // Object.assign keeps its types up to three sources beside the first.
    Object.assign(
      topicPersonOperations(
        read,
        log,
        fence,
        writer.storeEvidence,
        writer.purge,
        writer.serving,
        random,
      ),
      topicWriteOperations(writer.mutate, now, random),
      Object.assign(
        topicSessionReads(read, readText),
        Object.assign(
          topicAnswerOperations(writer.mutate, now, random, read, readText),
          topicReportOperations(writer.mutate, now, random, read, readText),
        ),
        Object.assign(
          topicAnswerReads(read, now, readText),
          topicWaitReads(read, now),
        ),
        Object.assign(
          topicPageReads(read, readText),
          topicArchiveOperations(writer.mutate, now),
          topicTaskReads(read, now, readText),
          topicTaskOperations(writer.mutate, now, random),
        ),
      ),
    ),
  );
}
