/**
 * The grounds a review finding must show to be treated as blocking: **where**
 * (a concrete location), **what** (the code or text quoted), **when** (the
 * input, state or sequence that triggers it) and **so what** (the consequence
 * a user or operator would see).
 *
 * A finding reads one of three states: `present` when all four grounds are
 * shown, `absent` when the text can be read and at least one ground is
 * missing, and `unreadable` when there is no readable finding text at all
 * (a missing or truncated body, or the explicit `unreadable` marker). Missing
 * or unreadable grounds are never read as present, so recall comes first:
 * recording never lowers a severity.
 *
 * A reviewer may emit the grounds as labelled fields (`Where:`, `What:`,
 * `When:`, `So what:`), which this reader reads directly. A reviewer that
 * posts prose is read by the triaging pass, which records its reading; the
 * prose cues below are a conservative fallback and a positive reading only.
 */
import { isRecord } from "../guards.ts";

/** The four grounds, in reading order. */
export const GROUND_NAMES = ["where", "what", "when", "soWhat"] as const;

export type GroundName = (typeof GROUND_NAMES)[number];

/** One ground's reading, or the whole finding's when the text is unreadable. */
export type GroundStatus = "present" | "absent" | "unreadable";

export interface FindingGrounds {
  /**
   * `present` only when all four grounds are present; `absent` when the text
   * is readable and at least one is missing; `unreadable` when the text itself
   * cannot be read.
   */
  status: GroundStatus;
  grounds: Record<GroundName, GroundStatus>;
}

/** A finding that claimed `high` or `blocker`, with its grounds reading beside it. */
export interface SevereFindingGrounds extends FindingGrounds {
  severity: "high" | "blocker";
}

/** Whether `severity` is one whose finding the grounds are recorded for. */
export function isSevereSeverity(
  severity: string,
): severity is "high" | "blocker" {
  return severity === "high" || severity === "blocker";
}

/** The next severity down, one step: `blocker` → `high`, `high` → `medium`; others unchanged. */
export function lowerSeverity(severity: string): string {
  if (severity === "blocker") return "high";
  if (severity === "high") return "medium";
  return severity;
}

function reading(status: GroundStatus, each: GroundStatus): FindingGrounds {
  return {
    status,
    grounds: {
      where: each,
      what: each,
      when: each,
      soWhat: each,
    },
  };
}

/** Every ground unreadable: the finding's text could not be read. */
export function unreadableGrounds(): FindingGrounds {
  return reading("unreadable", "unreadable");
}

/** The reading a triaging pass records for an overall status it judged from prose. */
export function groundsForStatus(status: GroundStatus): FindingGrounds {
  return status === "present"
    ? reading("present", "present")
    : status === "absent"
      ? reading("absent", "absent")
      : unreadableGrounds();
}

export function isGroundStatus(value: unknown): value is GroundStatus {
  return value === "present" || value === "absent" || value === "unreadable";
}

export function isFindingGrounds(value: unknown): value is FindingGrounds {
  if (!isRecord(value) || !isGroundStatus(value.status)) return false;
  const grounds = value.grounds;
  if (!isRecord(grounds)) return false;
  if (!GROUND_NAMES.every((name) => isGroundStatus(grounds[name])))
    return false;
  const present = GROUND_NAMES.every((name) => grounds[name] === "present");
  const unreadable = GROUND_NAMES.every(
    (name) => grounds[name] === "unreadable",
  );
  return (
    (value.status === "present" && present) ||
    (value.status === "absent" && !present && !unreadable) ||
    (value.status === "unreadable" && unreadable)
  );
}

export function isSevereFindingGrounds(
  value: unknown,
): value is SevereFindingGrounds {
  return (
    isRecord(value) &&
    (value.severity === "high" || value.severity === "blocker") &&
    isFindingGrounds(value)
  );
}

/** The explicit marker a reviewer or text can carry when it cannot be read. */
const UNREADABLE_MARKER = /\[finding-grounds:\s*unreadable\]/i;

