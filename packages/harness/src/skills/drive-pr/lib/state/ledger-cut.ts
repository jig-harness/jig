/**
 * How a drive ledger (`ledger.ts`) is cut to the forge's comment limit, in
 * the order of what a drive can do without: the round records, CI telemetry
 * and older stops' finish details, then the resolved parks' receipts, held
 * items' outcomes, the narrative and the rounds' paths, and last the visible
 * list of parked decisions (the data keeps every one).
 */
import { withTelemetryCut } from "./ci-actions.ts";
import { withOlderFinishesCut } from "./events.ts";
import type { Ledger } from "./ledger.ts";
import {
  cutRoundPathsToFit,
  OLDER_ROUND_PATHS_CUT,
  ROUND_PATHS_CUT,
} from "./ledger-churn.ts";
import {
  cutRoundEvidenceToFit,
  OLDER_ROUND_EVIDENCE_CUT,
  ROUND_EVIDENCE_CUT,
} from "./ledger-round-evidence.ts";
import {
  cutSummaryAnswersToFit,
  OLDER_SUMMARY_ANSWERS_CUT,
  SUMMARY_ANSWERS_CUT,
} from "./summary-answer-model.ts";
import { renderRoundsFirst } from "./ledger-rounds.ts";

/** What `cut` names when the size cut dropped receipts: all of them, or the older ones. Readers treat either as an incomplete read of the receipts. */
export const RESOLVED_PARKS_CUT = "the resolved parks";
export const OLDER_PARKS_CUT = "the older resolved parks";
/** What `cut` names when the body shows no list of the parked decisions. */
export const PARKED_LIST_CUT = "the visible list of parked decisions";

/** The losses a state already carries, which stay named whatever a render drops. */
const CARRIED_CUTS: readonly string[] = [
  RESOLVED_PARKS_CUT,
  OLDER_PARKS_CUT,
  ROUND_PATHS_CUT,
  OLDER_ROUND_PATHS_CUT,
  ROUND_EVIDENCE_CUT,
  OLDER_ROUND_EVIDENCE_CUT,
  SUMMARY_ANSWERS_CUT,
  OLDER_SUMMARY_ANSWERS_CUT,
];

export interface RenderedLedger {
  body: string;
  ledger: Ledger;
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** `ledger` losing one more thing each time, up to the rounds' paths. */
function* smaller(ledger: Ledger): Generator<Ledger> {
  yield ledger;
  let l = withTelemetryCut(ledger);
  yield l;
  l = withOlderFinishesCut(l);
  yield l;
  const receipts = l.resolvedParks ?? [];
  const beforeReceipts = l;
  // The oldest receipts go first: the newest are the ones no tick has read.
  for (let keep = receipts.length - 1; keep >= 0; keep--) {
    l = {
      ...l,
      resolvedParks: receipts.slice(receipts.length - keep),
      cut: [
        ...beforeReceipts.cut,
        keep === 0 ? RESOLVED_PARKS_CUT : OLDER_PARKS_CUT,
      ],
    };
    yield l;
  }
  l = {
    ...l,
    held: l.held.map(({ outcome: _dropped, reason: _answer, ...rest }) => rest),
    cut: [...l.cut, "held items' outcomes"],
  };
  yield l;
  yield { ...l, narrative: [], cut: [...l.cut, "the narrative"] };
}

/**
 * `ledger` as `render` gives it, cut until it has at most `limit` bytes, or
 * why it cannot be.
 */
export function cutToFit(
  ledger: Ledger,
  limit: number,
  render: (l: Ledger) => string,
): RenderedLedger | { error: string } {
  const fits = (l: Ledger): RenderedLedger | null => {
    const body = render(l);
    return bytes(body) <= limit ? { body, ledger: l } : null;
  };
  const withoutRounds = (plain: Ledger) => {
    let last = plain;
    for (last of smaller(plain)) {
      const fitted = fits(last);
      if (fitted !== null) return fitted;
    }
    const paths = cutRoundPathsToFit(last, limit, (l) => {
      const body = render(l);
      return { body, bytes: bytes(body) };
    });
    if ("body" in paths) return paths;
    const evidence = cutRoundEvidenceToFit(paths.ledger, limit, (l) => {
      const body = render(l);
      return { body, bytes: bytes(body) };
    });
    if ("body" in evidence) return evidence;
    const answers = cutSummaryAnswersToFit(evidence.ledger, limit, (l) => {
      const body = render(l);
      return { body, bytes: bytes(body) };
    });
    if ("body" in answers) return answers;
    const l = {
      ...answers.ledger,
      cut: [...answers.ledger.cut, PARKED_LIST_CUT],
    };
    return (
      fits(l) ?? {
        error: `the parked decisions alone need ${bytes(render(l))} bytes, exceeding the forge's ${limit}-byte comment limit; the ledger was not written`,
      }
    );
  };
  const cut = ledger.cut.filter((c) => CARRIED_CUTS.includes(c));
  return renderRoundsFirst({ ...ledger, cut }, fits, withoutRounds);
}
