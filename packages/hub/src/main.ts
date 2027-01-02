import { basename } from "node:path";
import { administer, isAdministration } from "./program/administration-cli.ts";
import { runDoctor } from "./program/doctor.ts";
import { runBindSource } from "./program/bind-source.ts";
import { guardHubExit } from "./program/fatal-exit.ts";
import { changeJiraAccount, consentJira } from "./program/jira-consent.ts";
import { runPushInit } from "./program/push-cli.ts";
import { run } from "./program/run.ts";
import {
  isRecoveryCommand,
  runRecoveryCommand,
} from "./program/recovery-commands.ts";
import { returnSchema } from "./program/schema-return.ts";
import { signRelease } from "./program/rollout-cli.ts";
import { renewTokens } from "./program/token-renewal.ts";
import { runTransfer } from "./program/transfer.ts";
// Import the installed bundle to start the Hub with a verified configuration,
// export its composable viewer feed, and replay its protocol bindings for
// package checks.
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { buildLine } from "@jig/protocol/build-identity";
import { admin } from "@jig/protocol/bindings/admin";
import { browser } from "@jig/protocol/bindings/browser";
import { cli } from "@jig/protocol/bindings/cli";
import { host } from "@jig/protocol/bindings/host";
import { integration } from "@jig/protocol/bindings/integration";
import { mcp, runSteps } from "@jig/protocol/bindings/mcp";
export * from "./server.ts";
// The storage that the source intake handlers write to, and whose reads say
// whether an approval is still evidence.
export {
  recoverHubStorage,
  type RecoveredHubStorage,
} from "./storage/index.ts";
export {
  createRecoveredViewerWorkStore,
  type RecoveredViewerWorkOptions,
} from "./adapters/viewer/recovered-work-store.ts";
export { createViewerOperations } from "./viewer/operations.ts";
export type {
  ViewerAccess,
  ViewerProjection,
  ViewerTokenDirectory,
  ViewerTokenTransaction,
} from "./core/viewer/ports.ts";
export {
  createWorkRequests,
  type WorkRequestAttribution,
} from "./core/viewer/work-requests.ts";
export {
  createPrivateViewerFeed,
  type PrivateViewerFeedOptions,
} from "./viewer/http.ts";
export {
  createSlackNotifier,
  DEFAULT_NOTIFY_DEADLINE_MS,
  type SlackNotifier,
  type SlackNotifierOptions,
} from "./core/chat/notify.ts";
export {
  assertReadOnlyPayload,
  escapeSlackText,
  renderReadOnlySlackNotice,
  SLACK_MAX_TEXT,
  validateReadOnlyNotice,
} from "./core/chat/notify-render.ts";
export {
  NOTICE_CAUSES,
  RETIRED_NOTICE_MECHANISMS,
  type BeginDeliveryResult,
  type NoticeCause,
  type NoticeDecision,
  type NoticeLinks,
  type NoticeOption,
  type NotificationReceipt,
  type NotifyDeliveryStore,
  type NotifyFailureCode,
  type NotifyFailureEvidence,
  type NotifyOutcome,
  type NotifySuccess,
  type PendingDeliveryRecord,
  type ReadOnlyNotice,
  type ReadOnlySlackWebhookPayload,
  type RetiredNoticeMechanism,
  type SlackWebhookTransport,
} from "./core/chat/notify-types.ts";
export {
  CHAT_LINK_RETENTION,
  chatLinkEntity,
  validateChatLinkKey,
  validateChatLinkPrincipal,
  validateUpsertChatLink,
  type ChatIdentityLink,
  type ChatLinkErrorCode,
  type ChatLinkKey,
  type ChatLinkStore,
  type RevokeChatLinkInput,
  type UpsertChatLinkInput,
} from "./core/chat/links.ts";
export {
  createSlackActionBridge,
  interactionIdempotencyKey,
  type SlackActionBridge,
  type SlackActionBridgeOptions,
} from "./core/chat/bridge.ts";
export {
  BRIDGE_FAILURE_CODES,
  CHAT_INTERACTION_RETENTION,
  type AdmitInteractionResult,
  type AdmittedInteraction,
  type BridgeActionOutcome,
  type BridgeDecisionPort,
  type BridgeFailureCode,
  type BridgeFailureEvidence,
  type ChatActionAttribution,
  type ChatActionReceipt,
  type ChatActorDirectory,
  type ChatInteractionJournal,
  type DecisionAnswerReceipt,
  type InteractionAckState,
  type InteractionSubject,
  type PendingInteractionCursor,
  type PersistedInteractionInput,
  type RecoveredInteractionResult,
  type SlackActionPayload,
  type SlackActor,
  type SlackBridgeConfig,
  type SlackDecisionAction,
  type SlackInteractionEnvelope,
  type SlackInteractionResponder,
  type SlackUserMembershipVerifier,
  type SlackWorkAction,
} from "./core/chat/bridge-types.ts";
export { createMemoryDeliveryStore } from "./adapters/chat/memory-delivery-store.ts";
export {
  createSqliteDeliveryStore,
  type SqliteDeliveryStoreOptions,
} from "./adapters/chat/sqlite-delivery-store.ts";
export {
  createSlackWebhookTransport,
  type SlackWebhookTransportOptions,
} from "./adapters/chat/slack-webhook-transport.ts";
export {
  createMemoryActorDirectory,
  createMemoryChatLinkStore,
  createMemoryInteractionJournal,
} from "./adapters/chat/memory-chat-links.ts";
export {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
  type SqliteChatStoreOptions,
} from "./adapters/chat/sqlite-chat-links.ts";
export {
  parseSlashCommandAction,
  parseSocketModeEnvelope,
  startSlackSocketModeClient,
  type SlackSocketModeClosed,
  type SlackSocketModeErrorCode,
  type SlackSocketModeHandle,
  type SlackSocketModeOptions,
  type SlackSocketModeStatus,
  type SlackSocketModeTerminalReason,
} from "./adapters/chat/slack-socket-mode.ts";

