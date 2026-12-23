/**
 * The host's weights file, `$JIG_HOME/weights.local.yaml` (default
 * `~/.jig/weights.local.yaml`): the host's own, never committed, read again
 * on every tick so a change takes effect on the next one. Its `lanes`
 * section holds each weighted lane's weight (0 to 100). Its `accounts`
 * section, each account's weight for its share of new launches, is read by
 * the accounts allocation (issue #1402); this reader accepts it and leaves it
 * to that reader.
 *
 * It fails closed for what it cannot read: an invalid entry for a known lane
 * takes that lane out of rotation, while an unknown lane name, an unknown
 * section or a file that cannot be parsed takes every weighted lane out. A
 * broken file therefore never resumes a lane the person paused. Only a
 * genuinely missing file or entry means the built-in default: a blank or
 * comment-only file means the defaults with no sections, while an explicit
 * `null` or `~` or another non-mapping value fails closed. A symbolic link
 * whose target does not resolve is refused as unreadable, never read as a
 * missing file. Every problem is named, for the tick report.
 */
import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { jigHome } from "../config-layers.ts";
import { load } from "../yaml.ts";
import { isRecord } from "../guards.ts";
import {
  DEFAULT_WEIGHTS,
  isWeightedLane,
  WEIGHTED_LANES,
  type WeightedLane,
} from "./lanes.ts";

/** The lane weights read this tick: `null` is a lane taken out because its entry failed closed. */
export interface LaneWeights {
  weights: Record<WeightedLane, number | null>;
  /** Where they were read from, or that the defaults apply. */
  source: string;
  /** Each problem found, in plain language; empty when the file read cleanly. */
  problems: string[];
}

const WEIGHTS_FILE = "weights.local.yaml";

/** The weights file's path. */
export function weightsFilePath(
  env: Record<string, string | undefined> = process.env,
): string {
  return join(jigHome(env), WEIGHTS_FILE);
}

/** Read the weights file now; a genuinely missing file is the defaults. */
export function readLaneWeights(file: string = weightsFilePath()): LaneWeights {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const missing = absence(file, error);
    if (missing === "absent")
      return {
        weights: { ...DEFAULT_WEIGHTS },
        source: "defaults",
        problems: [],
      };
    return allOut(file, missing);
  }
  return parseLaneWeights(raw, file);
}

/**
 * Whether a failed read means nothing is at `file`, or why it is refused.
 * Only a missing path with no dangling symbolic link at it or above it is
 * absent; a dangling link is never read as a missing file.
 */
function absence(file: string, error: unknown): "absent" | string {
  if (code(error) !== "ENOENT")
    return `${file} cannot be read: ${message(error)}`;
  const dangling = danglingLink(file);
  if (dangling !== null)
    return dangling === file
      ? `${file} is a symbolic link whose target does not resolve`
      : `${dangling}, a directory above ${file}, is a symbolic link whose target does not resolve`;
  try {
    lstatSync(file);
  } catch (probe) {
    if (code(probe) !== "ENOENT")
      return `${file} cannot be inspected: ${message(probe)}`;
    return "absent";
  }
  return `${file} cannot be read: ${message(error)}`;
}

/**
 * The nearest existing path at or above `file` that is a symbolic link whose
 * target does not resolve, or `null`.
 */
function danglingLink(file: string): string | null {
  let at = file;
  for (;;) {
    let stats: Stats | null = null;
    try {
      stats = lstatSync(at);
    } catch (error) {
      if (code(error) !== "ENOENT") return null;
    }
    if (stats !== null) {
      if (!stats.isSymbolicLink()) return null;
      try {
        realpathSync(at);
        return null;
      } catch {
        return at;
      }
    }
    const parent = dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The weights file's text, already read; `file` names it in problems. */
export function parseLaneWeights(raw: string, file: string): LaneWeights {
  let values: unknown;
  try {
    values = load(raw);
  } catch (error) {
    return allOut(
      file,
      `${file} is not YAML: ${(error as Error).message.split("\n")[0]}`,
    );
  }
  // A file with no content (blank or only comments) means the defaults; an explicit `null` or `~` is not a mapping.
  if (values === null && !isBlank(raw))
    return allOut(file, `${file} is not a mapping`);
  if (values === null || values === undefined)
    return { weights: { ...DEFAULT_WEIGHTS }, source: file, problems: [] };
  if (!isRecord(values)) return allOut(file, `${file} is not a mapping`);
  const refused = topLevelProblem(values, file);
  if (refused !== null) return allOut(file, refused);
  const lanes = values.lanes;
  if (lanes === undefined)
    return { weights: { ...DEFAULT_WEIGHTS }, source: file, problems: [] };
  if (!isRecord(lanes))
    return allOut(file, `${file}: \`lanes\` is not a mapping`);
  const unknown = Object.keys(lanes).find((key) => !isWeightedLane(key));
  if (unknown !== undefined)
    return allOut(
      file,
      `${file}: \`lanes\` names an unknown lane \`${unknown}\` (known: ${WEIGHTED_LANES.join(", ")})`,
    );
  return laneWeights(lanes, file);
}

function laneWeights(
  lanes: Record<string, unknown>,
  file: string,
): LaneWeights {
  const weights = { ...DEFAULT_WEIGHTS } as Record<WeightedLane, number | null>;
  const problems: string[] = [];
  for (const lane of WEIGHTED_LANES) {
    if (!(lane in lanes)) continue;
    const value = lanes[lane];
    if (isWeight(value)) weights[lane] = value;
    else {
      weights[lane] = null;
      problems.push(
        `${file}: lanes.${lane} is ${JSON.stringify(value)}, not a number from 0 to 100; ${lane} is out of rotation`,
      );
    }
  }
  return { weights, source: file, problems };
}

/** Why the file's top level is refused, or `null` when it holds only known sections. */
function topLevelProblem(
  values: Record<string, unknown>,
  file: string,
): string | null {
  const key = Object.keys(values).find(
    (k) => k !== "lanes" && k !== "accounts" && k !== "repositories",
  );
  return key === undefined ? null : `${file} has an unknown section \`${key}\``;
}

function isBlank(raw: string): boolean {
  return raw
    .split("\n")
    .every((l) => l.trim() === "" || l.trim().startsWith("#"));
}

function isWeight(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

function allOut(file: string, problem: string): LaneWeights {
  const weights = {} as Record<WeightedLane, number | null>;
  for (const lane of WEIGHTED_LANES) weights[lane] = null;
  return {
    weights,
    source: file,
    problems: [`${problem}; every weighted lane is out of rotation`],
  };
}
