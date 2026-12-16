/**
 * Pure Relay Inbox view model: binds decision rows to durable server metadata
 * (`questionId`, `optionVersion`, `receiver`, authenticated `actor`, recorded
 * `evidence`), keeps browser send submission strictly separate from station
 * receipt/outcome, and resolves deep links between Inbox and Work views.
 */
import type {
  AnswerSubmissionState,
  InboxActorMetadata,
  InboxDecisionMetadata,
  InboxReceiver,
  InboxSubmissionStatus,
  LineSnapshot,
  StationReceiptState,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { needCount, type NeedView } from "./needs-view.ts";
import type { DecisionRow } from "./picking.ts";
import { prNumber } from "./pr-state.ts";
import type { RelayWorkItem } from "./relay-model.ts";
import {
  extractReferenceTimeMs,
  extractReferenceUrl,
  type SentHere,
} from "./sent.ts";
import type { Clock } from "./view.ts";

export interface LocalSendStatus {
  kind: "sending" | "sent" | "failed" | "refused" | "indeterminate";
  detail?: string | null | undefined;
  at?: number | null | undefined;
  url?: string | null | undefined;
  login?: string | null | undefined;
}

export interface ResolvedSubmission {
  state: AnswerSubmissionState;
  label: string;
  at: string | null;
  optionName: string | null;
  optionVersion: string | null;
  actor: InboxActorMetadata | null;
  reference: string | null;
  detail: string | null;
}

export interface ResolvedReceipt {
  state: StationReceiptState;
  label: string;
  at: string | null;
  outcome: "done" | "refused" | "held" | "expired" | null;
  actor: InboxActorMetadata | null;
  detail: string | null;
  watching: boolean;
}

export interface ResolvedDecisionOutcome {
  questionId: string | null;
  optionVersion: string | null;
  receiver: InboxReceiver | null;
  actor: InboxActorMetadata;
  evidence: string[];
  submission: ResolvedSubmission;
  receipt: ResolvedReceipt;
}

export interface InboxSummaryCounts {
  openRequests: number;
  openDecisions: number;
  awaitingReceipt: number;
  heldOrSettled: number;
}

interface MatchedSent {
  url: string | null;
  at: number;
  login: string | undefined;
}

const SUBMISSION_LABELS: Record<AnswerSubmissionState, string> = {
  "not-sent": "Not sent",
  pending: "Sending answer",
  submitted: "Answer submitted",
  failed: "Send failed",
  refused: "Send refused",
  indeterminate: "Send outcome unknown",
};

const RECEIPT_LABELS: Record<StationReceiptState, string> = {
  "awaiting-receipt": "Awaiting station receipt",
  received: "Station received",
  acted: "Station acted",
  held: "Station held",
  refused: "Station refused",
  expired: "Question expired",
};

const TERMINAL_RECEIPT_STATES = new Set<StationReceiptState>([
  "acted",
  "held",
  "refused",
  "expired",
]);

const RESENDABLE_RECEIPT_STATES = new Set<StationReceiptState>([
  "expired",
  "refused",
  "held",
]);

function mergeActor(
  primary: InboxActorMetadata | null | undefined,
  secondary: InboxActorMetadata | null | undefined,
  forgeFallback: string | null | undefined,
): InboxActorMetadata {
  const viewerLogin = primary?.viewerLogin ?? secondary?.viewerLogin ?? null;
  const forgeLogin =
    forgeFallback ?? primary?.forgeLogin ?? secondary?.forgeLogin ?? null;
  const device = primary?.device ?? secondary?.device ?? null;
  return device === null
    ? { viewerLogin, forgeLogin }
    : { viewerLogin, forgeLogin, device };
}

function presentActor(actor: InboxActorMetadata): InboxActorMetadata | null {
  const hasViewer = actor.viewerLogin !== null;
  const hasForge = actor.forgeLogin !== null;
  const hasDevice = actor.device != null && actor.device !== "";
  return hasViewer || hasForge || hasDevice ? actor : null;
}

/**
 * Matches a locally recorded `SentHere` strictly against this decision row's
 * `key`, `questionId`, and `optionVersion`. Paired per-decision entries prevent
 * cross-decision misattribution on multi-decision cards, and pre-Relay records
 * without durable bindings never match a durable `InboxDecisionMetadata` row.
 */
function matchSentForRow(
  row: DecisionRow,
  sent: SentHere | null,
): MatchedSent | null {
  if (sent === null) return null;
  const inbox = row.inbox;
  if (sent.decisions !== undefined && sent.decisions.length > 0) {
    const entry = sent.decisions.find((d) => {
      if (d.key !== row.key) return false;
      if (inbox === undefined) return true;
      return (
        d.questionId === inbox.questionId &&
        d.optionVersion === inbox.optionVersion
      );
    });
    return entry === undefined
      ? null
      : { url: entry.url, at: sent.at, login: sent.login };
  }
  if (inbox === undefined) {
    return { url: sent.urls[0] ?? null, at: sent.at, login: sent.login };
  }
  const qIds = sent.questionIds;
  const optVers = sent.optionVersions;
  if (
    qIds === undefined ||
    qIds.length === 0 ||
    optVers === undefined ||
    optVers.length === 0
  ) {
    return null;
  }
  const idx = qIds.findIndex(
    (id, i) => id === inbox.questionId && optVers[i] === inbox.optionVersion,
  );
  return idx === -1
    ? null
    : {
        url: sent.urls[idx] ?? sent.urls[0] ?? null,
        at: sent.at,
        login: sent.login,
      };
}

function isoFromMs(ms: number | null | undefined): string | null {
  return ms != null && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function serverSubmissionMatches(
  inbox: InboxDecisionMetadata | undefined,
): InboxSubmissionStatus | null {
  const server = inbox?.submission;
  if (server === undefined || server.state === "not-sent") return null;
  const versionOk =
    server.optionVersion == null ||
    server.optionVersion === inbox?.optionVersion;
  return versionOk ? server : null;
}

function serverSubmissionTimeMs(server: InboxSubmissionStatus): number {
  if (server.at !== null) {
    const parsed = Date.parse(server.at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return extractReferenceTimeMs(server.reference);
}

function isNewerLocalSubmission(
  matched: MatchedSent | null,
  server: InboxSubmissionStatus | null,
  watching: boolean,
): boolean {
  if (matched === null) return false;
  if (server === null) return true;
  const localUrl = extractReferenceUrl(matched.url);
  const serverUrl = extractReferenceUrl(server.reference);
  if (localUrl !== null && serverUrl !== null && localUrl === serverUrl) {
    return false;
  }
  const serverMs = serverSubmissionTimeMs(server);
  if (Number.isFinite(serverMs)) {
    return matched.at > serverMs || watching;
  }
  return watching;
}

function submissionFromLocalStatus(
  sendState: LocalSendStatus,
  inbox: InboxDecisionMetadata | undefined,
  actor: InboxActorMetadata,
): ResolvedSubmission {
  const state: AnswerSubmissionState =
    sendState.kind === "sending"
      ? "pending"
      : sendState.kind === "sent"
        ? "submitted"
        : sendState.kind;
  const merged = mergeActor(
    inbox?.actor,
    inbox?.submission.actor,
    sendState.login ?? actor.forgeLogin,
  );
  return {
    state,
    label: SUBMISSION_LABELS[state],
    at: isoFromMs(sendState.at),
    optionName: null,
    optionVersion: inbox?.optionVersion ?? null,
    actor: presentActor(merged),
    reference: extractReferenceUrl(sendState.url),
    detail: sendState.detail ?? null,
  };
}

function submissionFromServer(
  server: InboxSubmissionStatus,
  inbox: InboxDecisionMetadata | undefined,
  actor: InboxActorMetadata,
): ResolvedSubmission {
  const merged = mergeActor(
    server.actor,
    inbox?.actor,
    server.actor?.forgeLogin ?? actor.forgeLogin,
  );
  return {
    state: server.state,
    label: SUBMISSION_LABELS[server.state],
    at: server.at,
    optionName: server.optionName ?? null,
    optionVersion: server.optionVersion ?? inbox?.optionVersion ?? null,
    actor: presentActor(merged),
    reference: extractReferenceUrl(server.reference),
    detail: server.detail ?? null,
  };
}

function submissionFromMatchedSent(
  sent: MatchedSent,
  inbox: InboxDecisionMetadata | undefined,
  actor: InboxActorMetadata,
): ResolvedSubmission {
  const merged = mergeActor(
    inbox?.actor,
    undefined,
    sent.login ?? actor.forgeLogin,
  );
  return {
    state: "submitted",
    label: SUBMISSION_LABELS.submitted,
    at: isoFromMs(sent.at),
    optionName: null,
    optionVersion: inbox?.optionVersion ?? null,
    actor: presentActor(merged),
    reference: extractReferenceUrl(sent.url),
    detail: null,
  };
}

function resolveSubmission(input: {
  inbox: InboxDecisionMetadata | undefined;
  matchedSent: MatchedSent | null;
  server: InboxSubmissionStatus | null;
  newerLocal: boolean;
  sendState: LocalSendStatus | null;
  actor: InboxActorMetadata;
}): ResolvedSubmission {
  const { inbox, matchedSent, server, newerLocal, sendState, actor } = input;
  if (sendState?.kind === "sending") {
    return submissionFromLocalStatus(sendState, inbox, actor);
  }
  // A current refusal or uncertain result must not be hidden by an older
  // locally recorded submission while the station has not caught up yet.
  if (sendState !== null && sendState.kind !== "sent") {
    return submissionFromLocalStatus(sendState, inbox, actor);
  }
  if (newerLocal && matchedSent !== null) {
    return submissionFromMatchedSent(matchedSent, inbox, actor);
  }
  if (server !== null) return submissionFromServer(server, inbox, actor);
  if (matchedSent !== null) {
    return submissionFromMatchedSent(matchedSent, inbox, actor);
  }
  if (sendState !== null) {
    return submissionFromLocalStatus(sendState, inbox, actor);
  }
  return {
    state: "not-sent",
    label: SUBMISSION_LABELS["not-sent"],
    at: null,
    optionName: null,
    optionVersion: inbox?.optionVersion ?? null,
    actor: null,
    reference: null,
    detail: null,
  };
}

function receiptStateFromActed(
  outcome: NeedView["acted"][number]["outcome"],
): StationReceiptState {
  if (outcome === "done") return "acted";
  if (outcome === "refused") return "refused";
  if (outcome === "held") return "held";
  return "received";
}

function receiptFromActed(
  acted: NeedView["acted"][number],
  watching: boolean,
): ResolvedReceipt {
  const state = receiptStateFromActed(acted.outcome);
  return {
    state,
    label: RECEIPT_LABELS[state],
    at: null,
    outcome: acted.outcome,
    actor: { viewerLogin: null, forgeLogin: acted.author },
    detail: acted.detail,
    watching: !TERMINAL_RECEIPT_STATES.has(state) && watching,
  };
}

function receiptFromServer(
  server: InboxDecisionMetadata["receipt"],
  watching: boolean,
): ResolvedReceipt {
  return {
    state: server.state,
    label: RECEIPT_LABELS[server.state],
    at: server.at,
    outcome: server.outcome ?? null,
    actor: server.actor ?? null,
    detail: server.detail ?? null,
    watching: !TERMINAL_RECEIPT_STATES.has(server.state) && watching,
  };
}

function receiptAwaiting(
  server: InboxDecisionMetadata["receipt"] | undefined,
  watching: boolean,
): ResolvedReceipt {
  return {
    state: "awaiting-receipt",
    label: RECEIPT_LABELS["awaiting-receipt"],
    at: server?.at ?? null,
    outcome: server?.outcome ?? null,
    actor: server?.actor ?? null,
    detail: server?.detail ?? null,
    watching,
  };
}

function resolveReceipt(
  row: DecisionRow,
  acted: NeedView["acted"][number] | undefined,
  watching: boolean,
  hasNewerSubmission: boolean,
): ResolvedReceipt {
  const server = row.inbox?.receipt;
  const supersededServer =
    hasNewerSubmission &&
    server !== undefined &&
    RESENDABLE_RECEIPT_STATES.has(server.state);
  const supersededActed =
    hasNewerSubmission &&
    acted !== undefined &&
    (acted.outcome === "refused" || acted.outcome === "held");
  if (
    server !== undefined &&
    server.state !== "awaiting-receipt" &&
    !supersededServer
  ) {
    return receiptFromServer(server, watching);
  }
  if (acted !== undefined && !supersededServer && !supersededActed) {
    return receiptFromActed(acted, watching);
  }
  return receiptAwaiting(
    supersededServer || supersededActed ? undefined : server,
    watching,
  );
}

function forgeLoginFor(
  matchedSent: MatchedSent | null,
  sendState: LocalSendStatus | null,
  inbox: InboxDecisionMetadata | undefined,
  activeLogin: string | null,
): string | null {
  return (
    matchedSent?.login ??
    sendState?.login ??
    inbox?.submission.actor?.forgeLogin ??
    inbox?.actor?.forgeLogin ??
    activeLogin
  );
}

/**
 * Resolves a decision row's durable bindings and separates send-submission
 * state from station-receipt state so posting an answer is never conflated
 * with station acceptance or action.
 */
export function resolveDecisionOutcome(input: {
  row: DecisionRow;
  sent: SentHere | null;
  sendState: LocalSendStatus | null;
  watching: boolean;
  acted: NeedView["acted"][number] | undefined;
  activeLogin: string | null;
}): ResolvedDecisionOutcome {
  const { row, sent, sendState, watching, acted, activeLogin } = input;
  const inbox = row.inbox;
  const matchedSent = matchSentForRow(row, sent);
  const serverSub = serverSubmissionMatches(inbox);
  const newerLocal = isNewerLocalSubmission(matchedSent, serverSub, watching);
  const hasNewerSubmission =
    newerLocal || sendState?.kind === "sending" || sendState?.kind === "sent";
  const forgeLogin = forgeLoginFor(matchedSent, sendState, inbox, activeLogin);
  const actor = mergeActor(inbox?.actor, inbox?.submission.actor, forgeLogin);
  const submission = resolveSubmission({
    inbox,
    matchedSent,
    server: serverSub,
    newerLocal,
    sendState,
    actor,
  });
  return {
    questionId: inbox?.questionId ?? null,
    optionVersion: inbox?.optionVersion ?? null,
    receiver: inbox?.receiver ?? null,
    actor: submission.actor ?? actor,
    evidence: inbox?.evidence ?? [],
    submission,
    receipt: resolveReceipt(row, acted, watching, hasNewerSubmission),
  };
}

/** Formats an authenticated actor cleanly for UI metadata rows. */
export function formatActor(actor: InboxActorMetadata | null): string | null {
  if (actor === null) return null;
  const parts: string[] = [];
  if (actor.viewerLogin) parts.push(`viewer ${actor.viewerLogin}`);
  if (actor.forgeLogin) parts.push(`forge @${actor.forgeLogin}`);
  if (actor.device) parts.push(`device ${actor.device}`);
  return parts.length === 0 ? null : parts.join(" · ");
}

function sameHost(needHost: string | undefined, item: RelayWorkItem): boolean {
  if (needHost === undefined) return true;
  if (item.host === null && item.hostName === null) return true;
  return item.host === needHost || item.hostName === needHost;
}

function sameTarget(needTarget: string, item: RelayWorkItem): boolean {
  if (item.target === needTarget) return true;
  const pr = prNumber(needTarget);
  if (pr !== null && item.prNumber !== null && String(item.prNumber) === pr) {
    return true;
  }
  return item.issueKey !== null && item.issueKey === needTarget;
}

function matchWorkByQuestion(
  sameRepoHost: readonly RelayWorkItem[],
  questionIds: readonly string[],
): string | null {
  for (const item of sameRepoHost) {
    if (questionIds.some((qid) => item.id.includes(JSON.stringify(qid)))) {
      return item.id;
    }
  }
  return null;
}

/**
 * Finds the related Relay Work item ID for a need card so Inbox cards can
 * link directly into `#work/<id>` without duplicating Work queue state.
 */
export function relatedWorkId(
  need: Pick<NeedView, "repo" | "target" | "host" | "rows">,
  workItems: readonly RelayWorkItem[],
): string | null {
  if (need.repo === "host") return null;
  const repoLower = need.repo.toLowerCase();
  const sameRepo = workItems.filter(
    (item) => item.repo.toLowerCase() === repoLower,
  );
  const sameRepoHost = sameRepo.filter((item) => sameHost(need.host, item));
  const questionIds = need.rows.map((r) => r.inbox?.questionId ?? r.key);

  return (
    matchWorkByQuestion(sameRepoHost, questionIds) ??
    sameRepoHost.find((item) => sameTarget(need.target, item))?.id ??
    sameRepo.find((item) => sameTarget(need.target, item))?.id ??
    null
  );
}

function rowMatchesSelection(row: DecisionRow, selected: string): boolean {
  return row.key === selected || row.inbox?.questionId === selected;
}

function matchesSelectionValue(view: NeedView, selected: string): boolean {
  if (view.rowKey === selected || view.target === selected) return true;
  const selectedPr =
    prNumber(selected) ?? (/^\d+$/.test(selected) ? selected : null);
  const viewPr = prNumber(view.target);
  if (selectedPr !== null && viewPr !== null && selectedPr === viewPr) {
    return true;
  }
  if (view.rows.some((row) => rowMatchesSelection(row, selected))) return true;
  return (
    view.group?.members.some(
      (member) =>
        member.target === selected ||
        member.rows.some((row) => rowMatchesSelection(row, selected)),
    ) ?? false
  );
}

/** Resolves an `#inbox/<selected>` deep-link parameter to the matching NeedView `rowKey`. */
export function matchInboxSelection(
  views: readonly NeedView[],
  selected: string | null,
): string | null {
  if (selected === null || selected.trim() === "") return null;
  const trimmed = selected.trim();
  const hit = views.find((view) => matchesSelectionValue(view, trimmed));
  return hit?.rowKey ?? null;
}

/** Compact Inbox header summary counts derived from the currently scoped snapshot. */
export function inboxSummary(
  line: LineSnapshot | null,
  clock: Clock,
): InboxSummaryCounts {
  if (line === null) {
    return {
      openRequests: 0,
      openDecisions: 0,
      awaitingReceipt: 0,
      heldOrSettled: 0,
    };
  }
  let openDecisions = 0;
  let awaitingReceipt = 0;
  for (const need of line.needs) {
    openDecisions += need.decisions.length;
    for (const decision of need.decisions) {
      if (
        decision.inbox?.submission.state === "submitted" &&
        decision.inbox.receipt.state === "awaiting-receipt"
      ) {
        awaitingReceipt += 1;
      }
    }
  }
  return {
    openRequests: needCount(line, clock.nowMs),
    openDecisions,
    awaitingReceipt,
    heldOrSettled:
      (line.answeredHolds?.length ?? 0) + (line.settled?.length ?? 0),
  };
}
