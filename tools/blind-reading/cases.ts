/**
 * Freeze the historical sample: delegated-merge candidates where eligibility
 * is known, with each diff, description version and review matched to the
 * same head and time. A case missing required evidence is left out and its
 * reasons reported; a later edited description is never substituted for the
 * one in effect at the change's head and time.
 */
import { parseMs } from "../../plugin/shared/time.ts";
import { diffSize, parseDiff } from "./diff.ts";

export interface DescriptionVersion {
  head: string;
  at: number;
  text: string;
}

export interface Review {
  head: string;
  at: number;
  body: string;
}

export interface ContextSource {
  path: string;
  text: string;
}

export interface IssueContext {
  text: string;
  acceptanceCriteria: string[];
}

export interface Case {
  id: string;
  repo: string;
  number: number;
  head: string;
  base: string;
  /** The merged time, or the closed time for a candidate merged by no one. */
  at: number;
  merged: boolean;
  eligibility: "eligible" | "ineligible";
  known: boolean;
  diff: string;
  description: DescriptionVersion;
  descriptions: DescriptionVersion[];
  reviews: Review[];
  context: ContextSource[];
  issue: IssueContext;
  /** The change size in added and removed lines. */
  size: number;
}

/** One piece of evidence a case lacks, and why. */
export interface Missing {
  case: string;
  code: string;
  detail: string;
}

export interface Sample {
  /** Complete, matched cases, ordinary and known examples together. */
  cases: Case[];
  /** Evidence missing from cases left out of the sample. */
  missing: Missing[];
  counts: {
    candidates: number;
    included: number;
    excluded: number;
    unknownEligibility: number;
    editedLater: number;
    knownExamples: number;
    ordinary: number;
    eligible: number;
    ineligible: number;
  };
  /** Cases with a same-head description version written after the change. */
  editedLater: string[];
}

type Field = Record<string, unknown>;

function record(value: unknown): Field {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Field)
    : {};
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function instant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = parseMs(value);
  return Number.isFinite(ms) ? ms : null;
}

interface Parsed<T> {
  items: T[];
  bad: number;
}

function parseRecords<T>(
  value: unknown,
  read: (item: Field) => T | null,
): Parsed<T> {
  if (!Array.isArray(value)) return { items: [], bad: 0 };
  const items: T[] = [];
  let bad = 0;
  for (const raw of value) {
    const parsed = read(record(raw));
    if (parsed === null) bad += 1;
    else items.push(parsed);
  }
  return { items, bad };
}

function parseDescriptions(value: unknown): Parsed<DescriptionVersion> {
  return parseRecords(value, (item) => {
    const head = nonEmpty(item.head);
    const at = instant(item.at);
    const text = typeof item.text === "string" ? item.text : null;
    if (head === null || at === null || text === null) return null;
    return { head, at, text };
  });
}

function parseReviews(value: unknown): Parsed<Review> {
  return parseRecords(value, (item) => {
    const head = nonEmpty(item.head);
    const at = instant(item.at);
    const body = typeof item.body === "string" ? item.body : null;
    if (head === null || at === null || body === null) return null;
    return { head, at, body };
  });
}

function parseContext(value: unknown): ContextSource[] {
  if (!Array.isArray(value)) return [];
  const sources: ContextSource[] = [];
  for (const raw of value) {
    const item = record(raw);
    const path = nonEmpty(item.path);
    const text = typeof item.text === "string" ? item.text : null;
    if (path !== null && text !== null) sources.push({ path, text });
  }
  return sources;
}

function parseIssue(value: unknown): IssueContext | null {
  const item = record(value);
  const text = nonEmpty(item.text);
  const criteria = Array.isArray(item.acceptanceCriteria)
    ? item.acceptanceCriteria.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim() !== "",
      )
    : [];
  if (text === null || criteria.length === 0) return null;
  return { text, acceptanceCriteria: criteria };
}

interface Matched {
  description: DescriptionVersion | null;
  detail: string | null;
  carriedLater: boolean;
}

/**
 * The description version in effect at the change's head and time: the latest
 * same-head version written at or before it. A later version is reported and
 * never substituted.
 */
