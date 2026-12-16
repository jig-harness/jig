/**
 * Relay Inbox UI components: durable decision bindings (`questionId`,
 * `optionVersion`, `receiver`, authenticated `actor`, recorded `evidence`),
 * distinct browser send-submission vs station receipt/outcome status tracking,
 * confirmation-guard binding summaries, and direct Work + forge/tracker links.
 */
import { ArrowRight, CheckCircle2, Clock, Radio, Send } from "lucide-react";
import type { LineLinks } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  type ConfirmationBinding,
  confirmationBindings,
} from "./confirmation.ts";
import { safeHref } from "./host-stamp.tsx";
import type { NeedView } from "./needs-view.ts";
import type { DecisionRow } from "./picking.ts";
import {
  formatActor,
  type LocalSendStatus,
  type ResolvedDecisionOutcome,
  type ResolvedReceipt,
  resolveDecisionOutcome,
} from "./relay-inbox-model.ts";
import { RelayDetailLink, WorkRecordLink } from "./relay-links.tsx";
import { useAnswerWatch } from "./send-watch.ts";
import { extractReferenceUrl, useSentHere } from "./sent.ts";

/** Direct link from an Inbox card to its related Work item and linked forge/tracker records. */
export function InboxWorkLinks({
  workId,
  repo,
  links,
  compact = false,
}: {
  workId: string | null;
  repo: string;
  links?: LineLinks | undefined;
  compact?: boolean;
}) {
  const hasLinks =
    (links?.prs.length ?? 0) > 0 || (links?.items.length ?? 0) > 0;
  if (workId === null && !hasLinks) return null;
  return (
    <div
      className={compact ? "inboxLinks inboxLinksCompact sm" : "inboxLinks sm"}
    >
      {workId === null ? null : (
        <RelayDetailLink
          view="work"
          selected={workId}
          className="inboxWorkLink"
        >
          <span>{compact ? "Work" : "Open in Work"}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </RelayDetailLink>
      )}
      {links?.prs.map((pr) => (
        <WorkRecordLink
          key={`pr-${pr.number}`}
          repo={repo}
          kind="pr"
          identifier={pr.number}
          url={pr.url}
        />
      ))}
      {links?.items.map((item) => (
        <WorkRecordLink
          key={`item-${item.key}`}
          repo={repo}
          kind="issue"
          identifier={item.key}
          url={item.url}
        />
      ))}
    </div>
  );
}

function receiverLabelOf(outcome: ResolvedDecisionOutcome): string | null {
  const receiver = outcome.receiver;
  if (receiver === null) return null;
  return receiver.hostName
    ? `${receiver.address} (${receiver.hostName})`
    : receiver.address;
}

function BindingStrip({ outcome }: { outcome: ResolvedDecisionOutcome }) {
  const actorText = formatActor(outcome.actor);
  const receiverLabel = receiverLabelOf(outcome);
  return (
    <div className="inboxBindings sm">
      {outcome.questionId ? (
        <span className="inboxBinding">
          <span className="mut">Question</span>{" "}
          <code className="m">{outcome.questionId}</code>
        </span>
      ) : null}
      {outcome.optionVersion ? (
        <span className="inboxBinding">
          <span className="mut">Options</span>{" "}
          <code className="m">{outcome.optionVersion}</code>
        </span>
      ) : null}
      {receiverLabel ? (
        <span className="inboxBinding">
          <span className="mut">Receiver</span>{" "}
          <code className="m">{receiverLabel}</code>
        </span>
      ) : null}
      {actorText ? (
        <span className="inboxBinding" data-inbox-actor="">
          <span className="mut">Actor</span>{" "}
          <span className="m">{actorText}</span>
        </span>
      ) : null}
    </div>
  );
}

function ReceiptIcon({ receipt }: { receipt: ResolvedReceipt }) {
  if (receipt.state === "acted") {
    return <CheckCircle2 size={13} aria-hidden="true" />;
  }
  if (receipt.watching) return <Radio size={13} aria-hidden="true" />;
  return <Clock size={13} aria-hidden="true" />;
}

function OutcomeEvents({
  outcome,
  rowKey,
}: {
  outcome: ResolvedDecisionOutcome;
  rowKey: string;
}) {
  const { submission, receipt } = outcome;
  const submissionHref = safeHref(extractReferenceUrl(submission.reference));
  const forgeLogin = submission.actor?.forgeLogin;
  return (
    <div
      className="inboxOutcome sm"
      data-inbox-outcome={outcome.questionId ?? rowKey}
    >
      <span
        className={`inboxEvent inboxSub inboxSub-${submission.state}`}
        data-inbox-submission-state={submission.state}
      >
        <Send size={13} aria-hidden="true" />
        <span>
          <strong>Send:</strong> {submission.label}
          {forgeLogin ? ` as @${forgeLogin}` : ""}
          {submission.detail ? ` — ${submission.detail}` : ""}
        </span>
        {submissionHref === null ? null : (
          <a
            href={submissionHref}
            target="_blank"
            rel="noreferrer noopener"
            className="inboxRefLink"
          >
            comment
          </a>
        )}
      </span>
      <span
        className={`inboxEvent inboxRec inboxRec-${receipt.state}`}
        data-inbox-receipt-state={receipt.state}
      >
        <ReceiptIcon receipt={receipt} />
        <span>
          <strong>Station:</strong> {receipt.label}
          {receipt.watching ? " · checking…" : ""}
          {receipt.detail ? ` — ${receipt.detail}` : ""}
        </span>
      </span>
    </div>
  );
}

