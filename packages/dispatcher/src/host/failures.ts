// Scope: why a run failed, kept on this host with the input it was judged
// from, so that somebody can check the cause later. A cause stays. Its input
// is a file of its own that ends after the configured days. Nothing of either
// leaves this host.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostPorts } from "./attempt.ts";
import { DEFAULT_INPUT_DAYS, type HostConfig, type Runner } from "./config.ts";
import { type Cleaner, cleanerFor, credentialsOf } from "./failure-text.ts";
import type { Answer, HarnessSession } from "./harness.ts";
import type { Grant } from "./hub.ts";
import { ProgramFailed } from "./process.ts";
import { failedTests } from "./round-log.ts";
import type { Offer } from "./slot.ts";
import { cloneGit } from "./workspace.ts";

const SCHEMA = "jig-failure/v1";
const DAY_MS = 86_400_000;
/** The most one input takes on disk. */
const INPUT_BYTES = 64 << 10;
const DIFF_BYTES = 16 << 10;
const MOST_CHECKS = 32;
const MOST_TESTS = 200;
const TEST_LENGTH = 200;
const GIT_MS = 10_000;
const SWEEP_MS = 3_600_000;

const NOT_KEPT = "(not kept)";
const DROPPED = "It may hold a secret, so it was not kept";

interface Kept {
  readonly text?: string;
  /** The text is shorter than what was read. */
  readonly cut?: true;
  /** Why there is no text. */
  readonly dropped?: string;
}

interface FailureInput {
  readonly change: {
    readonly baseSha: string;
    readonly headSha: string;
    /** The whole diff when it is small, else its statistics. */
    readonly diff?: Kept;
    readonly stat?: Kept;
  };
  readonly failedTests: readonly string[];
  readonly checks: readonly {
    readonly name: string;
    readonly runId: string;
    readonly log: Kept;
  }[];
  /** The end of what the agent's harness wrote to standard error. */
  readonly agentOutput?: Kept;
  /** Something was left out to stay within the size of one input. */
  readonly cut?: true;
}

interface Failure {
  readonly schema: typeof SCHEMA;
  readonly source: "ci" | "agent";
  readonly workId: string;
  readonly attempt: number;
  readonly repo: string;
  readonly kind: string;
  readonly recordedAtMs: number;
  readonly cause: {
    readonly code: string;
    readonly reason: string;
    /** Failed checks that the agent found outside the change. */
    readonly unrelatedChecks?: readonly string[];
  };
}

type Places = Pick<HostConfig, "state" | "instance" | "failureInputDays">;

const directoryOf = ({ state, instance }: Places) =>
  join(state, `${instance}.failures`);
const inputsOf = (places: Places) => join(directoryOf(places), "inputs");
const keptMs = ({ failureInputDays = DEFAULT_INPUT_DAYS }: Places) =>
  failureInputDays * DAY_MS;

/** Both files of a failure have this name, which says when it was recorded. */
const FILE = /^(\d{13})-[A-Za-z0-9_-]{1,128}\.json$/;
/** The same, and what a write that was cut short left of one. */
const FILE_OR_PART = /^(\d{13})-[A-Za-z0-9_-]{1,128}\.json(?:\.next)?$/;
const recordedAt = (name: string) => Number(FILE_OR_PART.exec(name)?.[1]);

function filesIn(directory: string, shape = FILE): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => shape.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Delete each input that is older than the setting allows. */
export function sweepFailureInputs(places: Places, nowMs: number): number {
  const over = filesIn(inputsOf(places), FILE_OR_PART).filter(
    (name) => recordedAt(name) + keptMs(places) <= nowMs,
  );
  for (const name of over)
    rmSync(join(inputsOf(places), name), { force: true });
  return over.length;
}

/** The same at most once an hour, for the host's loop. */
export function inputSweep({
  config,
  clock,
  log,
}: Pick<HostPorts, "config" | "clock" | "log">) {
  let nextMs = 0;
  return () => {
    if (clock.now() < nextMs) return;
    nextMs = clock.now() + SWEEP_MS;
    try {
      const removed = sweepFailureInputs(config, clock.now());
      if (removed) log("failure-inputs-removed", { removed });
    } catch (error) {
      log("failure-inputs-not-removed", { reason: String(error) });
    }
  };
}

