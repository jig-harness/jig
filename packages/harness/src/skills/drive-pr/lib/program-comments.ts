/**
 * Which comments of the pull request's conversation are a person's newer
 * word, for the ruling on a severe summary finding.
 *
 * Every comment by an account that is no bot is a person's word, also one
 * that quotes a marker of Jig's in its middle. The exceptions are what Jig
 * itself writes under the signed-in login, told by the whole form its writer
 * gives it, and the drive's ledger under any login, because each driver
 * rewrites the one ledger in place, whoever posted it first. An opening
 * marker alone proves nothing: words below the form, or an answer edited
 * after it was posted, are a person's.
 *
 * A person who types a comment in exactly Jig's form, under the signed-in
 * login or as a ledger under any, can't be told apart. Nor can words put into
 * a ready comment by editing it, because Jig edits that one itself.
 */
import {
  ADDRESSED_MARKER,
  ANSWER_VERIFIED_COMMENT,
} from "../../../../../../plugin/shared/summary-answer-blocks.ts";
import { outcomeOf } from "../../../../../../plugin/shared/review-summary/answer-markers.ts";
import { isReadyComment } from "./announce.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { LEDGER_DATA_OPEN, LEDGER_MARKER } from "./state/ledger-activity.ts";
import { CLAIM_MARKER, CLAIM_TEXT } from "./state/ledger-claims.ts";
import { FOLLOWUP_MARKER } from "../../../shared/records/followup-claims.ts";

const FOLLOWUP_TEXT =
  /^jig dispatch follow-up · (run: manual|record: \d{8}T\d{6}Z-[a-f\d]{8})( · outcome: (running|done|failed))?$/;

/** The line a claim shows a person, whole, by the marker it opens with. */
const CLAIMS: [string, (text: string) => boolean][] = [
  [CLAIM_MARKER, (text) => text === CLAIM_TEXT],
  [FOLLOWUP_MARKER, (text) => FOLLOWUP_TEXT.test(text)],
];

/** Whether `body` is a ledger from its marker to the end of its data, with nothing below. */
function isWholeLedger(body: string): boolean {
  const data = body.lastIndexOf(`\n${LEDGER_DATA_OPEN}\n`);
  return (
    body.startsWith(`${LEDGER_MARKER}\n**Drive ledger** · `) &&
    data > 0 &&
    body.indexOf("-->", data) === body.length - "-->".length
  );
}

/** A claim's data, as it stands below the marker. Its writer escapes `>`, so words beside it that show are a person's. */
const CLAIM_DATA = /^\n<!-- [a-z-]+\n[^\n>]*\n-->\n+/;

/** Whether `body` is a claim: its marker, its data and its one line. */
const isWholeClaim = (body: string): boolean =>
  CLAIMS.some(([marker, isText]) => {
    const below = body.slice(marker.length);
    const data = CLAIM_DATA.exec(below)?.[0] ?? "";
    return body.startsWith(marker) && isText(below.slice(data.length).trim());
  });

const ANSWER_END = new RegExp(
  `\\n<!-- ${ADDRESSED_MARKER}: [^\\s>]+ -->(?: ${ANSWER_VERIFIED_COMMENT})?\\s*$`,
);

/** A conversation comment, as far as this rule reads it. */
interface ConversationComment {
  body: string;
  user: { login: string; type?: string } | null;
  created_at?: string;
  updated_at?: string;
}

/** Whether `comment` is a person's word, in a conversation read as `self`. */
export function isPersonsWord(
  comment: ConversationComment,
  self: string | null,
): boolean {
  const { user } = comment;
  // A lone carriage return stays: GitHub shows a comment mark it splits, and the words in it.
  const body = comment.body.replaceAll("\r\n", "\n").trim();
  if (user?.type === "Bot" || isWholeLedger(body)) return false;
  if (self === null || user?.login.toLowerCase() !== self.toLowerCase())
    return true;
  return !(
    isWholeClaim(body) ||
    isReadyComment(body) ||
    (outcomeOf(body) !== null && ANSWER_END.test(body) && !wasEdited(comment))
  );
}

/** Jig never edits an answer, so an edited one holds somebody's words. */
const wasEdited = (c: ConversationComment): boolean =>
  parseMs(c.updated_at ?? "") - parseMs(c.created_at ?? "") > 0;
