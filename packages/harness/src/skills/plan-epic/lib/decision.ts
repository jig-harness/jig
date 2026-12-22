/**
 * A dispatched pass's approval rows as one parked decision
 * (`parked-decision/v1`, shared/decisions/park.ts). The pass applies the
 * rows that apply on their own and stops on the rest the way any dispatched
 * pass stops on a decision: it records the rows and their digest, a person
 * answers in a word, and the pass started on the answer runs `apply` with
 * the digest, which writes nothing if the epic moved since.
 *
 * Attempt 2 is the pass started on an answer after a second mismatch: the
 * digest the person approved no longer matched twice. It does not ask for a
 * third approval to chase an epic that keeps moving: it frames the epic as
 * moving too fast to plan unattended.
 */

import {
  checkParkedDecision,
  type ParkedDecision,
} from "../../../../../../plugin/shared/decisions/park.ts";
import { Defect } from "../../../../../../plugin/shared/errors.ts";
import { describeRow, digest } from "./changeset.ts";
import type { Changeset, Row } from "./model.ts";

/** The class of a decision only a person can take. */
const DECISION_CLASS = "human-decision";

const MAX_ROWS_SHOWN = 12;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What the pass writes before it parks, as the sentence `alreadyDone` is: the rows that apply on their own, and the section when apply writes it provisionally. */
function alreadyDone(written: readonly Row[]): string {
  if (written.length === 0)
    return "No row applies on its own, so the pass wrote nothing of its own before parking.";
  const section = written.some((r) => r.op.op === "renderPlan")
    ? " The plan section is written without the rows awaiting approval, and each child they touch is held as a human gate."
    : "";
  return `Before parking, the pass applies the ${plural(written.length, "row")} that apply on their own: ${written.map((r) => r.key).join(", ")}.${section}`;
}

function rowLines(cs: Changeset, gated: Changeset["rows"]): string[] {
  const shown = gated
    .slice(0, MAX_ROWS_SHOWN)
    .map((r) => describeRow(r, cs.epic));
  return gated.length > MAX_ROWS_SHOWN
    ? [
        ...shown,
        `and ${gated.length - MAX_ROWS_SHOWN} more rows in the changeset`,
      ]
    : shown;
}

function firstAttempt(cs: Changeset): ParkedDecision["call"] {
  const gated = cs.rows.filter((r) => r.needsApproval);
  const d = digest(cs);
  return {
    id: "a",
    question: `Approve the ${plural(gated.length, "plan change")} that need a person for epic ${cs.epic} (digest ${d})?`,
    options: [
      {
        id: "approve",
        name: "Approve as shown",
        summary: `A pass runs apply ${cs.epic} --plan <plan.json> --approve ${d}, which writes only under that digest and writes nothing if the epic moved since.`,
        pay: rowLines(cs, gated),
        next: "pass",
      },
      {
        id: "amend",
        name: "Amend",
        summary:
          "A person amends plan.json, or tells the planner what to change, and the planner proposes again.",
        pay: [
          "Nothing is written for these rows until a new proposal is approved.",
        ],
        next: "person",
      },
    ],
    recommended: "approve",
    why: `These are the planner's own proposal for the epic, each row with its reason, and approving writes only under digest ${d}.`,
  };
}

function secondAttempt(cs: Changeset): ParkedDecision["call"] {
  return {
    id: "a",
    question: `Epic ${cs.epic} moved under two approvals in a row, so should a person run the planner on it?`,
    options: [
      {
        id: "planner",
        name: "Run the planner",
        summary: `A person runs /jig:plan-epic ${cs.epic} and approves the rows with the epic in front of them.`,
        pay: ["A person's time, with the epic open."],
        next: "person",
      },
      {
        id: "hold",
        name: "Hold",
        summary: `The epic's plan stays as it is, and the dispatcher holds any child the plan does not list until a person plans ${cs.epic} again.`,
        pay: ["Children added to the epic wait; nothing is planned meanwhile."],
        next: "hold",
      },
    ],
    recommended: "planner",
    why: "The epic is moving too fast to plan unattended: the approval no longer matched the rows a second time.",
  };
}

/**
 * The parked decision for the changeset's approval rows; `written` is what
 * apply writes before it parks (`rowsToRun` over the changeset); `null` when none
 * awaits approval, so there is nothing to ask.
 */
export function approvalDecision(
  cs: Changeset,
  attempt: 1 | 2,
  written: readonly Row[],
): ParkedDecision | null {
  if (!cs.rows.some((r) => r.needsApproval)) return null;
  const decision: ParkedDecision = {
    schema: "parked-decision/v1",
    class: DECISION_CLASS,
    call: attempt === 1 ? firstAttempt(cs) : secondAttempt(cs),
    steps: [],
    alreadyDone: alreadyDone(written),
  };
  const problems = checkParkedDecision(decision, DECISION_CLASS);
  if (problems.length > 0)
    throw new Defect(
      `the approval decision does not pass the park's check:\n${problems.join("\n")}`,
    );
  return decision;
}