/** This program is the files' only writer, so only their outline is checked. */
const isFailure = (value: unknown): value is Failure =>
  isRecord(value) && value.schema === SCHEMA && isRecord(value.cause);
const isInput = (value: unknown): value is FailureInput =>
  isRecord(value) && isRecord(value.change);

/** What a file holds, or undefined when it is gone or not one of these. */
function readAs<T>(
  file: string,
  isKind: (value: unknown) => value is T,
  unread: (file: string) => void,
): T | undefined {
  const text = readPrivate(file);
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (isKind(value)) return value;
  unread(file);
  return undefined;
}

/** Every recorded failure, the oldest first, with its input while it is kept.
 * `unread` is told of each file that somebody damaged, and the others follow. */
export function* readFailures(
  places: Places,
  nowMs: number,
  unread: (file: string) => void = () => undefined,
) {
  for (const name of filesIn(directoryOf(places))) {
    const failure = readAs(join(directoryOf(places), name), isFailure, unread);
    if (!failure) continue;
    const keptUntilMs = recordedAt(name) + keptMs(places);
    const file = join(inputsOf(places), name);
    const input =
      nowMs < keptUntilMs ? readAs(file, isInput, unread) : undefined;
    yield {
      ...failure,
      input: input ?? null,
      ...(input === undefined
        ? {}
        : {
            inputFile: file,
            inputKeptUntil:
              Temporal.Instant.fromEpochMilliseconds(keptUntilMs).toString(),
          }),
    };
  }
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Cut a clean text to `limit` bytes as JSON, at its start or its end. */
function fit(kept: Kept, limit: number, keepEnd = false): Kept {
  const { text } = kept;
  if (text === undefined || bytesOf(text) <= limit) return kept;
  let length = Math.min(text.length, limit);
  const part = () =>
    (keepEnd ? text.slice(-length) : text.slice(0, length)).toWellFormed();
  while (length > 0 && bytesOf(part()) > limit)
    length = Math.floor(length * 0.8);
  return { text: length > 0 ? part() : "", cut: true };
}

/** Fit the parts into one input, giving each less until they do. */
function bounded(whole: FailureInput): FailureInput {
  const { change, checks, failedTests: tests, agentOutput } = whole;
  for (let room = INPUT_BYTES; ; room = Math.floor(room / 2)) {
    const each = Math.floor(room / Math.max(1, checks.length));
    const input: FailureInput = {
      change: {
        ...change,
        ...(change.diff ? { diff: fit(change.diff, room) } : {}),
        ...(change.stat ? { stat: fit(change.stat, room) } : {}),
      },
      failedTests: tests.slice(0, Math.floor(room / 256)),
      checks: checks.map((check) => ({ ...check, log: fit(check.log, each) })),
      ...(agentOutput ? { agentOutput: fit(agentOutput, room, true) } : {}),
      ...(whole.cut || room < INPUT_BYTES ? { cut: true as const } : {}),
    };
    if (room < 256 || bytesOf(input) <= INPUT_BYTES) return input;
  }
}

/** A run that ended, as the attempt saw it. */
export interface EndedRun {
  readonly offer: Offer;
  readonly grant: Grant;
  readonly answer: Answer;
  readonly signal: AbortSignal;
  readonly given: Given;
  readonly session: Pick<HarnessSession, "output">;
  /** Why the harness did not fit at the launch: it then ends without a word. */
  readonly mismatch?: Extract<Answer, { kind: "refused" }> | undefined;
}

/** What a run started with. */
interface Given {
  readonly snapshot: Pick<WorkerSnapshotFile, "failedChecks">;
  /** The credentials at the start, and again at the end: the run may renew
   * its sign-in. Undefined when they could not be read. */
  readonly credentials: ReturnType<typeof credentialsOf>;
  readonly credentialsNow: () => ReturnType<typeof credentialsOf>;
}

export const givenTo = (
  runner: Runner,
  signIn: Readonly<Record<string, string>>,
  snapshot: Given["snapshot"],
): Given => {
  const credentialsNow = () => credentialsOf(runner, signIn);
  return { snapshot, credentials: credentialsNow(), credentialsNow };
};

type Cause = Pick<Failure, "source" | "cause">;

/** The cause that a repair of a red check names. */
function checkCause(
  proposal: Extract<Answer, { kind: "proposed" }>["proposal"],
): Cause {
  const unrelatedChecks =
    "unrelatedChecks" in proposal ? (proposal.unrelatedChecks ?? []) : [];
  return {
    source: "ci",
    cause: {
      code: unrelatedChecks.length ? "unrelated-checks" : "repaired",
      reason: proposal.summary,
      ...(unrelatedChecks.length ? { unrelatedChecks } : {}),
    },
  };
}

/** What the run says of a failure, or undefined when nothing failed: another
 * part of the host stopped it, or it did its work and no check was red. */
function causeOf(run: EndedRun): Cause | undefined {
  const { offer, signal } = run;
  const answer = run.mismatch ?? run.answer;
  if (answer.kind === "asked") return undefined;
  if (answer.kind === "proposed")
    return offer.actionKind === "ci.repair"
      ? checkCause(answer.proposal)
      : undefined;
  if (signal.aborted)
    return signal.reason === "deadline"
      ? {
          source: "agent",
          cause: { code: "deadline", reason: "The run reached its deadline" },
        }
      : undefined;
  const { code, reason } =
    answer.kind === "refused"
      ? answer
      : { code: "ended", reason: "The harness ended without an answer" };
  return { source: "agent", cause: { code, reason } };
}

/** The commits of the run: a repair's comparison, else where it started. */
function commitsOf({ target }: Offer) {
  if (target.targetKind === "pr-branch")
    return { baseSha: target.baseSha, headSha: target.headSha };
  const sha = target.targetKind === "pickup" ? target.baseSha : target.mergeSha;
  return { baseSha: sha, headSha: sha };
}

const DIFF = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
];