function RecordedEvidence({ lines }: { lines: readonly string[] }) {
  if (lines.length === 0) return null;
  const counts = new Map<string, number>();
  const keyed = lines.map((line) => {
    const next = (counts.get(line) ?? 0) + 1;
    counts.set(line, next);
    return { key: next === 1 ? line : `${line}#${next}`, line };
  });
  return (
    <details className="inboxEvidence sm">
      <summary>Recorded evidence ({lines.length})</summary>
      <ul>
        {keyed.map((item) => (
          <li key={item.key}>{item.line}</li>
        ))}
      </ul>
    </details>
  );
}

/**
 * Durable server bindings for a decision row: `questionId`, `optionVersion`,
 * target `receiver`, authenticated `actor`, and recorded `evidence`.
 */
export function DecisionBindings({
  row,
  need,
  sendStatus,
  activeLogin,
}: {
  row: DecisionRow;
  need: Pick<NeedView, "repo" | "target" | "acted">;
  sendStatus: LocalSendStatus | null;
  activeLogin: string | null;
}) {
  const sent = useSentHere(need.repo, need.target);
  const watching = useAnswerWatch(
    need.repo,
    need.target,
    row.inbox?.questionId ?? row.key,
  );
  const acted = need.acted.find((a) => a.key === row.key);
  const outcome = resolveDecisionOutcome({
    row,
    sent,
    sendState: sendStatus,
    watching,
    acted,
    activeLogin,
  });

  const hasBindings = row.inbox !== undefined;
  const hasActivity =
    outcome.submission.state !== "not-sent" ||
    outcome.receipt.state !== "awaiting-receipt" ||
    outcome.receipt.watching;

  if (!hasBindings && !hasActivity) return null;

  return (
    <div
      className="inboxMeta"
      data-question-id={outcome.questionId ?? undefined}
      data-option-version={outcome.optionVersion ?? undefined}
      data-receiver={outcome.receiver?.address ?? undefined}
    >
      {hasBindings ? <BindingStrip outcome={outcome} /> : null}
      <OutcomeEvents outcome={outcome} rowKey={row.key} />
      <RecordedEvidence lines={outcome.evidence} />
    </div>
  );
}

function guardActorLabel(
  binding: ConfirmationBinding,
  activeLogin: string | null,
): string | null {
  const actor = binding.actor;
  return formatActor({
    viewerLogin: actor?.viewerLogin ?? null,
    forgeLogin: activeLogin ?? actor?.forgeLogin ?? null,
    ...(actor?.device == null ? {} : { device: actor.device }),
  });
}

function guardReceiverText(binding: ConfirmationBinding): string | null {
  const receiver = binding.receiver;
  if (receiver === null) return null;
  return receiver.hostName
    ? `${receiver.address} (${receiver.hostName})`
    : receiver.address;
}

function guardEvidenceText(count: number): string | null {
  if (count === 0) return null;
  return `${count} recorded evidence ${count === 1 ? "line" : "lines"}`;
}

function GuardBindingItem({
  binding,
  activeLogin,
}: {
  binding: ConfirmationBinding;
  activeLogin: string | null;
}) {
  const tokens = [
    binding.questionId,
    binding.optionVersion,
    guardReceiverText(binding),
  ].filter((t): t is string => t !== null);
  const notes = [
    guardActorLabel(binding, activeLogin),
    guardEvidenceText(binding.evidence.length),
  ].filter((n): n is string => n !== null);

  return (
    <li
      data-bound-question={binding.questionId ?? undefined}
      data-bound-version={binding.optionVersion ?? undefined}
    >
      <span className="m">{binding.target}</span>
      {tokens.map((token) => (
        <span key={token}>
          {" · "}
          <code className="m">{token}</code>
        </span>
      ))}
      {notes.map((note) => (
        <span key={note}> · {note}</span>
      ))}
    </li>
  );
}

/**
 * Confirmation-guard binding list: shows the exact `questionId`,
 * `optionVersion`, target `receiver`, authenticated `actor`, and recorded
 * `evidence` count that this ADR-0023 confirmation step authorizes.
 */
export function GuardBindings({
  need,
  left,
  answeredKeys,
  loginFor,
}: {
  need: NeedView;
  left?: ReadonlySet<string> | undefined;
  answeredKeys?:
    | ReadonlySet<string>
    | ReadonlyMap<string, ReadonlySet<string>>
    | undefined;
  loginFor: (binding: ConfirmationBinding) => string | null;
}) {
  const bindings = confirmationBindings(need, left, answeredKeys).filter(
    (b) =>
      b.questionId !== null || b.optionVersion !== null || b.receiver !== null,
  );
  if (bindings.length === 0) return null;
  return (
    <div className="guardBindings sm" data-guard-bindings="">
      <p className="guardBindingsTitle">Bound confirmation target</p>
      <ul>
        {bindings.map((binding) => (
          <GuardBindingItem
            key={`${binding.repo}-${binding.target}-${binding.key}`}
            binding={binding}
            activeLogin={loginFor(binding)}
          />
        ))}
      </ul>
    </div>
  );
}
