#!/usr/bin/env bun
/**
 * Check a priorities change without making one: validate a `priorities/v1`
 * record or the host's individual priorities file
 * (`$JIG_HOME/priorities.local.yaml`), read the host's lane weights, and ask
 * `work-batch`'s eligibility mode which issues may be batched.
 *
 * It never launches work, never writes the tracker and never edits a
 * tracker Priority: every subcommand only reads and prints.
 *
 * Usage:
 *     bun priorities.ts validate [--local] [--file <path>]
 *     bun priorities.ts weights [--file <path>]
 *     bun priorities.ts batchable --issues <file.json>
 *
 * Exit codes: 0 done (a valid record, an absent individual file, weights
 * printed, eligibility verdicts printed); 1 an invalid record, individual
 * file or weights file; 2 usage.
 */
import { skillArgv } from "../self.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ExitError, runMain } from "../../../../../plugin/shared/cli.ts";
import {
  laneShares,
  WEIGHTED_LANES,
} from "../../../../../plugin/shared/priorities/lanes.ts";
import {
  parsePrioritiesRecord,
  PRIORITIES_FILE,
  type PrioritiesRecord,
  isOwnReferenceProblem,
  referenceProblems,
} from "../../../../../plugin/shared/priorities/record.ts";
import {
  readLaneWeights,
  weightsFilePath,
} from "../../../../../plugin/shared/priorities/weights.ts";
import {
  localPrioritiesPath,
  readLocalPriorities,
  repositoryReferenceProblem,
  unknownRepositoryProblem,
  unreadableRepositoryProblem,
} from "../../shared/priorities/local.ts";

const USAGE = [
  "usage: priorities.ts validate [--local] [--file <path>]",
  "       priorities.ts weights [--file <path>]",
  "       priorities.ts batchable --issues <file.json>",
].join("\n");

function usage(message?: string): never {
  console.error(message === undefined ? USAGE : `${message}\n${USAGE}`);
  throw new ExitError(2, message ?? "usage");
}

/** The `--name value` options and bare flags after the subcommand; anything else is a usage error. */
function options(
  args: string[],
  valued: string[],
  flags: string[] = [],
): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const name = arg.replace(/^--/, "");
    if (!arg.startsWith("--")) usage(`unexpected argument ${arg}`);
    if (flags.includes(name)) out.set(name, "true");
    else if (valued.includes(name)) {
      const value = args[++i];
      if (value === undefined || value.startsWith("--"))
        usage(`--${name} needs a value`);
      out.set(name, value);
    } else usage(`unknown option ${arg}`);
  }
  return out;
}

/**
 * Read and validate a record file: the record and its notes, or every
 * problem found. A reference to another level's objective resolves only
 * where that level's record is read with it (the site's on the hub), so it
 * is a note here, never a problem: a host never requires the site level.
 */
function readRecord(
  file: string,
): { record: PrioritiesRecord; notes: string[] } | { problems: string[] } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return {
      problems: [`${file} cannot be read: ${(error as Error).message}`],
    };
  }
  const parsed = parsePrioritiesRecord(text, file);
  if (!parsed.ok) return { problems: [parsed.failure.reason] };
  const record = parsed.value;
  const problems: string[] = [];
  const notes: string[] = [];
  for (const p of referenceProblems([record]))
    if (isOwnReferenceProblem(p, record)) problems.push(p.text);
    else notes.push(p.text);
  return problems.length > 0 ? { problems } : { record, notes };
}

function validate(args: string[]): number {
  const opts = options(args, ["file"], ["local"]);
  if (opts.has("local")) return validateLocal(opts.get("file"));
  const file = resolve(opts.get("file") ?? PRIORITIES_FILE);
  const read = readRecord(file);
  if ("problems" in read) {
    console.log(`${file} is not a valid priorities/v1 record:`);
    for (const p of read.problems) console.log(`  - ${p}`);
    return 1;
  }
  const { record, notes } = read;
  for (const n of notes)
    console.log(`  note: ${n}; it resolves where that record is read`);
  console.log(
    `${file}: valid priorities/v1 record, ${record.level} level, scope ${record.scope}, revision ${record.revision}, ${record.objectives.length} objective(s)`,
  );
  return 0;
}

