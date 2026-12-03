#!/usr/bin/env bun
/**
 * Check and preview a priorities change without making one: validate a
 * `priorities/v1` record or the host's individual priorities file
 * (`$JIG_HOME/priorities.local.yaml`), read the host's lane weights, show how
 * a proposed record, the individual file or a weights file would change the
 * dispatcher's newest shortlist, and
 * ask `work-batch`'s eligibility mode which issues may be batched.
 *
 * It never launches work, never writes the tracker and never edits a
 * tracker Priority: every subcommand but `review` only reads and prints,
 * and `review` writes only the progress review's own records in the
 * dispatcher's state database (`lib/review.ts`).
 *
 * Usage:
 *     bun priorities.ts validate [--local] [--file <path>]
 *     bun priorities.ts weights [--file <path>]
 *     bun priorities.ts shortlist [--repo owner/name] [--record <path>] [--local | --local-file <path>] [--weights <path>] [--json]
 *     bun priorities.ts batchable --issues <file.json>
 *     bun priorities.ts review [--repo owner/name] [--fresh] [--epics <file.json>] [--json]
 *     bun priorities.ts review --submit <file.json> [--repo owner/name]
 *
 * Exit codes: 0 done (a valid record, an absent individual file, a shortlist
 * or a diff printed, a review made or reused, a submission kept); 1 an
 * invalid record, individual file or weights file, an unreadable state
 * database, a review not run (no ranking yet, the hour's budget spent, its
 * deadline passed) or a refused submission;
 * 2 usage.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ExitError, runMain } from "../../../shared/cli.ts";
import {
  laneShares,
  WEIGHTED_LANES,
} from "../../../shared/priorities/lanes.ts";
import {
  parsePrioritiesRecord,
  PRIORITIES_FILE,
  type PrioritiesRecord,
  isOwnReferenceProblem,
  referenceProblems,
} from "../../../shared/priorities/record.ts";
import {
  rank,
  type RankerInput,
  type RankerOutput,
} from "../../../shared/priorities/ranker.ts";
import {
  readLaneWeights,
  weightsFilePath,
} from "../../../shared/priorities/weights.ts";
import {
  effectiveRecords,
  localPrioritiesPath,
  readLocalPriorities,
  repositoryReferenceProblem,
  unknownRepositoryProblem,
  unreadableRepositoryProblem,
} from "../../../shared/priorities/local.ts";
import { latestRanking } from "../../../dispatch/lib/allocation-store.ts";
import { readRepositoryRecord } from "../../../dispatch/lib/priorities-read.ts";
import { currentMs } from "../../../shared/time.ts";
import { readOnlyStateDb, stateDb } from "../../../dispatch/lib/state.ts";
import { reviewOnDemand, submitReview } from "./lib/review.ts";
import { shortlistDiff, type ShortlistDiff } from "./lib/diff.ts";

const USAGE = [
  "usage: priorities.ts validate [--local] [--file <path>]",
  "       priorities.ts weights [--file <path>]",
  "       priorities.ts shortlist [--repo owner/name] [--record <path>] [--local | --local-file <path>] [--weights <path>] [--json]",
  "       priorities.ts batchable --issues <file.json>",
  "       priorities.ts review [--repo owner/name] [--fresh] [--epics <file.json>] [--json]",
  "       priorities.ts review --submit <file.json> [--repo owner/name]",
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
    problem = repositoryReferenceProblem(read, here.record);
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
function originRepo(): string | null {
  const out = Bun.spawnSync(["git", "remote", "get-url", "origin"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (out.exitCode !== 0) {
    const tail = out.stderr.toString().trim().split("\n").slice(-1)[0] ?? "";
    console.error(`no origin remote to name the repository by: ${tail}`);
    return null;
  }
  const url = out.stdout.toString().trim();
  const match = /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(url);
  return match?.[1] ?? null;
}

/** The report for a repository the dispatcher has not ranked: nothing to compare, but the proposals still have to read. */
function noRanking(repo: string, opts: ReturnType<typeof options>): number {
  console.log(
    `no dispatcher ranking for ${repo} on this host: the dispatcher has not ranked it yet, so there is no shortlist to compare against`,
  );
  return proposalsRead(opts) ? 0 : 1;
}

