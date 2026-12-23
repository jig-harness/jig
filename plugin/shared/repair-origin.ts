/**
 * The repair origin statement: a commit trailer on a repair change that says
 * which change introduced the defect it repairs (or that there is no such
 * change, or the origin is unknown). The statement is parsed from history
 * alone, so a reader needs no call to the forge.
 *
 * The fixed form is one `Repair-Origin:` trailer in the commit message:
 *
 *     Repair-Origin: #123 (bisect)
 *     Repair-Origin: 0123456789abcdef0123456789abcdef01234567 (blamed lines)
 *     Repair-Origin: none
 *     Repair-Origin: unknown
 *
 * A named change is a pull request (`#<number>`) or a commit id (7 to 40
 * lowercase hexadecimal digits), followed by how the origin was established
 * in parentheses (a bisect, a base probe, the blamed lines). `none` says the
 * defect is not a regression: present since the code was first written, or
 * caused outside the repository. `unknown` says the origin was looked for and
 * not established; it is always acceptable, and a guessed origin is worse.
 *
 * The key is matched in any case, as git matches trailer keys. A commit
 * message with two `Repair-Origin` trailers is malformed: one change states
 * one origin. A squash merge keeps each squashed commit's trailer block as a
 * paragraph of its own, ahead of the forge's co-author block, so every
 * paragraph after the subject that reads as a trailer block counts.
 */

const REPAIR_ORIGIN_KEY = "Repair-Origin";

/** The three values a repair change may state. */
export const REPAIR_ORIGIN_VALUES = [
  "a change (#<PR> or <commit> with how it was established)",
  "none",
  "unknown",
] as const;

export type RepairOrigin =
  | { kind: "change"; change: string; evidence: string }
  | { kind: "none" }
  | { kind: "unknown" };

export type RepairOriginProblemCode = "missing" | "malformed" | "multiple";

export interface RepairOriginProblem {
  code: RepairOriginProblemCode;
  message: string;
}

export type RepairOriginResult =
  | { ok: true; origin: RepairOrigin }
  | { ok: false; problem: RepairOriginProblem };

/** The statement a repair change with no trailer is asked to add. */
export const REPAIR_ORIGIN_GUIDANCE = `add a "Repair-Origin" trailer stating a change (#<PR> or <commit> with how it was established), none, or unknown`;

const TRAILER = /^([A-Za-z0-9-]+)[ \t]*:[ \t]*(.*)$/;
const CHANGE = /^(#[1-9][0-9]*|[0-9a-f]{7,40})[ \t]*\(([^()]*)\)$/;

function malformed(value: string, why: string): RepairOriginResult {
  return {
    ok: false,
    problem: {
      code: "malformed",
      message: `malformed Repair-Origin value ${JSON.stringify(value)}: ${why}`,
    },
  };
}

/** One trailer value (`none`, `unknown`, or a change with its evidence). */
function parseValue(value: string): RepairOriginResult {
  if (value === "none") return { ok: true, origin: { kind: "none" } };
  if (value === "unknown") return { ok: true, origin: { kind: "unknown" } };
  const change = CHANGE.exec(value);
  if (change === null)
    return malformed(
      value,
      "expected a change (#<PR> or <commit> with how it was established), none, or unknown",
    );
  const ref = change[1] as string;
  const evidence = (change[2] ?? "").trim();
  if (evidence === "")
    return malformed(value, "a named origin says how it was established");
  return { ok: true, origin: { kind: "change", change: ref, evidence } };
}

/**
 * The trailers of one paragraph read as a trailer block: every line is a
 * trailer or a continuation of one. `null` when it is not a trailer block.
 */
function trailersOf(
  paragraph: string,
): Array<{ key: string; value: string }> | null {
  const trailers: Array<{ key: string; value: string }> = [];
  for (const line of paragraph.split("\n")) {
    if (/^[ \t]/.test(line)) {
      const last = trailers.at(-1);
      if (last === undefined) return null;
      last.value = `${last.value} ${line.trim()}`.trim();
      continue;
    }
    const match = TRAILER.exec(line);
    if (match === null) return null;
    trailers.push({
      key: (match[1] as string).toLowerCase(),
      value: (match[2] as string).trim(),
    });
  }
  return trailers;
}

/**
 * The trailers of every paragraph after the subject of `message` that reads
 * as a trailer block: the last one of a plain commit, and each squashed
 * commit's own block in a squash merge's message.
 */
function messageTrailers(
  message: string,
): Array<{ key: string; value: string }> {
  const text = message.replace(/\r\n?/g, "\n").trim();
  return text
    .split(/\n[ \t]*\n/)
    .slice(1)
    .flatMap((paragraph) => trailersOf(paragraph) ?? []);
}

/** Parse the `Repair-Origin` statement from one commit message. */
export function parseRepairOrigin(message: string): RepairOriginResult {
  const key = REPAIR_ORIGIN_KEY.toLowerCase();
  const values = messageTrailers(message)
    .filter((t) => t.key === key)
    .map((t) => t.value);
  if (values.length === 0)
    return {
      ok: false,
      problem: {
        code: "missing",
        message: "no Repair-Origin trailer",
      },
    };
  if (values.length > 1)
    return {
      ok: false,
      problem: {
        code: "multiple",
        message: `two Repair-Origin statements in one change (${values.length} trailers)`,
      },
    };
  return parseValue(values[0] as string);
}

export interface RepairOriginReport {
  /** Whether at least one commit states a valid origin. */
  stated: boolean;
  /** Malformed or repeated statements, never a missing one. */
  problems: RepairOriginProblem[];
  /** Whether any commit's statement is `unknown`. */
  unknown: boolean;
}

/**
 * Read the statements of one change's commits: stated when any commit carries
 * a valid `Repair-Origin`, with each malformed or repeated statement (within a
 * commit or across commits of the change) named.
 */
export function checkRepairOrigin(
  messages: readonly string[],
): RepairOriginReport {
  const problems: RepairOriginProblem[] = [];
  let stated = false;
  let validCount = 0;
  let unknown = false;
  for (const message of messages) {
    const result = parseRepairOrigin(message);
    if (!result.ok) {
      if (result.problem.code !== "missing") problems.push(result.problem);
      continue;
    }
    stated = true;
    validCount += 1;
    if (result.origin.kind === "unknown") unknown = true;
  }
  if (validCount > 1)
    problems.push({
      code: "multiple",
      message: `multiple Repair-Origin statements in one change (${validCount} commits)`,
    });
  return { stated, problems, unknown };
}