// Every binding the hub answers on its listeners. Given the path of a file of
// steps (packages/README.md), the installed program writes and reads those
// messages through them and prints the results.
const bindings = { admin, browser, cli, host, integration, mcp };
if (import.meta.main) {
  const guard = guardHubExit();
  const steps = process.argv[2];
  if (steps === "--version")
    console.log(buildLine("jig-hub", PROTOCOL_VERSION));
  else if (basename(process.argv[1] ?? "") === "bind-source")
    await runBindSource(process.argv.slice(2));
  else if (steps === "bind-source") await runBindSource(process.argv.slice(3));
  else if (steps === "provision" && process.argv[4] === "--schema")
    returnSchema(process.argv.slice(3));
  else if (steps === "start")
    await guard.whileServing(() => run("start", process.argv.slice(3)));
  else if (steps === "provision") await run("provision", process.argv.slice(3));
  else if (isRecoveryCommand(steps))
    await runRecoveryCommand(steps, process.argv.slice(3));
  else if (steps === "transfer") await runTransfer(process.argv.slice(3));
  else if (steps === "sign-release") signRelease(process.argv.slice(3));
  else if (steps === "renew-tokens") await renewTokens(process.argv.slice(3));
  else if (steps === "doctor") await runDoctor(process.argv.slice(3));
  else if (steps === "consent-jira") await consentJira(process.argv.slice(3));
  else if (steps === "change-jira-account")
    await changeJiraAccount(process.argv.slice(3));
  else if (steps === "push-init") runPushInit(process.argv.slice(3));
  else if (isAdministration(steps))
    await administer(steps, process.argv.slice(3));
  else if (steps === undefined)
    console.log(
      JSON.stringify({
        package: "@jig/hub",
        protocol: PROTOCOL_VERSION,
        messages: MESSAGE_KINDS.length,
      }),
    );
  else
    console.log(
      JSON.stringify({
        package: "@jig/hub",
        results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
      }),
    );
  // Not reached when a command throws: that end stays a kill.
  guard.allowExit();
}
