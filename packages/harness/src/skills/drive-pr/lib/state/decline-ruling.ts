/**
 * Whether a drive may decline a finding: the rule, over facts already read.
 *
 * A `rejected` or `wont-fix` answer to a blocker or high finding needs a
 * decision that is not the answering pass's own claim:
 *
 *  1. a person's answer on the thread, their last word there, carrying the
 *     same outcome and newer than the severe words;
 *  2. the review arbiter's ruling (`rulings.ts`) with that very verdict,
 *     naming who ruled and when the context it weighed was gathered, with no
 *     word of a person and no severe finding posted or edited since.
 *
 * The severity is the strongest any comment of the thread states by the
 * configured formats, never the pass's: a comment is one finding, read from
 * its first block, so a quoted word further down states nothing. A finding
 * comment another login edited counts as severe whatever it says now. One
 * whose severity no format reads is admitted and listed as such.
 */
import { qualifyingOutcome } from "../../../../shared/drive/outcome.ts";
import {
  hasSeverityFormat,
  normalizeLogin,
  severityFormats,
  severityOf,
} from "../../../../../../../plugin/shared/drive/severity-formats.ts";
import {
  isRecord,
  valueAt,
} from "../../../../../../../plugin/shared/guards.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import type { ArbiterRuling } from "./rulings.ts";
import type {
  DeclineOutcome,
  RecordedSeverity,
  RuledBy,
} from "./severe-decline-model.ts";

/** One comment of a thread, as the rule reads it. */
export interface DeclineComment {
  login: string;
  /** The forge's account type for the author. */
  type: string;
  body: string;
  url: string;
  at: string;
  editedAt: string | null;
  /** Who last edited it; empty when an edit names nobody. */
  editor: string | null;
  /**
   * A person's words: a user who may write to the repository, no hidden
   * marker, and not a comment this machine's scripts posted. `null` when the
   * permission could not be read, which counts as a person's new words and
   * never as a person's decision.
   */
  person: boolean | null;
  /** Human context can be newer even when its author cannot decide the finding. */
  human?: boolean;
}

/** What the finding says about itself. */
export interface FindingFacts {
  severity: RecordedSeverity | "medium" | "low";
  /** When its severe words were last posted or edited, in ms; `-Infinity` for none. */
  since: number;
  url: string;
  comments: readonly DeclineComment[];
}

/** Who decided the decline, or why it is refused. */
export type DeclineVerdict =
  | { admitted: true; ruledBy?: RuledBy; answerUrl?: string }
  | { admitted: false; owed: boolean; why: string };

const STRENGTH = {
  unknown: 0,
  low: 1,
  medium: 2,
  edited: 3,
  high: 4,
  blocker: 5,
} as const;

export function needsRuling(severity: FindingFacts["severity"]): boolean {
  return STRENGTH[severity] >= STRENGTH.edited;
}

/** GitHub's times have whole seconds: one names the second it starts. */
const SECOND = 999;

/** When `c` was last written, in ms; a time that does not parse is now. */
function lastWritten(c: Pick<DeclineComment, "at" | "editedAt">): number {
  const times = [c.at, c.editedAt ?? c.at].map(parseMs);
  return times.some(Number.isNaN)
    ? Number.POSITIVE_INFINITY
    : Math.max(...times);
}

export type FindingWords = Pick<
  DeclineComment,
  "login" | "type" | "body" | "editedAt" | "editor"
>;

export function isForgeDateTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(parseMs(value))
  );
}

/** The account GitHub shows in place of a deleted one. */
const GHOST = { login: "ghost", __typename: "User" };

/** Explicit null is the forge's evidence of no edit, no named editor or a deleted author. */
export function findingWords(raw: unknown): FindingWords | null {
  if (!isRecord(raw)) return null;
  const { body, lastEditedAt: editedAt } = raw;
  // GitHub names no author once the account is deleted: an unknown person.
  const author = raw.author === null ? GHOST : raw.author;
  const login = valueAt(author, "login");
  const type = valueAt(author, "__typename");
  const editor = raw.editor === null ? null : valueAt(raw, "editor", "login");
  if (
    typeof body !== "string" ||
    typeof login !== "string" ||
    login === "" ||
    typeof type !== "string" ||
    type === "" ||
    (editedAt !== null && !isForgeDateTime(editedAt)) ||
    (editor !== null && (typeof editor !== "string" || editor === ""))
  )
    return null;
  return { login, type, body, editedAt, editor };
}

export function editedByAnother(c: FindingWords): boolean {
  return (
    c.editedAt !== null &&
    normalizeLogin(c.editor ?? "") !== normalizeLogin(c.login)
  );
}