function matchDescription(
  versions: readonly DescriptionVersion[],
  bad: number,
  head: string,
  at: number,
): Matched {
  if (versions.length === 0) {
    return {
      description: null,
      detail:
        bad > 0
          ? "no readable description version; the description entry is malformed"
          : "no description version",
      carriedLater: false,
    };
  }
  const sameHead = versions.filter((version) => version.head === head);
  const carriedLater = sameHead.some((version) => version.at > at);
  if (sameHead.length === 0) {
    return {
      description: null,
      detail: "no description version names the matched head",
      carriedLater,
    };
  }
  const inEffect = sameHead.filter((version) => version.at <= at);
  if (inEffect.length === 0) {
    return {
      description: null,
      detail:
        "only a later edit names the matched head; a later edited description is never substituted",
      carriedLater,
    };
  }
  const latestAt = Math.max(...inEffect.map((version) => version.at));
  const latest = inEffect.filter((version) => version.at === latestAt);
  const texts = new Set(latest.map((version) => version.text));
  if (texts.size > 1) {
    return {
      description: null,
      detail:
        "two description versions share the latest time before the change",
      carriedLater,
    };
  }
  const selected = latest[0];
  if (selected === undefined || selected.text.trim() === "") {
    return {
      description: null,
      detail: "the matched description is empty",
      carriedLater,
    };
  }
  return { description: selected, detail: null, carriedLater };
}

function missingReview(
  reviews: readonly Review[],
  bad: number,
  head: string,
  at: number,
): string | null {
  if (reviews.some((review) => review.head === head && review.at <= at)) {
    return null;
  }
  if (reviews.length === 0) {
    return bad > 0
      ? "no readable review; the review entry is malformed"
      : "no review";
  }
  if (!reviews.some((review) => review.head === head)) {
    return "no review names the merged head";
  }
  return "only reviews after the change exist";
}

interface Basics {
  repo: string;
  number: number;
  head: string;
  base: string;
  at: number;
  merged: boolean;
}

function readBasics(
  item: Field,
  add: (code: string, detail: string) => void,
): Basics | null {
  const repo = nonEmpty(item.repo);
  const number = positiveInt(item.number);
  if (repo === null || number === null) {
    add("identity", "the repository or pull request number is missing");
  }
  const head = nonEmpty(item.head);
  if (head === null) add("head", "the matched head is missing");
  const mergedAt = instant(item.mergedAt);
  const mergedAtMalformed =
    item.mergedAt !== null && item.mergedAt !== undefined && mergedAt === null;
  if (mergedAtMalformed) add("time", "the merged time is malformed");
  const at = mergedAt ?? instant(item.closedAt);
  if (at === null && !mergedAtMalformed) {
    add("time", "the merged or closed time is missing");
  }
  if (repo === null || number === null || head === null || at === null) {
    return null;
  }
  return {
    repo,
    number,
    head,
    base: typeof item.base === "string" ? item.base : "",
    at,
    merged: mergedAt !== null,
  };
}

function readEligibility(
  item: Field,
  add: (code: string, detail: string) => void,
): "eligible" | "ineligible" | null {
  if (typeof item.delegatedMerge !== "boolean") {
    add(
      "eligibility-unknown",
      "delegated merge eligibility is unknown; only candidates with known eligibility are included",
    );
    return null;
  }
  return item.delegatedMerge ? "eligible" : "ineligible";
}

function readDiffFile(
  item: Field,
  add: (code: string, detail: string) => void,
): { diff: string; size: number } | null {
  const diff = nonEmpty(item.diff);
  if (diff === null) {
    add("diff", "the diff at the matched head is missing");
    return null;
  }
  try {
    const files = parseDiff(diff);
    if (files.length === 0) {
      add("diff", "the diff names no changed file");
      return null;
    }
    return { diff, size: diffSize(files) };
  } catch (error) {
    add("diff", error instanceof Error ? error.message : String(error));
    return null;
  }
}

interface Details {
  eligibility: "eligible" | "ineligible";
  diff: string;
  size: number;
  issue: IssueContext;
  description: DescriptionVersion;
  descriptions: DescriptionVersion[];
  reviews: Review[];
}

interface DetailsRead {
  value: Details | null;
  carriedLater: boolean;
  unknownEligibility: boolean;
}

