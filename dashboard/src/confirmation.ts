/** A confirmation is valid only for the destination, the token that sends to it (`credentialOf`), the questions as they were asked (each one's identity, framing and receiver) and the exact answers the person saw. Durable Inbox bindings (`questionId`, `optionVersion`, and target `receiver`) also guard each decision. */
import type {
  InboxActorMetadata,
  InboxReceiver,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import type { NeedView } from "./needs-view.ts";
import type { DecisionRow, RowAnswer } from "./picking.ts";

/** One decision's durable Inbox binding shown in a confirmation guard. */
export interface ConfirmationBinding {
  repo: string;
  target: string;
  key: string;
  questionId: string | null;
  optionVersion: string | null;
  receiver: InboxReceiver | null;
  actor: InboxActorMetadata | null;
  evidence: string[];
}

/** What of a question was confirmed. */
const confirmed = ({ key, framing, asked, inbox }: DecisionRow) => ({
  key,
  framing,
  asked,
  questionId: inbox?.questionId ?? null,
  optionVersion: inbox?.optionVersion ?? null,
  receiver: inbox?.receiver
    ? {
        station: inbox.receiver.station,
        address: inbox.receiver.address,
        host: inbox.receiver.host ?? null,
      }
    : null,
});

function bindingOf(
  repo: string,
  target: string,
  row: DecisionRow,
): ConfirmationBinding | null {
  if (row.inbox === undefined) return null;
  return {
    repo,
    target,
    key: row.key,
    questionId: row.inbox.questionId,
    optionVersion: row.inbox.optionVersion,
    receiver: row.inbox.receiver,
    actor: row.inbox.actor ?? null,
    evidence: row.inbox.evidence,
  };
}

function includeRow(
  row: DecisionRow,
  answeredKeys?: ReadonlySet<string>,
): boolean {
  return answeredKeys === undefined || answeredKeys.has(row.key);
}

type AnsweredKeys =
  | ReadonlySet<string>
  | ReadonlyMap<string, ReadonlySet<string>>;

function answeredForMember(
  answeredKeys: AnsweredKeys | undefined,
  member: string,
): ReadonlySet<string> | undefined {
  if (answeredKeys === undefined) return undefined;
  if ("get" in answeredKeys)
    return (answeredKeys as ReadonlyMap<string, ReadonlySet<string>>).get(
      member,
    );
  return answeredKeys as ReadonlySet<string>;
}

/** Durable Inbox bindings for decisions covered by `need` (excluding left-out group members and optionally narrowed to answered keys). */
export function confirmationBindings(
  need: NeedView,
  left: ReadonlySet<string> = new Set(),
  answeredKeys?: AnsweredKeys,
): ConfirmationBinding[] {
  if (need.group !== undefined) {
    return need.group.members
      .filter((member) => !left.has(member.rowKey))
      .flatMap((member) =>
        member.rows.flatMap((row) => {
          const memberKeys = answeredForMember(answeredKeys, member.rowKey);
          if (!includeRow(row, memberKeys)) return [];
          const binding = bindingOf(member.repo, member.target, row);
          return binding === null ? [] : [binding];
        }),
      );
  }
  return need.rows.flatMap((row) => {
    const individualKeys =
      answeredKeys !== undefined && "get" in answeredKeys
        ? undefined
        : (answeredKeys as ReadonlySet<string> | undefined);
    if (!includeRow(row, individualKeys)) return [];
    const binding = bindingOf(need.repo, need.target, row);
    return binding === null ? [] : [binding];
  });
}

export function confirmationSignature(
  need: NeedView,
  answers: RowAnswer[],
  credential: string,
  /** On a question group's card, the targets left out: the targets an answer covers are part of what was confirmed. */
  left: ReadonlySet<string> = new Set(),
): string {
  return JSON.stringify({
    group: need.group?.members
      .filter((m) => !left.has(m.rowKey))
      .map((m) => ({
        card: m.rowKey,
        url: m.url,
        to: m.send,
        rows: m.rows.map(confirmed),
      })),
    repo: need.repo,
    target: need.target,
    url: need.url,
    to: need.send,
    credential,
    bindings: confirmationBindings(need, left).map((binding) => ({
      repo: binding.repo,
      target: binding.target,
      key: binding.key,
      questionId: binding.questionId,
      optionVersion: binding.optionVersion,
      receiver: binding.receiver,
      actor: binding.actor,
      evidence: binding.evidence,
    })),
    rows: need.rows.map(confirmed),
    answers: answers.map((a) => ({
      active: a.active,
      pick: a.pick?.name,
      note: a.note,
      free: a.free,
    })),
  });
}

/** Every Send confirms; Copy confirms only guarded picks. */
export function needsConfirmation(
  how: "send" | "copy",
  guarded: number,
): boolean {
  return how === "send" || guarded > 0;
}