/** One comment's severity: its own words, or `edited` when they no longer are and claim less than high. */
export function severityOfComment(c: FindingWords): FindingFacts["severity"] {
  const stated = severityOf(c.body, c.login);
  // A reviewer may post from a user account; its format names its login.
  return c.type === "Bot" || hasSeverityFormat(c.login, severityFormats())
    ? severityAfterEdit(stated, editedByAnother(c))
    : stated;
}

/** A severity a reviewer's text states, or `edited` when another login edited the text. */
export const severityAfterEdit = (
  stated: FindingFacts["severity"],
  edited: boolean,
): FindingFacts["severity"] =>
  edited && !needsRuling(stated) ? "edited" : stated;

/** The facts of a thread: its strongest severity, and when it was last stated. */
export function threadFacts(comments: readonly DeclineComment[]): FindingFacts {
  let severity: FindingFacts["severity"] = "unknown";
  let since = Number.NEGATIVE_INFINITY;
  let url = comments[0]?.url ?? "";
  for (const c of comments) {
    const stated = severityOfComment(c);
    if (needsRuling(stated)) since = Math.max(since, lastWritten(c));
    if (STRENGTH[stated] <= STRENGTH[severity]) continue;
    severity = stated;
    url = c.url;
  }
  return { severity, since, url, comments };
}

const humanWord = (c: DeclineComment): boolean =>
  c.human === true || c.person !== false;

/** A person's own last word on the thread, when it carries `outcome` and answers the severe words. */
function personsReply(
  facts: FindingFacts,
  outcome: DeclineOutcome,
): DeclineVerdict | null {
  const last = facts.comments.slice(1).findLast(humanWord);
  if (
    last?.person !== true ||
    editedByAnother(last) ||
    qualifyingOutcome(last.body)?.outcome !== outcome ||
    !(parseMs(last.at) > facts.since)
  )
    return null;
  return { admitted: true, ruledBy: "person", answerUrl: last.url };
}

/** Whether a person wrote anything the time `ms` does not cover. */
function personSince(facts: FindingFacts, ms: number, slack: number): boolean {
  return facts.comments.some(
    (c) => humanWord(c) && !(lastWritten(c) + slack <= ms),
  );
}

const owes = (why: string): DeclineVerdict => ({
  admitted: false,
  owed: true,
  why,
});

/** The ruling's verdict as a refusal names it. */
const verdictName = (r: ArbiterRuling): string =>
  `'${r.verdict}'${r.class === undefined ? "" : ` (class '${r.class}')`}`;

export function staleContext(
  facts: FindingFacts,
  context: number,
): string | null {
  if (!Number.isFinite(facts.since))
    return "the forge did not establish when the severe finding was last edited";
  if (!(facts.since + SECOND <= context))
    return "the finding was posted or edited after the context the recorded ruling weighed";
  if (personSince(facts, context, SECOND))
    return "a person wrote on the thread after the context the recorded ruling weighed";
  return null;
}

/** The recorded ruling's word on the decline. */
function ruled(
  facts: FindingFacts,
  ruling: ArbiterRuling | undefined,
  outcome: DeclineOutcome,
): DeclineVerdict {
  if (ruling === undefined)
    return owes("no ruling of the review arbiter is recorded on it");
  if (ruling.ruledBy !== "arbiter" && ruling.ruledBy !== "session")
    return owes("the recorded ruling does not say who ruled (ruledBy)");
  const context = parseMs(ruling.contextAt ?? "");
  if (Number.isNaN(context))
    return owes(
      "the recorded ruling does not say when its context was gathered (contextAt)",
    );
  const stale = staleContext(facts, context);
  if (stale !== null) return owes(stale);
  if (ruling.verdict !== outcome)
    return {
      admitted: false,
      // An escalation is no answer yet: the finding still waits for a person's.
      owed: ruling.verdict === "escalate",
      why: `the recorded ruling is ${verdictName(ruling)}, not '${outcome}': act on that ruling`,
    };
  return { admitted: true, ruledBy: ruling.ruledBy };
}

/** Whether `outcome` may answer the finding `key`, and on whose word. */
export function judgeDecline(
  facts: FindingFacts,
  key: string,
  outcome: DeclineOutcome,
  state: {
    rulings?: readonly ArbiterRuling[];
  },
): DeclineVerdict {
  if (!needsRuling(facts.severity)) return { admitted: true };
  return (
    personsReply(facts, outcome) ??
    ruled(
      facts,
      (state.rulings ?? []).find((r) => r.key === key),
      outcome,
    )
  );
}
