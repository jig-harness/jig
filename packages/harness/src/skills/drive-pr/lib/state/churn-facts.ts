/**
 * The facts a recorded round carries beside its anchor paths, for the
 * structural-churn brake (`churn.ts`): whether the round's live findings
 * included a `high` or `blocker` one, and the git blob id of each anchored
 * file at the head the round was evaluated on. Both are optional, so a round
 * recorded without them (or before they existed) still loads; the validator
 * refuses a malformed one, since the brake's answer is only as good as them.
 */

import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { observationProblem, type RoundObservation } from "./round-records.ts";
import {
  isRoundObservation,
  type LedgerRoundObservation,
} from "./ledger-round-evidence.ts";

/** What `record-paths` may store beside a round's paths. */
export interface RoundFacts {
  severe?: boolean;
  /** Whether a severe round stays severe in the observational comparison. */
  loweredSevere?: boolean;
  blobs?: Record<string, string>;
}

/** A round observation as `record-paths --stdin-json` carries it, before the current round is stamped. */
export type RecordedRoundEvidence = Omit<LedgerRoundObservation, "round">;

/** A git object id: SHA-1 or SHA-256, lowercase hex. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Whether `v` is a git object id as `git cat-file` prints one. */
export function isObjectId(v: unknown): v is string {
  return typeof v === "string" && OBJECT_ID.test(v);
}

/**
 * Whether a stored entry's facts are absent or well-formed: `severe` a
 * boolean, `blobs` an object naming only paths the entry records, each with
 * an object id.
 */
export function isRoundFacts(
  severe: unknown,
  blobs: unknown,
  loweredSevere: unknown,
  paths: readonly string[],
): boolean {
  if (severe !== undefined && typeof severe !== "boolean") return false;
  if (!usableLoweredSeverity(severe, loweredSevere)) return false;
  if (blobs === undefined) return true;
  if (!isRecord(blobs)) return false;
  const recorded = new Set(paths);
  return Object.entries(blobs).every(
    ([path, id]) => recorded.has(path) && isObjectId(id),
  );
}

/** Only a measured severe round may carry its lowered comparison. */
function usableLoweredSeverity(severe: unknown, lowered: unknown): boolean {
  return (
    lowered === undefined || (severe === true && typeof lowered === "boolean")
  );
}

/**
 * The facts as stored for an entry recording `paths`: blob ids only for
 * those paths and only well-formed ones, and no `blobs` at all when none is
 * left, so the writer can never store what the validator refuses.
 */
export function roundFactsFor(
  paths: readonly string[],
  facts: RoundFacts,
): RoundFacts {
  const recorded = new Set(paths);
  const blobs = Object.fromEntries(
    Object.entries(facts.blobs ?? {}).filter(
      ([path, id]) => recorded.has(path) && isObjectId(id),
    ),
  );
  return {
    ...(facts.severe === undefined ? {} : { severe: facts.severe }),
    ...(facts.severe === true && facts.loweredSevere !== undefined
      ? { loweredSevere: facts.loweredSevere }
      : {}),
    ...(Object.keys(blobs).length === 0 ? {} : { blobs }),
  };
}

/**
 * Why a parsed `--stdin-json` object is not a round's input, or `null`. A
 * malformed blob is refused, not dropped: the caller sent something it did
 * not mean, and storing the rest would hide that.
 */
function inputProblem(value: Record<string, unknown>): string | null {
  const { paths, severe, blobs, round } = value;
  if (
    round !== undefined &&
    !(typeof round === "number" && Number.isInteger(round) && round >= 1)
  )
    return "round must be a positive integer";
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string"))
    return "paths must be a list of strings";
  if (severe !== undefined && typeof severe !== "boolean")
    return "severe must be true or false";
  return blobs === undefined ? null : blobsProblem(blobs, paths as string[]);
}

/** Why `blobs` is not a map from recorded paths to object ids, or `null`. */
function blobsProblem(blobs: unknown, paths: readonly string[]): string | null {
  if (!isRecord(blobs)) return "blobs must map each path to an object id";
  const recorded = new Set(paths);
  for (const [path, id] of Object.entries(blobs)) {
    if (!recorded.has(path))
      return `blobs names ${JSON.stringify(path)}, which paths does not list`;
    if (!isObjectId(id))
      return `blobs gives ${JSON.stringify(path)} ${JSON.stringify(id)}, which is not a git object id`;
  }
  return null;
}

/** Why `judged` in `--stdin-json` is malformed, or `null`. */
function judgedProblem(judged: unknown): string | null {
  if (judged === undefined) return null;
  if (!isRecord(judged)) return "judged must be an object";
  if (judged.severe !== undefined && typeof judged.severe !== "boolean")
    return "judged.severe must be true or false";
  if (judged.blobs !== undefined) {
    if (!isRecord(judged.blobs))
      return "judged.blobs must map each path to an object id";
    for (const [path, id] of Object.entries(judged.blobs)) {
      if (!isObjectId(id))
        return `judged.blobs gives ${JSON.stringify(path)} ${JSON.stringify(id)}, which is not a git object id`;
    }
  }
  return null;
}

