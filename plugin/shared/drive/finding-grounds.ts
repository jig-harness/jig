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
 * posts prose relies on the triaging pass for a positive reading.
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

/** Read a labelled field or its immediate continuation in Markdown. */
function labelledGrounds(
  text: string,
): Partial<Record<GroundName, GroundStatus>> {
  const found: Partial<Record<GroundName, GroundStatus>> = {};
  let pending: GroundName | undefined;
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.replace(/\*\*|__/g, "").replace(/^\s*[-*+]\s+/, "");
    const colon = stripped.indexOf(":");
    const label = colon > 0 ? stripped.slice(0, colon).trim() : "";
    const name = LABELS.find(([pattern]) => pattern.test(label))?.[1];
    const field = name ?? pending;
    const raw = name === undefined ? stripped : stripped.slice(colon + 1);
    pending = raw.trim() === "" ? name : undefined;
    if (field !== undefined && found[field] !== "present")
      found[field] = labelValue(raw);
  }
  return found;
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
    where: labelled.where ?? "absent",
    what: labelled.what ?? "absent",
    when: labelled.when ?? "absent",
    soWhat: labelled.soWhat ?? "absent",
  };
  if (GROUND_NAMES.every((name) => grounds[name] === "present"))
    return { status: "present", grounds };
  if (GROUND_NAMES.every((name) => grounds[name] === "unreadable"))
    return unreadableGrounds();
  return { status: "absent", grounds };
}
