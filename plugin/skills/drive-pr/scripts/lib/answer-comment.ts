/** The drive reads a person's forge comment and its optional drive-answer record. */
import { ANSWER_TEXT_MAX } from "../../../../shared/decisions/answer-limits.ts";
import { answerTextFault } from "../../../../shared/decisions/answer-text.ts";
import {
  answerLine,
  structuredAnswerText,
  type WrittenChoice,
} from "../../../../shared/decision-card.ts";

export {
  ANSWER_KIND,
  answerComment,
  type StructuredParts,
  withoutAnswerRecord,
} from "../../../../shared/decisions/answer-record.ts";
/** The longest answer, in characters: a sentence or two, which every pass's notice carries whole. */
export { ANSWER_TEXT_MAX, answerTextFault };
/** The answer line and a structured answer's text are written as the dashboard's card writes them (`shared/decision-card.ts`). */
export { answerLine, structuredAnswerText, type WrittenChoice };