/** Can accompany a new observation, and must be absent when withdrawing one. */
const MEASURED_FIELDS = ["severe", "blobs", "loweredSevere"];

/** Why a request to withdraw a particular observation is malformed. */
function judgedInputProblem(value: Record<string, unknown>): string | null {
  if (value.judged === undefined) return null;
  if (value.round === undefined) return "judged requires round";
  if (MEASURED_FIELDS.some((field) => value[field] !== undefined))
    return "judged cannot be combined with measured facts";
  return judgedProblem(value.judged);
}

/** Why `withdraw` in `--stdin-json` is malformed, or `null`. */
function withdrawProblem(value: Record<string, unknown>): string | null {
  if (value.withdraw === undefined) return null;
  if (typeof value.withdraw !== "boolean")
    return "withdraw must be true or false";
  if (value.withdraw && value.round === undefined)
    return "withdraw requires round";
  if (value.withdraw && value.judged !== undefined)
    return "withdraw cannot be combined with judged";
  if (
    value.withdraw &&
    MEASURED_FIELDS.some((field) => value[field] !== undefined)
  )
    return "withdraw cannot be combined with measured facts";
  return null;
}

/** Exact fields a `record-paths --stdin-json` `roundEvidence` object may carry; `round` is stamped from state, never supplied by callers. */
const RECORDED_ROUND_EVIDENCE_KEYS = new Set([
  "head",
  "newComments",
  "unresolvedThreads",
  "observedAt",
  "buildFailed",
  "hasConflict",
]);

/** Validate and project a `--stdin-json` `roundEvidence` object to its exact six fields. */
function parseRecordedRoundEvidence(
  raw: unknown,
): { value?: RecordedRoundEvidence } | { problem: string } {
  if (raw === undefined) return {};
  if (!isRecord(raw))
    return { problem: "roundEvidence must be a well-formed round observation" };
  for (const key of Object.keys(raw)) {
    if (!RECORDED_ROUND_EVIDENCE_KEYS.has(key))
      return {
        problem: `roundEvidence names unexpected field ${JSON.stringify(key)}`,
      };
  }
  const candidate = {
    head: raw.head,
    newComments: raw.newComments,
    unresolvedThreads: raw.unresolvedThreads,
    observedAt: raw.observedAt,
    buildFailed: raw.buildFailed,
    hasConflict: raw.hasConflict,
    round: 1,
  };
  if (!isRoundObservation(candidate))
    return { problem: "roundEvidence must be a well-formed round observation" };
  return {
    value: {
      head: candidate.head,
      newComments: candidate.newComments,
      unresolvedThreads: candidate.unresolvedThreads,
      observedAt: candidate.observedAt,
      buildFailed: candidate.buildFailed,
      hasConflict: candidate.hasConflict,
    },
  };
}

function optionalRoundFields(
  value: Record<string, unknown>,
  roundEvidence: RecordedRoundEvidence | undefined,
): {
  round?: number;
  judged?: RoundFacts;
  withdraw?: boolean;
  evidence?: RoundObservation;
  roundEvidence?: RecordedRoundEvidence;
} {
  return {
    ...(value.judged === undefined
      ? {}
      : { judged: value.judged as RoundFacts }),
    ...(value.withdraw === true ? { withdraw: true } : {}),
    ...(value.round === undefined ? {} : { round: value.round as number }),
    ...(value.evidence === undefined
      ? {}
      : { evidence: value.evidence as RoundObservation }),
    ...(roundEvidence === undefined ? {} : { roundEvidence }),
  };
}

function loweredSeverityProblem(value: Record<string, unknown>): string | null {
  return usableLoweredSeverity(value.severe, value.loweredSevere)
    ? null
    : "loweredSevere must be Boolean and requires severe: true";
}

/**
 * Read the JSON form of `record-paths --stdin-json`: `{"paths": [...],
 * "severe"?: bool, "blobs"?: {path: id}, "round"?: n, "evidence"?: {…}}`
 * (`evidence` is the gate's reading of the round, `round-records.ts`), or the
 * problem that makes the text not one, so the command refuses it rather than
 * storing a guess.
 */
export function parseRoundInput(text: string):
  | {
      paths: string[];
      facts: RoundFacts;
      round?: number;
      judged?: RoundFacts;
      withdraw?: boolean;
      evidence?: RoundObservation;
      roundEvidence?: RecordedRoundEvidence;
    }
  | { problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      problem: `not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isRecord(value)) return { problem: "not a JSON object" };
  const problem =
    inputProblem(value) ??
    withdrawProblem(value) ??
    judgedInputProblem(value) ??
    loweredSeverityProblem(value) ??
    observationProblem(value.evidence);
  if (problem !== null) return { problem };
  const roundEvidence = parseRecordedRoundEvidence(value.roundEvidence);
  if ("problem" in roundEvidence) return roundEvidence;
  const { severe, blobs, loweredSevere } = value as RoundFacts;
  return {
    paths: value.paths as string[],
    ...optionalRoundFields(value, roundEvidence.value),
    facts: {
      ...(severe === undefined ? {} : { severe }),
      ...(blobs === undefined ? {} : { blobs }),
      ...(loweredSevere === undefined ? {} : { loweredSevere }),
    },
  };
}