function readDetails(
  item: Field,
  basics: Basics,
  eligibility: "eligible" | "ineligible" | null,
  add: (code: string, detail: string) => void,
): DetailsRead {
  const unknownEligibility = eligibility === null;
  const diff = readDiffFile(item, add);
  const issue = parseIssue(item.issue);
  if (issue === null) {
    add(
      "issue",
      "the issue text or its acceptance criteria are missing for intent-aware review",
    );
  }
  const parsedDescriptions = parseDescriptions(item.descriptions);
  const matched = matchDescription(
    parsedDescriptions.items,
    parsedDescriptions.bad,
    basics.head,
    basics.at,
  );
  if (matched.description === null) {
    add("description", matched.detail ?? "the description is missing");
  } else if (parsedDescriptions.bad > 0) {
    add("description", "a description entry is malformed");
  }
  const parsedReviews = parseReviews(item.reviews);
  const reviewProblem = missingReview(
    parsedReviews.items,
    parsedReviews.bad,
    basics.head,
    basics.at,
  );
  if (reviewProblem !== null) add("review", reviewProblem);
  else if (parsedReviews.bad > 0) {
    add("review", "a review entry is malformed");
  }
  const carriedLater = matched.carriedLater;
  if (
    eligibility === null ||
    diff === null ||
    issue === null ||
    matched.description === null ||
    reviewProblem !== null
  ) {
    return { value: null, carriedLater, unknownEligibility };
  }
  const description = matched.description;
  const reviews = parsedReviews.items
    .filter((review) => review.head === basics.head && review.at <= basics.at)
    .sort((a, b) => a.at - b.at);
  return {
    value: {
      eligibility,
      diff: diff.diff,
      size: diff.size,
      issue,
      description,
      descriptions: parsedDescriptions.items,
      reviews,
    },
    carriedLater,
    unknownEligibility,
  };
}

interface CandidateRead {
  id: string;
  candidate: Case | null;
  reasons: Missing[];
  editedLater: boolean;
  unknownEligibility: boolean;
  eligibility: "eligible" | "ineligible" | null;
}

function readCandidate(raw: unknown, index: number): CandidateRead {
  const item = record(raw);
  const repo = nonEmpty(item.repo);
  const number = positiveInt(item.number);
  const id =
    repo !== null && number !== null
      ? `${repo}#${number}`
      : `line ${index + 1}`;
  const reasons: Missing[] = [];
  const add = (code: string, detail: string) => {
    reasons.push({ case: id, code, detail });
  };
  const basics = readBasics(item, add);
  const eligibility = readEligibility(item, add);
  const details =
    basics === null ? null : readDetails(item, basics, eligibility, add);
  const value = details?.value ?? null;
  if (basics === null || value === null || reasons.length > 0) {
    return {
      id,
      candidate: null,
      reasons,
      editedLater: details?.carriedLater ?? false,
      unknownEligibility: eligibility === null,
      eligibility,
    };
  }
  return {
    id,
    candidate: {
      id,
      repo: basics.repo,
      number: basics.number,
      head: basics.head,
      base: basics.base,
      at: basics.at,
      merged: basics.merged,
      eligibility: value.eligibility,
      known: item.known === true,
      diff: value.diff,
      description: value.description,
      descriptions: value.descriptions,
      reviews: value.reviews,
      context: parseContext(item.context),
      issue: value.issue,
      size: value.size,
    },
    reasons,
    editedLater: details?.carriedLater ?? false,
    unknownEligibility: eligibility === null,
    eligibility,
  };
}

/** The identities that more than one record names, so none of them is scored. */
function repeatedIds(reads: readonly CandidateRead[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const read of reads) {
    if (seen.has(read.id)) repeated.add(read.id);
    seen.add(read.id);
  }
  return repeated;
}

/**
 * Select and freeze the sample from parsed records. `raws` are the JSON
 * values of a cases file, one per line. An entry that cannot be read is left
 * out and reported with the evidence it lacks.
 */
export function selectSample(raws: readonly unknown[]): Sample {
  const cases: Case[] = [];
  const missing: Missing[] = [];
  const editedLater: string[] = [];
  let unknownEligibility = 0;
  let eligible = 0;
  let ineligible = 0;
  const reads = raws.map((raw, index) => readCandidate(raw, index));
  const duplicated = repeatedIds(reads);
  for (const read of reads) {
    if (duplicated.has(read.id)) {
      missing.push(...read.reasons, {
        case: read.id,
        code: "duplicate",
        detail: "more than one record names this pull request",
      });
    } else if (read.candidate === null) {
      missing.push(...read.reasons);
    } else {
      cases.push(read.candidate);
    }
    if (read.eligibility === "eligible") eligible += 1;
    else if (read.eligibility === "ineligible") ineligible += 1;
    if (read.editedLater) editedLater.push(read.id);
    if (read.unknownEligibility) unknownEligibility += 1;
  }
  const knownExamples = cases.filter((entry) => entry.known).length;
  return {
    cases,
    missing,
    counts: {
      candidates: raws.length,
      included: cases.length,
      excluded: raws.length - cases.length,
      unknownEligibility,
      editedLater: editedLater.length,
      knownExamples,
      ordinary: cases.length - knownExamples,
      eligible,
      ineligible,
    },
    editedLater: [...new Set(editedLater)],
  };
}