/**
 * Check the host's individual priorities file as the dispatcher reads it:
 * its place, owner and permissions, that Git does not track it, and that it
 * holds a valid individual record. An absent file is no override, so it
 * passes.
 */
function validateLocal(given: string | undefined): number {
  const file = resolve(given ?? localPrioritiesPath());
  const read = readLocalPriorities(file);
  if (read.state === "absent") {
    console.log(
      `${file}: ${read.why === "blank" ? "blank" : "absent"}, so it overrides nothing: each repository's own record applies`,
    );
    return 0;
  }
  if (read.state === "invalid") {
    console.log(
      `${file} cannot be used, and it would block objective allocation on this host:`,
    );
    console.log(`  - ${read.why}`);
    return 1;
  }
  const here = readRecord(resolve(PRIORITIES_FILE));
  let problem: string | null = null;
  if ("record" in here && here.record.level === "repository")
    problem = repositoryReferenceProblem(
      read,
      here.record,
      originRepo({ quiet: true }),
    );
  else {
    const unreadable =
      "problems" in here
        ? here.problems.join("; ")
        : `${PRIORITIES_FILE} is not a repository record`;
    const slug = originRepo();
    problem =
      slug === null
        ? unknownRepositoryProblem(read, unreadable)
        : unreadableRepositoryProblem(read, slug, unreadable);
  }
  if (problem !== null) {
    console.log(`${file} cannot be used for this repository:`);
    console.log(`  - ${problem}`);
    return 1;
  }
  const { record } = read;
  console.log(
    `${file}: valid individual priorities record, scope ${record.scope}, revision ${record.revision}, ${record.objectives.length} objective(s); it overrides the record of each repository it names on this host`,
  );
  return 0;
}

function weights(args: string[]): number {
  const file = options(args, ["file"]).get("file") ?? weightsFilePath();
  const read = readLaneWeights(resolve(file));
  const shares = laneShares(read.weights);
  console.log(`lane weights from ${read.source}:`);
  for (const lane of WEIGHTED_LANES) {
    const w = read.weights[lane];
    console.log(
      `  ${lane}: ${w === null ? "out of rotation (invalid entry)" : w === 0 ? "0, out of rotation" : w} share ${Math.round(shares[lane] * 1000) / 10}%`,
    );
  }
  for (const p of read.problems) console.log(`  problem: ${p}`);
  return read.problems.length > 0 ? 1 : 0;
}

/** The repository's `owner/name` from its `origin` remote, or `null`. */
function originRepo(options: { quiet?: boolean } = {}): string | null {
  const out = Bun.spawnSync(["git", "remote", "get-url", "origin"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (out.exitCode !== 0) {
    if (options.quiet !== true) {
      const tail = out.stderr.toString().trim().split("\n").slice(-1)[0] ?? "";
      console.error(`no origin remote to name the repository by: ${tail}`);
    }
    return null;
  }
  const url = out.stdout.toString().trim();
  const match = /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(url);
  return match?.[1] ?? null;
}

async function batchable(args: string[]): Promise<number> {
  const file = options(args, ["issues"]).get("issues");
  if (file === undefined) usage("batchable needs --issues <file.json>");
  let issues: string;
  try {
    issues = readFileSync(resolve(file), "utf8");
  } catch (error) {
    usage(`${file} cannot be read: ${(error as Error).message}`);
  }
  // The batching rules are work-batch's own: ask its eligibility mode, never copy them.
  const child = Bun.spawn(
    skillArgv("work-batch", "candidates", ["--eligibility"]),
    {
      stdin: new TextEncoder().encode(issues),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  return await child.exited;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "validate":
      return validate(rest);
    case "weights":
      return weights(rest);
    case "batchable":
      return batchable(rest);
    default:
      return usage(
        command === undefined ? undefined : `unknown subcommand ${command}`,
      );
  }
}

export { main };

if (import.meta.main) runMain("jig-priorities", main);