function shortlist(args: string[]): number {
  const opts = options(
    args,
    ["repo", "record", "weights", "local-file"],
    ["json", "local"],
  );
  const repo = opts.get("repo") ?? originRepo();
  if (repo === null)
    usage("no --repo given and no origin remote to derive it from");
  const ranking = readRanking(repo);
  if (ranking === "failed") return 1;
  if (ranking === null) return noRanking(repo, opts);
  const input = structuredClone(ranking.input);
  const proposing = applyProposals(input, opts, repo);
  if (proposing === "failed") return 1;
  const proposed = rank(input);
  const diff = shortlistDiff(ranking.output, proposed);
  // A proposed weights file that does not read fails the run, as `weights` does.
  const problems = proposing.weightsProposed ? input.weights.problems : [];
  if (opts.has("json")) {
    console.log(
      JSON.stringify(
        {
          repo,
          rankedAtMs: ranking.atMs,
          current: ranking.output.inputHash,
          proposed: proposed.inputHash,
          diff,
          problems,
        },
        null,
        2,
      ),
    );
    return problems.length > 0 ? 1 : 0;
  }
  printDiff(repo, ranking.output, proposed, diff);
  return problems.length > 0 ? 1 : 0;
}

/** The dispatcher's latest ranking of `repo`; `null` when it has none, `"failed"` (already reported) when the database cannot be read. */
function readRanking(
  repo: string,
): ReturnType<typeof latestRanking> | "failed" {
  const opened = readOnlyStateDb();
  if (!opened.ok) {
    console.error(
      `the dispatcher's state database cannot be read: ${opened.failure.reason}`,
    );
    return "failed";
  }
  const ro = opened.value;
  try {
    return ro === null ? null : latestRanking(ro.db, repo);
  } finally {
    ro?.db.close();
  }
}

/** Replace the ranking input's record and weights with the proposed files; `"failed"` (already reported) when the record is invalid. */
/** The proposed record in `file`, or `null` after reporting why it is not a valid one. */
function readProposedRecord(
  file: string,
):
  | Extract<ReturnType<typeof readRecord>, { record: unknown }>["record"]
  | null {
  const read = readRecord(resolve(file));
  if (!("problems" in read)) return read.record;
  console.log(`${file} is not a valid priorities/v1 record:`);
  for (const p of read.problems) console.log(`  - ${p}`);
  return null;
}

/** Whether the supplied `--record` and `--weights` files read; reports what does not. */
function proposalsRead(opts: ReturnType<typeof options>): boolean {
  const recordFile = opts.get("record");
  const recordOk =
    recordFile === undefined || readProposedRecord(recordFile) !== null;
  const local = localFile(opts);
  const localOk = local === undefined || validateLocal(local) === 0;
  const weightsFile = opts.get("weights");
  const weights =
    weightsFile === undefined ? null : readLaneWeights(resolve(weightsFile));
  for (const p of weights?.problems ?? []) console.log(`  problem: ${p}`);
  return recordOk && localOk && (weights?.problems.length ?? 0) === 0;
}

function applyProposals(
  input: RankerInput,
  opts: ReturnType<typeof options>,
  repo: string,
): { weightsProposed: boolean } | "failed" {
  const recordFile = opts.get("record");
  if (recordFile !== undefined) {
    const record = readProposedRecord(recordFile);
    if (record === null) return "failed";
    input.records = [
      record,
      ...input.records.filter((r) => r.level !== record.level),
    ];
    input.allocationBlocked = null;
  }
  const local = localFile(opts);
  if (local !== undefined && !applyLocal(input, repo, local)) return "failed";
  const weightsFile = opts.get("weights");
  if (weightsFile !== undefined)
    input.weights = readLaneWeights(resolve(weightsFile));
  return { weightsProposed: weightsFile !== undefined };
}

/** The individual priorities file a shortlist ranks with: `--local-file`, `--local`'s host file, or none. */
function localFile(opts: ReturnType<typeof options>): string | undefined {
  const given = opts.get("local-file");
  if (given !== undefined) return resolve(given);
  return opts.has("local") ? localPrioritiesPath() : undefined;
}

/**
 * Rank with an individual priorities file as the tick would: the records it
 * governs with, its references resolved against the repository's record (the
 * proposed one, else the one the ranking used, else the one this checkout's
 * default branch holds when the checkout is the repository). `false` after
 * reporting a file the dispatcher would refuse, or a repository record that
 * cannot be read.
 */
