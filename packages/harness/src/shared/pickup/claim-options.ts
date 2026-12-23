/**
 * `tracker.ts claim`'s options, read from its command line:
 *
 * - `--override-blockers "<reason>"`: a person's decision to start the item
 *   ahead of its open blockers (`blocker-override.ts`), with the reason it is
 *   recorded under;
 * - `--work-batch`: the claim of a work-batch member, which never takes an
 *   override.
 *
 * The override is a person's, made in an interactive session: it is refused
 * (a usage error, exit 2, nothing read or written) in a session the line
 * started (`JIG_LAUNCH` set) and in a work-batch claim.
 */
import { readRegular } from "../../bounded.ts";
import { launchOf } from "../../../../../plugin/shared/launched-session.ts";
import { UsageError } from "../../../../../plugin/shared/pickup/cli.ts";

/** The text the durable override record can display. */
const displayReason = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();

/** The options a claim takes a value for, written `--flag value` or `--flag=value`. */
const VALUED = ["--override-blockers", "--override-blockers-file"] as const;

/** Each valued option with its value, as the generic flag check admits it. */
export const CLAIM_VALUED_OPTION = new RegExp(
  `^(?:${VALUED.join("|")})=.+`,
  "s",
);

/** The flag a work-batch member's claim carries. */
export const WORK_BATCH_FLAG = "--work-batch";

export interface ClaimOptions {
  /** The person's reason for starting ahead of open blockers. */
  overrideBlockers?: string | undefined;
  /** File holding the person's literal reason, avoiding shell quoting. */
  overrideBlockersFile?: string | undefined;
  /** A work-batch member's claim (`--work-batch`). */
  workBatch?: boolean;
}

const needs = (flag: "--override-blockers" | "--override-blockers-file") =>
  flag === "--override-blockers"
    ? "--override-blockers requires a reason (write --override-blockers=<reason> for one that begins with --)"
    : "--override-blockers-file requires a path";

/** Join each valued option to its value before generic positional and flag validation. */
export function normalizeClaimOptions(rest: string[]): void {
  for (const flag of VALUED) {
    const index = rest.indexOf(flag);
    if (index === -1) continue;
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) throw new UsageError(needs(flag));
    rest.splice(index, 2, `${flag}=${value}`);
  }
  for (const flag of VALUED)
    if (rest.filter((v) => v.startsWith(`${flag}=`)).length > 1)
      throw new UsageError("duplicate claim option");
}

/** What each valued option's misuse is reported as. */
const MISUSE: Record<(typeof VALUED)[number], string> = {
  "--override-blockers": needs("--override-blockers"),
  "--override-blockers-file": needs("--override-blockers-file"),
};

/** The one value of `flag`, `undefined` when absent; a usage error for an empty or repeated one. */
function optionValue(
  flags: Set<string>,
  flag: (typeof VALUED)[number],
): string | undefined {
  const given = [...flags].filter(
    (f) => f === flag || f.startsWith(`${flag}=`),
  );
  if (given.length === 0) return undefined;
  const value = (given[0] as string).slice(flag.length + 1);
  if (given.length > 1 || value === "") throw new UsageError(MISUSE[flag]);
  return value;
}

/** Why `--override-blockers` cannot be taken here; `null` when it can. */
function overrideRefusal(
  options: ClaimOptions,
  workBatch: boolean,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const hasInline = options.overrideBlockers !== undefined;
  const hasFile = options.overrideBlockersFile !== undefined;
  if (!hasInline && !hasFile) return null;
  if (hasInline && hasFile)
    return "--override-blockers and --override-blockers-file cannot be combined";
  if (hasInline && displayReason(options.overrideBlockers as string) === "")
    return needs("--override-blockers");
  if (hasFile && (options.overrideBlockersFile as string).trim() === "")
    return needs("--override-blockers-file");
  if (launchOf(env) !== null)
    return "--override-blockers is a person's decision in an interactive session; a session the line started (JIG_LAUNCH is set) cannot take it";
  if (workBatch)
    return "--override-blockers cannot be taken by a work-batch member's claim";
  return null;
}

/** The claim's options from its flags; a usage error for a combination it cannot take. */
export function claimOptions(
  flags: Set<string>,
  env: Record<string, string | undefined> = process.env,
): ClaimOptions {
  const read = (flag: (typeof VALUED)[number]) => optionValue(flags, flag);
  const options: ClaimOptions = {
    overrideBlockers: read("--override-blockers"),
    overrideBlockersFile: read("--override-blockers-file"),
    workBatch: flags.has(WORK_BATCH_FLAG),
  };
  const refused = overrideRefusal(options, options.workBatch === true, env);
  if (refused !== null) throw new UsageError(refused);
  return options;
}

const MAX_REASON_BYTES = 8192;

/** Resolve `--override-blockers-file` into `overrideBlockers` after authorization checks pass. */
export async function resolveClaimOptions(
  flags: Set<string>,
  env: Record<string, string | undefined> = process.env,
): Promise<ClaimOptions> {
  const options = claimOptions(flags, env);
  if (options.overrideBlockersFile === undefined) return options;
  const reason = await readRegular(
    options.overrideBlockersFile,
    `--override-blockers-file ${JSON.stringify(options.overrideBlockersFile)}`,
    MAX_REASON_BYTES,
    true,
  );
  if (!reason.ok) throw new UsageError(reason.problem);
  const text = reason.bytes.toString("utf8");
  if (displayReason(text) === "")
    throw new UsageError(needs("--override-blockers"));
  return { ...options, overrideBlockers: text };
}
