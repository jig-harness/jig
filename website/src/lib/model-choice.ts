/**
 * Which level of model an issue gets, as the figure on Models and learning
 * lets a reader try it: Jig's default routing rules (plugin/CONFIGURATION.md
 * § routing) without a repository's own changes. model-choice.test.ts holds
 * every combination against the rules do-item derives a route with.
 */
import type { Effort, Tier } from "../../../plugin/shared/pickup/routing.ts";

export const KINDS = [
  { id: "task", name: "Routine task" },
  { id: "bug", name: "Bug fix" },
  { id: "improvement", name: "Improvement" },
  { id: "feature", name: "Feature" },
  { id: "spike", name: "Research" },
  { id: "unknown", name: "Not given" },
] as const;
export type Kind = (typeof KINDS)[number]["id"];

export const SIZES = ["XS", "S", "M", "L", "XL"] as const;
export type Size = (typeof SIZES)[number];

export interface Issue {
  kind: Kind;
  size: Size;
  /** It carries one of the labels that make any issue complex. */
  sensitive: boolean;
  /** It touches an area whose review is mandatory. */
  review: boolean;
}

/** Why an issue gets its level, in the order the rules decide. */
export const REASONS = {
  task: {
    level: "simple",
    title: "A simple issue",
    text: "A routine task is mechanical work. Up to size L it gets the lowest level.",
  },
  code: {
    level: "standard",
    title: "A standard issue",
    text: "A bug fix, an improvement or a feature gets the middle level up to size M.",
  },
  hugeTask: {
    level: "standard",
    title: "A standard issue",
    text: "At size XL a routine task moves up from the lowest level to the middle one.",
  },
  largeCode: {
    level: "complex",
    title: "A complex issue",
    text: "From size L, a bug fix, an improvement or a feature gets the highest level.",
  },
  research: {
    level: "complex",
    title: "A complex issue",
    text: "Research ends in a decision. It gets the highest level at any size.",
  },
  unknown: {
    level: "complex",
    title: "A complex issue",
    text: "Nobody has said what kind of work this is, so Jig takes the highest level.",
  },
  sensitive: {
    level: "complex",
    title: "A complex issue",
    text: "It changes a database, a public interface or how personal data is used. That alone puts it on the highest level.",
  },
} as const satisfies Record<
  string,
  { level: Tier; title: string; text: string }
>;
export type Reason = keyof typeof REASONS;

export const EFFORTS = [
  "low",
  "medium",
  "high",
  "max",
] as const satisfies readonly Effort[];

/** What raised the effort above where the kind of work starts it. */
export const RAISES = {
  none: "The kind of work decides how much the model is asked to think.",
  size: "Size L or XL adds one step.",
  review: "The required review adds one step.",
  both: "The size and the required review each add one step, up to the highest.",
} as const;
export type Raise = keyof typeof RAISES;

const BASE: Readonly<Record<Kind, number>> = {
  task: 0,
  bug: 1,
  improvement: 1,
  feature: 2,
  spike: 2,
  unknown: 2,
};

const isLarge = (size: Size) => size === "L" || size === "XL";

function reasonOf({ kind, size, sensitive }: Issue): Reason {
  if (sensitive) return "sensitive";
  if (kind === "unknown") return "unknown";
  if (kind === "spike") return "research";
  if (kind === "task") return size === "XL" ? "hugeTask" : "task";
  return isLarge(size) ? "largeCode" : "code";
}

export function choiceOf(issue: Issue): {
  reason: Reason;
  level: Tier;
  effort: Effort;
  raise: Raise;
} {
  const large = isLarge(issue.size);
  const reason = reasonOf(issue);
  const step = BASE[issue.kind] + Number(large) + Number(issue.review);
  const raise = large
    ? issue.review
      ? "both"
      : "size"
    : issue.review
      ? "review"
      : "none";
  return {
    reason,
    level: REASONS[reason].level,
    effort: EFFORTS[Math.min(step, EFFORTS.length - 1)] ?? "max",
    raise,
  };
}

/** The issues the figure goes through while nobody touches it. */
export const SHOWN: readonly Issue[] = [
  { kind: "bug", size: "S", sensitive: false, review: false },
  { kind: "feature", size: "L", sensitive: false, review: false },
  { kind: "task", size: "M", sensitive: false, review: false },
  { kind: "improvement", size: "S", sensitive: true, review: true },
];