const LABELS: ReadonlyArray<[RegExp, GroundName]> = [
  [/^(?:where|location)$/i, "where"],
  [/^(?:what|quote|evidence)$/i, "what"],
  [/^(?:when|trigger)$/i, "when"],
  [/^(?:so[\s-]*what|sowhat|consequence|impact)$/i, "soWhat"],
];

/** A labelled field's value, or `null` when the value is blank or says unreadable. */
function labelValue(raw: string): string | null {
  const text = raw.trim();
  if (text === "" || /^\(?unreadable\)?$/i.test(text)) return null;
  return text;
}

/**
 * The grounds this text states as labelled fields: `Where:`, `What:`, `When:`
 * and `So what:`, with Markdown emphasis and a list bullet allowed around the
 * label. A field with blank or `unreadable` content is not present.
 */
function labelledGrounds(text: string): Partial<Record<GroundName, true>> {
  const found: Partial<Record<GroundName, true>> = {};
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.replace(/\*\*|__/g, "").replace(/^\s*[-*+]\s+/, "");
    const colon = stripped.indexOf(":");
    if (colon < 1) continue;
    const label = stripped.slice(0, colon).trim();
    const match = LABELS.find(([pattern]) => pattern.test(label));
    if (match === undefined) continue;
    if (labelValue(stripped.slice(colon + 1)) !== null) found[match[1]] = true;
  }
  return found;
}

const FILE_PATH =
  /(?:^|[\s(`'"[])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?(?=[\s)`'",;:]|$)/;
const LINE_REF = /(?:^|[\s(`'[])(?:line|lines)\s+\d+|#L\d+/i;
const CODE_FENCE = /```[\s\S]+?```/;
const CODE_SPAN = /`[^`\n]*[^\s`][^`\n]*`/;
const QUOTE_BLOCK = /^\s*>\s+\S/m;
const TRIGGER_CUE =
  /\b(?:when|whenever|if|after|once|given|while|trigger(?:s|ed|ing)?|input|state|sequence|call(?:s|ed)?\s+with|pass(?:es|ed)?|receiv(?:es|ed|ing)|request(?:s|ed)?)\b/i;
const CONSEQUENCE_CUE =
  /\b(?:consequence|impact|result(?:s|ing)?|caus(?:e|es|ing)|leads?\s+to|breaks?|crashes?|panics?|throws?|fails?|corrupt(?:s|ed|ing)?|loses?|data loss|wrong|incorrect|silently|security|vulnerab(?:le|ility)|user(?:s)? (?:see|sees|would)|operator)\b/i;

function proseWhere(text: string): boolean {
  return FILE_PATH.test(text) || LINE_REF.test(text);
}

function proseWhat(text: string): boolean {
  return (
    CODE_FENCE.test(text) || CODE_SPAN.test(text) || QUOTE_BLOCK.test(text)
  );
}

/**
 * Read the four grounds from one finding's text. A missing, blank or
 * unreadable body is `unreadable`; readable text is `present` only when all
 * four grounds are found, and `absent` otherwise.
 */
export function readFindingGrounds(text: unknown): FindingGrounds {
  if (
    typeof text !== "string" ||
    text.trim() === "" ||
    UNREADABLE_MARKER.test(text)
  )
    return unreadableGrounds();
  const labelled = labelledGrounds(text);
  const grounds: Record<GroundName, GroundStatus> = {
    where: labelled.where || proseWhere(text) ? "present" : "absent",
    what: labelled.what || proseWhat(text) ? "present" : "absent",
    when: labelled.when || TRIGGER_CUE.test(text) ? "present" : "absent",
    soWhat:
      labelled.soWhat || CONSEQUENCE_CUE.test(text) ? "present" : "absent",
  };
  const allPresent = GROUND_NAMES.every((name) => grounds[name] === "present");
  return { status: allPresent ? "present" : "absent", grounds };
}
