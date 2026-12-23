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
const GROUND_NAMES = ["where", "what", "when", "soWhat"] as const;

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

/** A value that names no ground: a placeholder rather than evidence. */
const PLACEHOLDER = /^\(?(?:tbd|todo|n\/?a|none|unknown|\?+|-+|…|\.\.\.)\)?$/i;

/**
 * A labelled field's reading: `unreadable` when it says so, `absent` when it
 * is blank or a placeholder, `present` otherwise.
 */
function labelValue(raw: string): GroundStatus {
  const text = raw.trim();
  if (/^\(?unreadable\)?$/i.test(text)) return "unreadable";
  if (text === "" || PLACEHOLDER.test(text)) return "absent";
  return "present";
}

/**
 * The grounds this text states as labelled fields: `Where:`, `What:`, `When:`
 * and `So what:`, with Markdown emphasis and a list bullet allowed around the
 * label. A labelled field decides its ground: blank or placeholder content is
 * absent and `unreadable` content stays unreadable, never filled in from the
 * prose around it. A present field wins over a later blank one.
 */
function labelledGrounds(
  text: string,
): Partial<Record<GroundName, GroundStatus>> {
  const found: Partial<Record<GroundName, GroundStatus>> = {};
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.replace(/\*\*|__/g, "").replace(/^\s*[-*+]\s+/, "");
    const colon = stripped.indexOf(":");
    if (colon < 1) continue;
    const label = stripped.slice(0, colon).trim();
    const match = LABELS.find(([pattern]) => pattern.test(label));
    if (match === undefined) continue;
    const value = labelValue(stripped.slice(colon + 1));
    if (found[match[1]] !== "present") found[match[1]] = value;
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
  const prose = (found: boolean): GroundStatus =>
    found ? "present" : "absent";
  const grounds: Record<GroundName, GroundStatus> = {
    where: labelled.where ?? prose(proseWhere(text)),
    what: labelled.what ?? prose(proseWhat(text)),
    when: labelled.when ?? prose(TRIGGER_CUE.test(text)),
    soWhat: labelled.soWhat ?? prose(CONSEQUENCE_CUE.test(text)),
  };
  if (GROUND_NAMES.every((name) => grounds[name] === "present"))
    return { status: "present", grounds };
  if (GROUND_NAMES.every((name) => grounds[name] === "unreadable"))
    return unreadableGrounds();
  return { status: "absent", grounds };
}
