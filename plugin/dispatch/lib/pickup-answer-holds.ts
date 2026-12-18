/**
 * The steps a person's answer to a pickup pass's own question takes when it
 * holds the item rather than starting another pass: a conditional hold for
 * an option worded "Wait for #N to merge", and a person's hold for an option
 * whose `next` is `hold` or `person` (`call.options[].next`); and
 * why such a need is quiet afterwards. `station-answers.ts` runs them.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { PendingAnswer } from "../../skills/drive-pr/scripts/lib/state/pass-handoff.ts";
import type { LineDecision } from "./dashboard-contract.ts";
import { pickupClaimed } from "./actions/pickup-hold.ts";
import { releaseNamedSiblings, wholeBatchQuestion } from "./batch-question.ts";
import { holdsItem } from "./launch-pickups.ts";
import { readEnded } from "./launches.ts";
import { setPersonPickupHold } from "./person-pickup-holds.ts";
import { parsePickupPr } from "../../shared/pickup-condition.ts";
import type { ActedAnswer, AnswerRow } from "./station-answer-store.ts";
import type {
  BatchContinuation,
  StationPorts,
  StepFailure,
} from "./station-answers.ts";
import type { Action } from "./types.ts";

const refused = (reason: string) => failed("refused", reason);

function evidenceText(action: Action, field: string): string | null {
  const value = action.evidence[field];
  return typeof value === "string" && value !== "" ? value : null;
}

/** The option a person chose in a pickup pass's own decision; `undefined` for any other decision or an option it does not list. */
function chosenSessionOption(decision: LineDecision, answer: PendingAnswer) {
  if (
    decision.answer?.station !== "pickup" ||
    decision.answer.framedBy !== "session"
  )
    return undefined;
  const name = answer.choice?.option;
  return decision.decision?.call.options.find((o) => o.name === name);
}