/** What the change under test holds, from the host's own clone. */
async function changeOf(
  { git, repositories }: Pick<HostConfig, "git" | "repositories">,
  { offer, signal }: Pick<EndedRun, "offer" | "signal">,
  keep: (text: string) => Kept,
): Promise<FailureInput["change"]> {
  const commits = commitsOf(offer);
  const { baseSha, headSha } = commits;
  if (baseSha === headSha) return commits;
  const late = AbortSignal.timeout(GIT_MS);
  const ask = cloneGit(
    git,
    repositories[offer.repo] ?? "",
    // The deadline that ended a run has aborted its signal already.
    signal.aborted ? late : AbortSignal.any([signal, late]),
    GIT_MS,
  );
  const range = [`${baseSha}...${headSha}`, "--"];
  try {
    const stat = await ask([...DIFF, "--stat=200", ...range]);
    // A diff too large for git's output limit fails, and the statistics stay.
    const diff = await ask([...DIFF, "--patch", ...range]).catch(
      (error: unknown) => {
        if (error instanceof ProgramFailed) return undefined;
        throw error;
      },
    );
    return diff !== undefined && Buffer.byteLength(diff) <= DIFF_BYTES
      ? { ...commits, diff: keep(diff) }
      : { ...commits, stat: fit(keep(stat), DIFF_BYTES) };
  } catch (error) {
    if (!(error instanceof ProgramFailed)) throw error;
    return { ...commits, stat: { dropped: "Git could not compare them" } };
  }
}

