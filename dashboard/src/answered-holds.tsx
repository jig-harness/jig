import { useId, useState } from "react";
import type {
  LineDecision,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  RESTORE_CARD_OPTION,
  stationOptionId,
  stationSendCommand,
} from "../../plugin/shared/decisions/station.ts";
import { CopyButton } from "./copy.tsx";

function HoldCommands({ decision }: { decision: LineDecision | undefined }) {
  const answer = decision?.answer;
  if (decision === undefined || answer === undefined) return null;
  const options = (decision.options ?? []).filter(
    (option) =>
      answer.framedBy !== "dispatcher" ||
      stationOptionId(option.name) !== "hold",
  );
  return (
    <div>
      {[RESTORE_CARD_OPTION, ...options.map((option) => option.name)].map(
        (option) => (
          <CopyButton
            key={option}
            label={option}
            aria={`Copy dry run for ${option}`}
            text={`${stationSendCommand(answer, decision.key, { form: "choose", option }, decision.digest)} --dry-run`}
          />
        ),
      )}
    </div>
  );
}

/**
 * The cards a person's answer hid while their facts stand, folded into one
 * quiet line with their count, so the notes never push the work down; the
 * line opens to one note per hidden card.
 */
export function AnsweredHolds({
  line,
}: {
  line: Pick<LineSnapshot, "answeredHolds">;
}) {
  const holds = line.answeredHolds ?? [];
  const [open, setOpen] = useState(false);
  const id = useId();
  if (holds.length === 0) return null;
  const hidden =
    holds.length === 1
      ? "1 card hidden by an answer"
      : `${holds.length} cards hidden by answers`;
  return (
    <div className="answeredHolds">
      <button
        className="heldToggle"
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {hidden} · {open ? "hide" : "show"}
      </button>
      <ul id={id} hidden={!open}>
        {holds.map((h) => (
          <li
            className="sm answeredHold"
            key={`${h.repo} ${h.target} ${h.need?.decisions[0]?.digest ?? ""}`}
          >
            <span>
              {h.repo} {h.target}: {h.need?.decisions[0]?.question ?? h.why}
            </span>
            {h.heldBy === undefined ? null : (
              <div>
                Hidden by {h.heldBy.author} at{" "}
                <time dateTime={h.heldBy.at}>{h.heldBy.at}</time>
                {h.heldBy.note === undefined ? null : ` · ${h.heldBy.note}`}
              </div>
            )}
            <HoldCommands decision={h.need?.decisions[0]} />
          </li>
        ))}
      </ul>
    </div>
  );
}
