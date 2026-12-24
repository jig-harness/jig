/**
 * One replay of a procedure over frozen cases, in two steps
 * ([pilot protocol](../../docs/procedure-pilot.md)).
 *
 * `prepareRun` starts nothing and sends nothing. It holds every input to its
 * recorded digest, says which cases cannot be judged and why, and says what
 * the run can cost at most. The run it returns carries a digest of everything
 * that decides it, the route and its price included.
 *
 * `runPrepared` takes the cases in the given order, one at a time, the check
 * before the judge:
 *
 * - **The host decides at every step.** Its grants are read again before each
 *   check and twice before each request. A withdrawn grant, a route that
 *   changed, a check that cannot be confined and a worst case that does not
 *   fit each end the run. So do its deadline and its caller's signal, which
 *   also stop what is in flight. A case not begun by then is reported with
 *   that reason.
 * - **The check's report stands.** It is stored before the judge is asked,
 *   and nothing that becomes of the judge changes it.
 * - **Only a first attempt counts.** A resumed run reads what an earlier one
 *   stored. It repeats no check and asks no judge twice.
 * - **An incomplete case is neither checked nor sent.**
 *
 * A reason in a report was cleared of what the run's policy names.
 */
import {
  attempt,
  Defect,
  type Failure,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { canonicalJson, digestOf, sha256 } from "./canonical.ts";
import type {
  CaseManifest,
  CaseSnapshot,
  CheckRunner,
  IncompleteReason,
  RunnerCode,
  StagedFile,
} from "./contract.ts";
import {
  ACCESS,
  type Access,
  type Authority,
  type AuthorityRequest,
  currentAuthority,
  type GrantSources,
  type Limits,
  preparedAuthority,
} from "./grants.ts";
import { beginReason, runJudge } from "./judge.ts";
import {
  bodyRefusal,
  judgeBody,
  type JudgeRequest,
  type Refusal,
} from "./prompt.ts";
import {
  type FrozenCheck,
  type FrozenJudge,
  parseCheckResponse,
  parseJudgeResponse,
  sanitizeDiagnostic,
} from "./responses.ts";
import { INPUTS } from "./sandbox.ts";
import { policyDigest, type SanitizePolicy } from "./sanitize.ts";
import {
  type Attempt,
  type Attempts,
  beginCheck,
  type Charge,
  chargeFor,
  type Arm,
  findAttempt,
  type FrozenResponse,
  INTERRUPTED,
  closeReservations,
  recordOutcome,
  recover,
  releaseAttempt,
  worstCharge,
} from "./spend.ts";

/** The procedure as it was resolved for one repository. */
export interface ProcedureInstance {
  id: string;
  /** The canonical repository identity (`owner/name`). */
  repository: string;
  /** Everything it asks the host for. */
  access: readonly Access[];
  /** The host-granted agent profile, if this procedure asks for a judge. */
  profile?: string | null;
  /** The check's program first, then every file it imports. */
  program: readonly [StagedFile, ...StagedFile[]];
  /** What the judge is told, beside the response format. */
  instructions: StagedFile;
  /** The check's typed settings, handed to it as data. */
  parameters: Readonly<Record<string, unknown>>;
  /** The paths selected for this invocation, handed to the check separately from parameters. */
  selection?: { source: "changes"; paths: readonly string[] };
  /** Limits of its own, which may only lower the host's. */
  limits: Partial<Limits>;
}

export interface RunInput {
  study: string;
  instance: ProcedureInstance;
  /** In the order they are to run. */
  cases: readonly CaseSnapshot[];
  /** Where the host's grants are read, now and again at every launch and send. */
  grants: GrantSources;
  /** The identity of the runner whose confinement was verified. */
  runner: string;
  /** The policy the cases' evidence was cleared under. */
  policy: SanitizePolicy;
  /** The most time the whole run may take. */
  runMs: number;
  /** Checkout directories excluded when resolving the judge's credential command. */
  checkouts?: readonly string[];
}

export interface PreparedCase {
  snapshot: CaseSnapshot;
  /** The most its judge can cost, in micro-dollars; 0 when none is asked. */
  worstMicros: number;
  /** Why it is neither checked nor sent; `null` when it is both. */
  incomplete: Failure<IncompleteReason> | null;
}

export interface PreparedRun {
  /** SHA-256 over everything that decides the run. */
  digest: string;
  /** For the run alone: its policy names the sensitive values, so no report may hold it. */
  input: RunInput;
  /** The digest of the route, its price and the limits this run may use. */
  binding: string;
  limits: Limits;
  cases: readonly PreparedCase[];
  /** The most the whole run can cost, in micro-dollars. */
  maximumMicros: number;
}

/** What a run works with beside what was prepared. */
export interface RunDeps {
  attempts: Attempts;
  runner: CheckRunner;
  /** Ends the run early. */
  signal?: AbortSignal;
}

export interface CaseResult {
  case: string;
  /** The digest of the case's manifest. */
  manifest: string;
  check: Outcome<FrozenCheck, IncompleteReason>;
  judge: Outcome<FrozenJudge, IncompleteReason>;
  /** Why the case lacks one of the two reports; `null` when it has both. */
  reason: IncompleteReason | null;
  /** What its judge has cost, in this run or an earlier one. */
  charge: Charge;
  /** How long this run worked on it. */
  elapsedMs: number;
}

export interface RunReport {
  /** The digest of the prepared run. */
  digest: string;
  cases: CaseResult[];
  /** How many ended attempts the shared budget or the cost ledger has not taken in yet, which the next run tries again; `null` when the store could not be read. */
  unclosed: number | null;
}

/** The longest delay a timer keeps; it fires at once for a longer one. */
const LONGEST_MS = 2 ** 31 - 1;

/** Why the run's time or its files are not what a run can be held to; `null` when they are. */
function inputProblem({ instance, runMs }: RunInput): string | null {
  if (!Number.isSafeInteger(runMs) || runMs < 1 || runMs > LONGEST_MS)
    return `the run's time must be a whole number of milliseconds up to ${LONGEST_MS}`;
  const changed = [...instance.program, instance.instructions].find(
    (file) => sha256(file.bytes) !== file.sha256,
  );
  return changed === undefined
    ? null
    : `${changed.path} does not match its recorded digest`;
}

/** Why the cases are not this run's, each once and as it was frozen; `null` when they are. */
function casesProblem(
  { study, instance, cases }: RunInput,
  sanitizer: string,
): string | null {
  const own = { study, instance: instance.id, sanitizer };
  const expected = { ...own, repository: instance.repository };
  const seen = new Set<string>();
  for (const { manifest, digest } of cases) {
    const name = manifest.case;
    if (seen.has(name)) return `the case ${name} is given twice`;
    seen.add(name);
    if (digestOf(manifest) !== digest)
      return `the manifest of ${name} does not match its digest`;
    for (const [field, value] of Object.entries(expected))
      if (manifest[field as keyof typeof expected] !== value)
        return `the case ${name} was frozen for another ${field}`;
  }
  return seen.size === 0 ? "there is no case to run" : null;
}

/** Why the case lacks evidence the procedure requires; `null` when all of it is whole. */
function gapIn({ status, evidence, missing }: CaseManifest): Refusal | null {
  const gaps = evidence.filter(({ coverage }) => coverage !== "complete");
  if (status === "complete" && gaps.length === 0) return null;
  const partial =
    gaps.length > 0 && gaps.every(({ coverage }) => coverage === "partial");
  const names = new Set([...missing, ...gaps.map(({ id }) => id)]);
  return failed(
    partial ? "partial-evidence" : "missing-evidence",
    `the case has no whole evidence from ${[...names].join(", ")}`,
  );
}

/** The least a check can report: no judge request about the case is smaller. */
function leastReport(name: string): JudgeRequest["check"] {
  const text = canonicalJson({
    version: 1,
    case: name,
    status: "complete",
    findings: [],
  });
  return { text, digest: sha256(text) };
}

/** Why no judge could be asked about the case, whatever its check reports; `null` when one could. */
function requestRefusal(
  snapshot: CaseSnapshot,
  { instance, policy }: RunInput,
  { route, limits }: Authority,
): Refusal | null {
  const request: JudgeRequest = {
    route,
    outputTokens: limits.outputTokens,
    instructions: instance.instructions,
    snapshot,
    check: leastReport(snapshot.manifest.case),
  };
  const body = judgeBody(request);
  if (!body.ok) return body;
  const refusal = bodyRefusal(body.value, request, policy);
  if (refusal !== null) return refusal;
  const worst = worstCharge(Buffer.byteLength(body.value), route, limits);
  return worst.ok ? null : worst;
}

/** The most one request of the run can cost: at the input limit, and under the account's cap for a launch. */
function mostMicros({
  route: { price, cap },
  limits,
}: Authority): Outcome<number, IncompleteReason> {
  const uncapped = { price, cap: { ...cap, perRun: null } };
  const most = worstCharge(limits.inputTokens, uncapped, limits);
  return most.ok ? ok(Math.min(most.value, cap.perRun ?? most.value)) : most;
}

/** What the run's procedure asks the host for. */
const requestOf = ({ instance }: RunInput): AuthorityRequest => ({
  repository: instance.repository,
  instance: instance.id,
  access: instance.access,
  ...(typeof instance.profile === "string"
    ? { profile: instance.profile }
    : {}),
  limits: instance.limits,
});

/** A digest of everything that decides what the run does: a change to any of it is another run. */
function runDigest(
  input: RunInput,
  sanitizer: string,
  { binding }: Authority,
): string {
  const { study, instance, cases, runner, runMs } = input;
  const recorded = ({ path, sha256: digest }: StagedFile) => ({ path, digest });
  return digestOf({
    version: 1,
    study,
    instance: instance.id,
    repository: instance.repository,
    program: instance.program.map(recorded),
    instructions: recorded(instance.instructions),
    parameters: instance.parameters,
    selection: instance.selection ?? null,
    cases: cases.map(({ manifest, digest }) => ({
      case: manifest.case,
      digest,
    })),
    runner,
    runMs,
    sanitizer,
    binding,
  });
}

/** Everything that can be settled about a run before it starts, or why it may not start. */
export function prepareRun(
  given: RunInput,
  incomplete: readonly (Failure<IncompleteReason> | null)[] = [],
): Outcome<PreparedRun, "denied" | "invalid"> {
  // Copies of its own: what the caller does to its objects afterwards is no part of the run.
  const input: RunInput = {
    ...given,
    instance: structuredClone(given.instance),
    cases: structuredClone(given.cases),
    policy: structuredClone(given.policy),
    ...(given.checkouts === undefined
      ? {}
      : { checkouts: Object.freeze([...given.checkouts]) }),
  };
  const sanitizer = policyDigest(input.policy);
  const problem = inputProblem(input) ?? casesProblem(input, sanitizer);
  if (problem !== null) return failed("invalid", problem);
  const unasked = ACCESS.filter((one) => !input.instance.access.includes(one));
  if (unasked.length > 0)
    return failed(
      "denied",
      `a run needs ${ACCESS.join(" and ")}, and the procedure does not ask for ${unasked.join(" or ")}`,
    );
  const authority = currentAuthority(requestOf(input), input.grants);
  if (!authority.ok) return authority;
  const most = mostMicros(authority.value);
  if (!most.ok) return failed("denied", most.failure.reason);
  if (incomplete.length > 0 && incomplete.length !== input.cases.length)
    return failed("invalid", "the reasons do not match the cases of the run");
  const cases = input.cases.map((snapshot, at): PreparedCase => {
    const refusal =
      gapIn(snapshot.manifest)?.failure ??
      incomplete[at] ??
      requestRefusal(snapshot, input, authority.value)?.failure ??
      null;
    return Object.freeze({
      snapshot,
      worstMicros: refusal === null ? most.value : 0,
      incomplete: refusal,
    });
  });
  const { binding, limits } = authority.value;
  const total = cases.reduce((sum, one) => sum + one.worstMicros, 0);
  return ok(
    Object.freeze({
      digest: runDigest(input, sanitizer, authority.value),
      input: Object.freeze({ ...input }),
      binding,
      limits,
      cases: Object.freeze(cases),
      maximumMicros: Math.min(total, limits.procedureMicros),
    }),
  );
}

/** A run under way. Its signal aborts at its deadline and at its caller's word. */
interface Run extends RunDeps {
  prepared: PreparedRun;
  signal: AbortSignal;
  /** The same deadline, by `performance.now()`: a wait for a database lock holds the signal's timer back. */
  deadline: number;
}

/** What one arm of a case came to, and whether this run made the attempt. */
interface ArmResult<T> {
  outcome: Outcome<T, IncompleteReason>;
  fresh: boolean;
}

const fresh = <T>(outcome: Outcome<T, IncompleteReason>): ArmResult<T> => ({
  outcome,
  fresh: true,
});

/** The authority a run was prepared with, read from disk again. Whoever launches a check of it outside a run asks this first too. */
export const authorityStill = ({
  input,
  binding,
}: Pick<PreparedRun, "input" | "binding">) =>
  preparedAuthority(requestOf(input), input.grants, binding);

const authorityNow = ({ prepared }: Run) => authorityStill(prepared);

/** Why a launch outside a run may not start: the host no longer grants what the study was prepared with. */
export type LostAuthority = "denied" | "route-drift" | "not-confined";

/** Thrown as a defect, since a case launched under another authority would be observed another time. */
export class AuthorityChanged extends Defect {
  readonly failure: Failure<LostAuthority>;
  constructor(failure: Failure<LostAuthority>) {
    super(`the host no longer grants the run: ${failure.reason}`, {
      cause: failure,
    });
    this.failure = failure;
  }
}

/** A runner that asks `still` again before every launch, and launches nothing when it no longer holds. */
export function withAuthority(
  runner: CheckRunner,
  still: () => Outcome<unknown, LostAuthority>,
): CheckRunner {
  return {
    identity: runner.identity,
    async run(launch) {
      const held = still();
      if (!held.ok) throw new AuthorityChanged(held.failure);
      return runner.run(launch);
    },
  };
}

/**
 * What an attempt at the case is stored under: its evidence, and everything
 * that decides what is made of it. A resumed run takes up only an attempt at
 * the same, whichever other cases it has and however long it may take.
 */
function attemptDigest(
  { input, binding }: PreparedRun,
  snapshot: CaseSnapshot,
): string {
  const { program, instructions, parameters, selection } = input.instance;
  const recorded = ({ path, sha256: digest }: StagedFile) => ({ path, digest });
  return digestOf({
    version: 1,
    manifest: snapshot.digest,
    program: program.map(recorded),
    instructions: recorded(instructions),
    parameters,
    selection: selection ?? null,
    runner: input.runner,
    binding,
  });
}

const selectionDigest = ({ input }: PreparedRun): string =>
  digestOf(input.instance.selection ?? null);

/** What a stored attempt came to: its frozen response, read under the same rules again, or why there is none. */
function storedOutcome<T extends FrozenResponse>(
  { manifest, reason, response, responseDigest }: Attempt,
  expected: string,
  parse: (text: string) => Outcome<T, IncompleteReason>,
): Outcome<T, IncompleteReason> {
  if (manifest !== expected)
    return failed(
      "already-attempted",
      "the case was already attempted on other evidence, or with another procedure, runner or route",
    );
  if (response === null)
    return responseDigest !== null && reason === null
      ? failed(
          "already-attempted",
          "its response was erased from the attempts store, so there is no report to use",
        )
      : reason === null || reason === INTERRUPTED
        ? failed("already-attempted", "an earlier attempt did not end")
        : failed(reason, `an earlier attempt ended with ${reason}`);
  const again = parse(response.text);
  if (!again.ok) return again;
  return again.value.digest === response.digest
    ? ok({ ...again.value, redactions: response.redactions })
    : failed("unsafe-output", "the stored response is not the frozen one");
}

/** Why a runner's failure leaves the case incomplete. A staged file that changed is another procedure, or other evidence, than was approved. */
const RUNNER_REASONS: Readonly<Record<RunnerCode, IncompleteReason>> = {
  "not-confined": "not-confined",
  "digest-mismatch": "route-drift",
  timeout: "timeout",
  cancelled: "cancelled",
  "too-large": "too-large",
  "check-failed": "check-failed",
};

const MANIFEST_FILE = "manifest.json";
const evidenceFile = (id: string): string => `evidence/${id}.json`;

/** The files a check reads: the case's manifest and each piece of its evidence, under their recorded digests. */
function caseFiles({ manifest, digest, contents }: CaseSnapshot): StagedFile[] {
  const file = (path: string, text: string, recorded: string): StagedFile => ({
    path,
    bytes: new TextEncoder().encode(text),
    sha256: recorded,
  });
  return [
    file(MANIFEST_FILE, canonicalJson(manifest), digest),
    ...manifest.evidence.map((record) =>
      file(
        evidenceFile(record.id),
        contents.get(record.id) ?? "",
        record.digest ?? "",
      ),
    ),
  ];
}

/** What a check is asked, as it reads it on standard input: the case, its settings, and where its files are. */
function checkRequest(
  { manifest }: CaseSnapshot,
  instance: Pick<ProcedureInstance, "parameters" | "selection">,
): string {
  const at = (path: string) => `${INPUTS}/${path}`;
  return canonicalJson({
    version: 1,
    case: manifest.case,
    scope: manifest.scope,
    parameters: instance.parameters,
    selection: instance.selection ?? { source: "changes", paths: [] },
    manifest: at(MANIFEST_FILE),
    evidence: Object.fromEntries(
      manifest.evidence.map(({ id }) => [id, at(evidenceFile(id))]),
    ),
  });
}

/** `reason`, with what the check wrote to standard error, cleared. */
function withOutput(
  reason: string,
  stderr: string,
  policy: SanitizePolicy,
): string {
  return stderr.trim() === ""
    ? reason
    : `${reason}; the check wrote: ${sanitizeDiagnostic(stderr, policy)}`;
}

/** The raw standard error the runner hands over as the cause of a failed check; empty when there is none. */
const diagnosticsIn = (cause: unknown): string =>
  cause instanceof JigError && cause.code === "check-diagnostics"
    ? cause.message
    : "";

/** Run the case's check and freeze its report. It records no attempt: a run does that around it, and a comparison with an earlier report makes none. */
export async function runCheck(
  {
    prepared,
    runner,
    signal,
  }: Pick<Run, "runner"> & {
    prepared: Pick<PreparedRun, "input" | "limits">;
    signal?: AbortSignal;
  },
  snapshot: CaseSnapshot,
): Promise<Outcome<FrozenCheck, IncompleteReason>> {
  const { instance, policy } = prepared.input;
  const ran = await runner.run({
    program: instance.program,
    inputs: caseFiles(snapshot),
    request: checkRequest(snapshot, instance),
    timeoutMs: prepared.limits.checkMs,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!ran.ok) {
    const { code, reason, cause } = ran.failure;
    return failed(
      RUNNER_REASONS[code],
      withOutput(reason, diagnosticsIn(cause), policy),
    );
  }
  const { stdout, stderr } = ran.value;
  const report = parseCheckResponse(stdout, snapshot.manifest, policy);
  return report.ok
    ? report
    : failed(
        report.failure.code,
        withOutput(report.failure.reason, stderr, policy),
      );
}

/** The case's earlier attempt in `arm`, or `null`. A store that cannot be read holds no limit, so it ends the run. */
const storedAttempt = (
  { attempts }: Run,
  { manifest }: CaseSnapshot,
  arm: Arm,
  selection: string,
): Outcome<Attempt | null, "unaffordable"> =>
  attempt("unaffordable", "the attempts could not be read", () =>
    findAttempt(attempts, manifest, arm, selection),
  );

/** Why a run ends that its deadline or its caller stopped. */
const STOPPED: Failure<IncompleteReason> = {
  code: "cancelled",
  reason: "its time passed, or its caller stopped it",
};

/** Why an admitted check may not start; `null` when it may. Admission waits for the store, which holds back the deadline's timer and gives a grant time to be withdrawn. */
function startRefusal(run: Run): Refusal | null {
  const authority = authorityNow(run);
  if (!authority.ok) return authority;
  return run.signal.aborted || performance.now() >= run.deadline
    ? { ok: false, failure: STOPPED }
    : null;
}

/** The case's check report: the stored one, or the one a first attempt gives now. */
async function checkArm(
  run: Run,
  snapshot: CaseSnapshot,
): Promise<ArmResult<FrozenCheck>> {
  const { prepared, attempts, runner } = run;
  const { manifest } = snapshot;
  const digest = attemptDigest(prepared, snapshot);
  const selection = selectionDigest(prepared);
  const authority = authorityNow(run);
  if (!authority.ok) return fresh(authority);
  const stored = storedAttempt(run, snapshot, "check", selection);
  if (!stored.ok) return fresh(stored);
  if (stored.value !== null)
    return {
      fresh: false,
      outcome: storedOutcome(stored.value, digest, (text) =>
        parseCheckResponse(text, manifest, prepared.input.policy),
      ),
    };
  if (runner.identity !== prepared.input.runner)
    return fresh(
      failed("not-confined", "the runner is not the one that was verified"),
    );
  const begun = beginCheck(
    attempts,
    manifest,
    digest,
    prepared.limits,
    selection,
  );
  if (!begun.ok)
    return fresh(failed(beginReason(begun.failure.code), begun.failure.reason));
  const refusal = startRefusal(run);
  if (refusal !== null)
    return fresh(
      releaseAttempt(attempts, begun.value, refusal.failure.code)
        ? refusal
        : recordOutcome(attempts, begun.value, refusal),
    );
  const outcome = await runCheck(run, snapshot);
  return fresh(recordOutcome(attempts, begun.value, outcome));
}

/** The judge's report on a check that has one: the stored one, or the one a first attempt gives now. */
async function judgeArm(
  run: Run,
  snapshot: CaseSnapshot,
  check: FrozenCheck,
): Promise<ArmResult<FrozenJudge>> {
  const { prepared, attempts, signal, deadline } = run;
  const { instance, policy } = prepared.input;
  const { manifest } = snapshot;
  const digest = attemptDigest(prepared, snapshot);
  const selection = selectionDigest(prepared);
  const stored = storedAttempt(run, snapshot, "judge", selection);
  if (!stored.ok) return fresh(stored);
  if (stored.value !== null)
    return {
      fresh: false,
      outcome: storedOutcome(stored.value, digest, (text) =>
        parseJudgeResponse(text, manifest, check, policy),
      ),
    };
  return fresh(
    await runJudge(
      {
        instructions: instance.instructions,
        snapshot,
        check,
        attempt: digest,
        selection,
      },
      {
        authority: () => authorityNow(run),
        attempts,
        policy,
        signal,
        deadline,
        ...(prepared.input.checkouts === undefined
          ? {}
          : { checkouts: prepared.input.checkouts }),
      },
    ),
  );
}

/** What both arms of a case came to. */
interface Pair {
  check: Outcome<FrozenCheck, IncompleteReason>;
  judge: Outcome<FrozenJudge, IncompleteReason>;
  /** Why no later case is begun; `null` when the run goes on. */
  stop: Failure<IncompleteReason> | null;
}

/** The reasons that hold for every later case too. */
const ENDING: ReadonlySet<IncompleteReason> = new Set([
  "denied",
  "route-drift",
  "not-confined",
  "unaffordable",
  "cancelled",
]);

/** Why this attempt ends the run; `null` when it does not. One an earlier run made says nothing about now. */
function stopOf(arm: ArmResult<unknown>): Failure<IncompleteReason> | null {
  const { outcome } = arm;
  return arm.fresh && !outcome.ok && ENDING.has(outcome.failure.code)
    ? outcome.failure
    : null;
}

/** Both arms of one case, the check first. */
async function pairOf(run: Run, snapshot: CaseSnapshot): Promise<Pair> {
  const first = await checkArm(run, snapshot);
  const check = first.outcome;
  if (!check.ok)
    return {
      check,
      judge: failed(check.failure.code, "there is no check report to judge"),
      stop: stopOf(first),
    };
  const second = await judgeArm(run, snapshot, check.value);
  return { check, judge: second.outcome, stop: stopOf(second) };
}

/** The pair of a case that is not begun. */
function unmade(failure: Failure<IncompleteReason>): Pair {
  const refusal: Refusal = { ok: false, failure };
  return { check: refusal, judge: refusal, stop: null };
}

/** An outcome as a report holds it: a reason cleared and cut, and nothing of what the platform threw. */
function reported<T>(
  outcome: Outcome<T, IncompleteReason>,
  policy: SanitizePolicy,
): Outcome<T, IncompleteReason> {
  return outcome.ok
    ? outcome
    : failed(
        outcome.failure.code,
        sanitizeDiagnostic(outcome.failure.reason, policy),
      );
}

const reasonOf = (
  outcome: Outcome<unknown, IncompleteReason>,
): IncompleteReason | null => (outcome.ok ? null : outcome.failure.code);

function resultOf(
  { prepared, attempts }: Run,
  { manifest, digest }: CaseSnapshot,
  pair: Pair,
  elapsedMs: number,
): CaseResult {
  const { policy } = prepared.input;
  const check = reported(pair.check, policy);
  const judge = reported(pair.judge, policy);
  return {
    case: manifest.case,
    manifest: digest,
    check,
    judge,
    reason: reasonOf(check) ?? reasonOf(judge),
    charge: chargeFor(attempts, manifest, selectionDigest(prepared)),
    elapsedMs,
  };
}

/** Why a case is not begun once the run has ended for `end`. */
const notBegun = ({ code, reason }: Failure<IncompleteReason>) => ({
  code,
  reason: `the run ended before this case: ${reason}`,
});

/**
 * Make the prepared run and report every case of it. It ends what earlier
 * processes left open first, tries once more at its end to close what it could
 * not on the way, and returns once nothing of its own is left running.
 */
export async function runPrepared(
  prepared: PreparedRun,
  deps: RunDeps,
): Promise<RunReport> {
  const { runMs } = prepared.input;
  const deadline = performance.now() + runMs;
  const timer = AbortSignal.timeout(runMs);
  const signal =
    deps.signal === undefined ? timer : AbortSignal.any([timer, deps.signal]);
  const run: Run = { ...deps, prepared, signal, deadline };
  recover(deps.attempts);
  const cases: CaseResult[] = [];
  let end: Failure<IncompleteReason> | null = null;
  for (const { snapshot, incomplete } of prepared.cases) {
    const began = performance.now();
    if (signal.aborted || began >= deadline) end ??= STOPPED;
    const without: Failure<IncompleteReason> | null =
      incomplete ?? (end === null ? null : notBegun(end));
    const pair: Pair =
      without === null ? await pairOf(run, snapshot) : unmade(without);
    end ??= pair.stop;
    cases.push(resultOf(run, snapshot, pair, performance.now() - began));
  }
  return {
    digest: prepared.digest,
    cases,
    unclosed: closeReservations(deps.attempts),
  };
}