export function pickupWaitPr(
  decision: LineDecision,
  answer: PendingAnswer,
): string | undefined {
  const option = chosenSessionOption(decision, answer);
  // An option that names its step is carried out as that step says; the name rule is for legacy options without one.
  if (option === undefined || option.next !== undefined) return undefined;
  return /^wait for (?:pr )?(#[1-9]\d*) to merge$/i.exec(option.name)?.[1];
}

/**
 * For an answer to a pickup pass's own decision, the hold its chosen option
 * names (`next`: `hold`, or `person` for a person's next step), or
 * `undefined` for an option that starts another pass. An option that names
 * no step, or `pass`, starts one; any other value holds, so a step this
 * version does not know never starts a pass the option did not ask for.
 */
export function pickupHoldOf(
  decision: LineDecision,
  answer: PendingAnswer,
): "hold" | "person" | undefined {
  const option = chosenSessionOption(decision, answer);
  const next: string | undefined = option?.next;
  if (next === undefined || next === "pass") return undefined;
  return next === "person" ? "person" : "hold";
}

/**
 * The members of launch record `record` that releasing `item` frees besides
 * it, read as `releaseRecord` settles them: a whole-batch anchor frees the
 * members its pass never claimed, and the last named member of a named
 * question frees its unnamed siblings.
 */
function releasedSiblings(
  item: string,
  record: string | null,
  root: string | undefined,
  read: typeof readEnded,
): string[] {
  if (record === null) return [];
  const ended = root === undefined ? read(record) : read(record, root);
  if (ended === null) return [];
  const members = ended.record.batchItems?.map((i) => i.key) ?? [];
  if (!members.includes(item)) return [];
  const freed =
    wholeBatchQuestion(ended) && item === ended.record.item
      ? members.filter((m) => m === item || !pickupClaimed(ended.record, m))
      : releaseNamedSiblings(ended, [item]);
  return freed.filter((m) => m !== item);
}

/** The members a carried anchor's continuation may release: those its pass never claimed that the record still holds. */
function carriedCandidates(
  item: string,
  record: string,
  root: string | undefined,
  read: typeof readEnded,
): string[] {
  const ended = root === undefined ? read(record) : read(record, root);
  if (ended === null) return [];
  return (ended.record.batchItems ?? [])
    .map((i) => i.key)
    .filter(
      (m) =>
        m !== item &&
        !pickupClaimed(ended.record, m) &&
        holdsItem(ended.record, m),
    );
}

/** Hold each member for a person as the anchor is held; the first refusal. */
function holdMembers(
  repo: string,
  members: string[],
  by: string,
  root: string | undefined,
): Outcome<void, StepFailure> {
  for (const member of members) {
    const held = setPersonPickupHold(
      repo,
      member,
      { by, title: member, url: null },
      root,
    );
    if (!held.ok) return held;
  }
  return ok(undefined);
}

/** Release the members behind a carried anchor, holding each as the anchor is held. */
async function continueHeld(
  row: AnswerRow,
  action: Action,
  answer: PendingAnswer,
  record: string,
  lead: string,
  run: {
    ports: StationPorts;
    root: string | undefined;
    read: typeof readEnded;
  },
): Promise<Outcome<string | BatchContinuation, StepFailure>> {
  if (run.ports.continueBatch === undefined) return refused(lead);
  // The members the continuation may release carry no answer: each is held as the anchor is, before the release, so none can start a pickup before a person releases it, and a refused or interrupted answer is retried with the holds standing.
  const memberHold = holdMembers(
    row.repo,
    carriedCandidates(action.target, record, run.root, run.read),
    answer.author,
    run.root,
  );
  if (!memberHold.ok) return memberHold;
  const continued = await run.ports.continueBatch(action.target, record);
  if (!continued.ok) return continued;
  const members = continued.value.scope.join(", ");
  return ok({
    ...continued.value,
    detail: `${lead}; released ${members} from launch record ${record} and held ${continued.value.scope.length === 1 ? "it" : "each"} the same way`,
  });
}

/**
 * Hold the item for a person, as the chosen option says, then release the
 * ended pickup's record and claim, so the pickup that starts once a person
 * releases the hold is a fresh one. The hold is written first: no tick in
 * between can start a pass. A whole-batch question's anchor that an open
 * pull request carries goes on to the batch's other members, as any answer
 * to it does. A release that fails leaves the hold standing and refuses the
 * answer, so the person answers again: the hold is kept as it is and the
 * release is tried afresh. A note is refused, since a hold has no place to
 * keep one.
 */
export async function holdPickupForPerson(
  row: AnswerRow,
  action: Action,
  answer: PendingAnswer,
  kind: "hold" | "person",
  run: {
    ports: StationPorts;
    root: string | undefined;
    /** How an ended launch record is read; the tick's own reader unless a test supplies one. */
    read?: typeof readEnded;
  },
): Promise<Outcome<string | BatchContinuation, StepFailure>> {
  if (answer.choice?.note !== undefined)
    return refused("answer without a note to place this hold");
  const held = setPersonPickupHold(
    row.repo,
    action.target,
    {
      by: answer.author,
      title: evidenceText(action, "title") ?? action.target,
      url: evidenceText(action, "url"),
    },
    run.root,
  );
  if (!held.ok) return held;
  const what =
    kind === "person"
      ? `held ${action.target} for a person to take the next step`
      : `held ${action.target}`;
  const until = "no pickup starts until a person releases the hold";
  const record = evidenceText(action, "record");
  const read = run.read ?? readEnded;
  const siblings = releasedSiblings(action.target, record, run.root, read);
  // The release frees these siblings; each is held as the anchor is before it, so none can start a pickup in between.
  const siblingHold = holdMembers(row.repo, siblings, answer.author, run.root);
  if (!siblingHold.ok) return siblingHold;
  const released = await run.ports.releasePickup(action.target, record);
  if (released.ok) {
    const also =
      siblings.length === 0 ? "" : `; held ${siblings.join(", ")} the same way`;
    return ok(`${what}; ${until}; ${released.value}${also}`);
  }
  if (
    released.failure.code === "carried" &&
    record !== null &&
    run.ports.continueBatch !== undefined
  ) {
    return continueHeld(row, action, answer, record, `${what}; ${until}`, {
      ...run,
      read,
    });
  }
  return refused(
    `${what}; ${until}; its claim was not released: ${released.failure.reason}; answer again to try the release afresh`,
  );
}

export function holdPickupFromAnswer(
  row: AnswerRow,
  action: Action,
  answer: PendingAnswer,
  pr: string,
  root: string | undefined,
): Outcome<string, "refused"> {
  const number = parsePickupPr(pr);
  const resumeRecord = evidenceText(action, "record");
  if (number === null || resumeRecord === null)
    return refused(
      "the conditional hold needs a valid pull request and a pickup record",
    );
  if (answer.choice?.note !== undefined)
    return refused("answer without a note to place this conditional hold");
  const held = setPersonPickupHold(
    row.repo,
    action.target,
    {
      by: answer.author,
      title: evidenceText(action, "title") ?? action.target,
      url: evidenceText(action, "url"),
      condition: { kind: "pr-merged", pr: number },
      resumeRecord,
    },
    root,
  );
  return held.ok
    ? ok(`held ${action.target} until PR #${number} merges`)
    : held;
}

/** Why a pickup a person's answer held is quiet: the hold the step placed, and when it ends; `null` for any other step. */
export function pickupHeldWhy(acted: ActedAnswer | undefined): string | null {
  const detail = acted?.detail;
  if (acted === undefined || detail == null) return null;
  const chose = `${acted.author} chose ${acted.option}; ${detail}`;
  if (/^held .+ until PR #\d+ merges$/.test(detail))
    return `${chose}, and the pickup resumes when it merges`;
  return /^held .+; no pickup starts until/.test(detail) ? chose : null;
}