async function inputOf(
  config: Pick<HostConfig, "git" | "repositories">,
  run: EndedRun,
  clean: Cleaner,
): Promise<FailureInput> {
  const { given, session } = run;
  const output = await session.output();
  const keep = (text: string): Kept => {
    const cleaned = clean(text);
    return cleaned === undefined ? { dropped: DROPPED } : { text: cleaned };
  };
  const { failedChecks = [] } = given.snapshot;
  const checks = failedChecks
    .slice(0, MOST_CHECKS)
    .map(({ checkName, runId, logExcerpt }) => ({
      name: clean(checkName) ?? NOT_KEPT,
      runId: clean(runId) ?? NOT_KEPT,
      log: logExcerpt ? keep(logExcerpt) : { dropped: "It could not be read" },
    }));
  const said = output.text ? keep(output.text) : undefined;
  const texts = [...checks.map(({ log }) => log), said].flatMap((kept) =>
    kept?.text ? [kept.text] : [],
  );
  const tests = [...new Set(texts.flatMap(failedTests))];
  return bounded({
    change: await changeOf(config, run, keep),
    failedTests: tests
      .slice(0, MOST_TESTS)
      .map((name) => name.slice(0, TEST_LENGTH).toWellFormed()),
    checks,
    ...(said
      ? { agentOutput: output.isCut ? { ...said, cut: true as const } : said }
      : {}),
    ...(failedChecks.length > MOST_CHECKS || tests.length > MOST_TESTS
      ? { cut: true as const }
      : {}),
  });
}

/** The files of one failure: its cause, and then what it was judged from. */
async function writeFailure(
  config: Pick<HostConfig, "git" | "repositories"> & Places,
  run: EndedRun,
  { source, cause }: Cause,
  recordedAtMs: number,
): Promise<{ readonly file: string; readonly inputError?: unknown }> {
  const { offer, grant, given } = run;
  const { workId, attempt, leaseId } = grant;
  const file = `${recordedAtMs}-${leaseId}.json`;
  if (!FILE.test(file)) throw new ProgramFailed("The lease names no file");
  const now = given.credentialsNow();
  const known =
    given.credentials && now
      ? [...new Set([...given.credentials, ...now])].sort(
          (left, right) => right.length - left.length,
        )
      : undefined;
  // Without the credentials no text can be checked, so none is kept.
  const clean: Cleaner = known ? cleanerFor(known) : () => undefined;
  const { code, reason, unrelatedChecks } = cause;
  const failure: Failure = {
    schema: SCHEMA,
    source,
    workId,
    attempt,
    repo: offer.repo,
    kind: offer.actionKind,
    recordedAtMs,
    cause: {
      code,
      reason: clean(reason) ?? DROPPED,
      ...(unrelatedChecks
        ? {
            unrelatedChecks: unrelatedChecks.map(
              (check) => clean(check) ?? NOT_KEPT,
            ),
          }
        : {}),
    },
  };
  mkdirSync(directoryOf(config), { recursive: true, mode: 0o700 });
  writePrivate(join(directoryOf(config), file), JSON.stringify(failure));
  // The cause stands without its input.
  try {
    const input = await inputOf(config, run, clean);
    writePrivate(join(inputsOf(config), file), JSON.stringify(input));
    return { file };
  } catch (inputError) {
    return { file, inputError };
  }
}

const nameOf = (error: unknown) =>
  error instanceof Error ? error.name : "unknown";

/** Keep the cause of a failed run and its input, beside whatever the attempt
 * does next. Nothing that goes wrong here may change how the attempt ends;
 * the disposal waits until both files are written. */
export function keepFailure(
  { config, clock, log }: Pick<HostPorts, "config" | "clock" | "log">,
  run: EndedRun,
): AsyncDisposable {
  const { workId, attempt } = run.grant;
  async function keep() {
    try {
      const cause = causeOf(run);
      if (!cause) return;
      const kept = await writeFailure(config, run, cause, clock.now());
      const { file, inputError } = kept;
      if ("inputError" in kept)
        log("failure-input-not-kept", {
          ...{ workId, attempt, file },
          reason: nameOf(inputError),
        });
      else log("failure-kept", { workId, attempt, file });
    } catch (error) {
      log("failure-not-kept", { workId, attempt, reason: nameOf(error) });
    }
  }
  const kept = keep();
  return { [Symbol.asyncDispose]: () => kept };
}
