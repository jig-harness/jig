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
import { setPersonPickupHold } from "./person-pickup-holds.ts";
import { parsePickupPr } from "./pickup-condition.ts";
import type { ActedAnswer, AnswerRow } from "./station-answer-store.ts";
import type { StationPorts } from "./station-answers.ts";
import type { Action } from "./types.ts";

const refused = (reason: string) => failed("refused", reason);

function evidenceText(action: Action, field: string): string | null {
  const value = action.evidence[field];
  return typeof value === "string" && value !== "" ? value : null;
}

export function pickupWaitPr(
  decision: LineDecision,
  answer: PendingAnswer,
): string | undefined {
  if (
    decision.answer?.station !== "pickup" ||
    decision.answer.framedBy !== "session"
  )
    return undefined;
  return /^wait for (?:pr )?(#[1-9]\d*) to merge$/i.exec(
    answer.choice?.option ?? "",
  )?.[1];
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
  if (
    decision.answer?.station !== "pickup" ||
    decision.answer.framedBy !== "session"
  )
    return undefined;
  const name = answer.choice?.option;
  const option = decision.decision?.call.options.find((o) => o.name === name);
  const next: string | undefined = option?.next;
  if (next === undefined || next === "pass") return undefined;
  return next === "person" ? "person" : "hold";
}

/**
 * Hold the item for a person, as the chosen option says, then release the
 * ended pickup's record and claim, so the pickup that starts once a person
 * releases the hold is a fresh one. The hold is written first: no tick in
 * between can start a pass. A release that fails leaves the hold standing,
 * and the detail says so.
 */
export async function holdPickupForPerson(
  row: AnswerRow,
  action: Action,
  answer: PendingAnswer,
  kind: "hold" | "person",
  run: { ports: StationPorts; root: string | undefined },
): Promise<Outcome<string, "refused">> {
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
  const released = await run.ports.releasePickup(
    action.target,
    evidenceText(action, "record"),
  );
  return ok(
    released.ok
      ? `${what}; ${until}; ${released.value}`
      : `${what}; ${until}; its claim was not released: ${released.failure.reason}`,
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