function applyLocal(input: RankerInput, repo: string, file: string): boolean {
  const local = readLocalPriorities(file);
  if (local.state === "invalid") {
    console.log(
      `${local.path} cannot be used, and it would block objective allocation on this host:`,
    );
    console.log(`  - ${local.why}`);
    return false;
  }
  const ranked = input.records.find((r) => r.level === "repository");
  const read =
    ranked === undefined
      ? checkoutRecord(repo)
      : { record: ranked, blocked: input.allocationBlocked ?? null };
  if ("failed" in read) {
    console.log(`the repository's record cannot be read: ${read.failed}`);
    return false;
  }
  const scope = input.snapshot.items[0]?.scope ?? repo;
  const effective = effectiveRecords(
    local,
    { slug: repo, scope, record: read.record },
    read.blocked,
  );
  input.records = effective.records;
  input.allocationBlocked = effective.blocked;
  if (effective.governs && effective.blocked !== null) {
    console.log(
      `${local.path} cannot be used for ${repo}, and it would block objective allocation on this host:`,
    );
    console.log(`  - ${effective.blocked}`);
    return false;
  }
  // A note, on stderr, so a --json answer stays one JSON document.
  console.error(
    local.state === "absent"
      ? `  note: ${local.path} is ${local.why}, so the repository's record applies`
      : effective.governs
        ? `  note: ${local.path} (revision ${local.record.revision}) overrides the repository's record`
        : `  note: ${local.path} names nothing of ${repo}, so the repository's record applies`,
  );
  return true;
}

/**
 * The record `repo`'s default branch holds, read from this checkout when it
 * is `repo`; why it cannot be read otherwise.
 */
function checkoutRecord(
  repo: string,
):
  | Pick<ReturnType<typeof readRepositoryRecord>, "record" | "blocked">
  | { failed: string } {
  const here = originRepo();
  if (here !== repo)
    return {
      failed: `the dispatcher's ranking of ${repo} holds no repository record, and this checkout is ${here ?? "no repository"}, not ${repo}: run from its checkout, or pass its record with --record`,
    };
  const head = Bun.spawnSync(
    ["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (head.exitCode !== 0)
    return {
      failed: `origin's default branch is not known here (${head.stderr.toString().trim() || `exit ${head.exitCode}`}): run git remote set-head origin --auto, or pass the record with --record`,
    };
  const branch = head.stdout
    .toString()
    .trim()
    .replace(/^origin\//, "");
  const read = readRepositoryRecord(process.cwd(), branch, currentMs());
  return read.complete ? read : { failed: read.source };
}

function printDiff(
  repo: string,
  current: RankerOutput,
  proposed: RankerOutput,
  diff: ShortlistDiff,
): void {
  console.log(
    `shortlist for ${repo}: current ${current.inputHash}, proposed ${proposed.inputHash}`,
  );
  if (diff.unchanged)
    console.log("  the proposed change leaves the shortlist as it is");
  for (const a of diff.added)
    console.log(`  + ${a.position}. ${a.key} (${a.lane}): ${a.reason}`);
  for (const r of diff.removed)
    console.log(`  - ${r.key} (${r.lane}), was ${r.position}`);
  for (const m of diff.moved)
    console.log(
      `  ~ ${m.key}: ${m.from} -> ${m.to}${m.lane === undefined ? "" : ` (${m.lane})`}`,
    );
  for (const s of diff.shares)
    console.log(`  share ${s.lane}: ${s.from} -> ${s.to}`);
  for (const p of proposed.problems) console.log(`  problem: ${p}`);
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
  const script = join(
    import.meta.dir,
    "..",
    "..",
    "work-batch",
    "scripts",
    "candidates.ts",
  );
  const child = Bun.spawn([process.execPath, script, "--eligibility"], {
    stdin: new TextEncoder().encode(issues),
    stdout: "inherit",
    stderr: "inherit",
  });
  return await child.exited;
}

/** The progress review on demand, or a pass's submission to it. */
function review(args: string[]): number {
  const opts = options(args, ["repo", "epics", "submit"], ["fresh", "json"]);
  const repo = opts.get("repo") ?? originRepo();
  if (repo === null)
    usage("no --repo given and no origin remote to derive it from");
  const db = stateDb();
  const submit = opts.get("submit");
  if (submit !== undefined) return submitReview(db, repo, submit);
  const epicsFile = opts.get("epics");
  return reviewOnDemand(db, repo, {
    fresh: opts.has("fresh"),
    json: opts.has("json"),
    ...(epicsFile === undefined ? {} : { epicsFile }),
  });
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "validate":
      return validate(rest);
    case "weights":
      return weights(rest);
    case "shortlist":
      return shortlist(rest);
    case "batchable":
      return batchable(rest);
    case "review":
      return review(rest);
    default:
      return usage(
        command === undefined ? undefined : `unknown subcommand ${command}`,
      );
  }
}

runMain("jig-priorities", main);
