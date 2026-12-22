/**
 * Small CLI primitives every skill's entry scripts share: exit-code plumbing,
 * the command-line boundary (`runMain`) and the few pure helpers every entry
 * point needs. Process spawning lives in `proc.ts`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleepMs } from "node:timers/promises";
import { failureFields } from "./errors.ts";
import { guardStderr, log, logEnabled, setLogScript } from "./log.ts";
import type { Failure } from "./outcome.ts";
import { currentMs } from "./time.ts";

interface CliIoScope {
  stdin: string | undefined;
  deadlineAt: number | undefined;
  /** Aborts at `deadlineAt`, so work already under way is cancelled, not merely unwatched. */
  signal: AbortSignal | undefined;
  env: NodeJS.ProcessEnv | undefined;
  onStdout: (chunk: string) => void;
  onStderr: (chunk: string) => void;
}

const cliIoStorage = new AsyncLocalStorage<CliIoScope>();

/**
 * The active in-process CLI scope's cancellation signal, or `undefined`
 * outside one. Work that blocks on its own timer rather than through a
 * scoped runner (a lock wait, a poll) reads this so the scope deadline
 * cancels it too, instead of leaving it to acquire a resource and mutate
 * after the caller already saw the timeout.
 */
export function cliScopeSignal(): AbortSignal | undefined {
  return cliIoStorage.getStore()?.signal;
}

/**
 * Clamp `timeoutSec` to the active in-process CLI scope's remaining deadline
 * (if any). Returns `0` when the scope's deadline has already elapsed.
 */
function effectiveCliTimeoutSec(
  timeoutSec: number | undefined,
): number | undefined {
  const deadlineAt = cliIoStorage.getStore()?.deadlineAt;
  if (deadlineAt === undefined) return timeoutSec;
  const remaining = Math.max(0, Math.ceil((deadlineAt - currentMs()) / 1000));
  if (remaining === 0) return 0;
  return timeoutSec === undefined ? remaining : Math.min(timeoutSec, remaining);
}

/**
 * Return `env` when explicitly supplied, or the active in-process CLI scope's
 * inherited environment (if any) so child spawns inside `runCliInProcess`
 * observe the same environment a subprocess child would.
 */
function effectiveCliEnv(
  env: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv | undefined {
  return env ?? cliIoStorage.getStore()?.env;
}

/** Write raw text to stdout, or to the active in-process capture scope. */
export function writeCliStdout(text: string): void {
  const scope = cliIoStorage.getStore();
  if (scope !== undefined) {
    scope.onStdout(text);
    return;
  }
  process.stdout.write(text);
}

/** Write raw text to stderr, or to the active in-process capture scope. */
export function writeCliStderr(text: string): void {
  const scope = cliIoStorage.getStore();
  if (scope !== undefined) {
    scope.onStderr(text);
    return;
  }
  guardStderr();
  try {
    process.stderr.write(text);
  } catch {
    // Standard error is unusable; the exit code still carries the outcome.
  }
}

/** Print one line to stdout (`console.log` equivalent), respecting in-process capture. */
export function printCliOut(line: string | number): void {
  writeCliStdout(`${line}\n`);
}

/** Print one line to stderr (`console.error` equivalent), respecting in-process capture. */
export function printCliErr(...parts: readonly string[]): void {
  writeCliStderr(`${parts.join(" ")}\n`);
}

export interface InProcessCliOptions {
  stdin?: string;
  stderr?: "pipe" | "inherit" | "ignore";
  timeoutSec?: number;
  env?: NodeJS.ProcessEnv;
}

export interface InProcessCliResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  bufferExceeded: boolean;
  spawnFailed: boolean;
  stderrTail: string;
}

function mergeRunSignal(
  caller: AbortSignal | undefined,
): AbortSignal | undefined {
  const scope = cliIoStorage.getStore()?.signal;
  if (caller === undefined) return scope;
  if (scope === undefined || scope === caller) return caller;
  return AbortSignal.any([caller, scope]);
}

function resolveRunScope<
  O extends {
    timeoutSec?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
>(
  rawOpts: O,
): { expired: true; result: InProcessCliResult } | { expired: false; opts: O } {
  const effective = effectiveCliTimeoutSec(rawOpts.timeoutSec);
  if (effective === 0) {
    return { expired: true, result: expiredCliResult() };
  }
  const effectiveEnv = effectiveCliEnv(rawOpts.env);
  // Either the caller's own cancellation or the enclosing CLI scope's
  // deadline must stop the work: one does not replace the other.
  const signal = mergeRunSignal(rawOpts.signal);
  if (
    effective === rawOpts.timeoutSec &&
    effectiveEnv === rawOpts.env &&
    signal === rawOpts.signal
  ) {
    return { expired: false, opts: rawOpts };
  }
  return {
    expired: false,
    opts: {
      ...rawOpts,
      ...(effective === undefined ? {} : { timeoutSec: effective }),
      ...(effectiveEnv === undefined ? {} : { env: effectiveEnv }),
      ...(signal === undefined ? {} : { signal }),
    },
  };
}

/**
 * Wrap a process or forge runner so calls executed inside `runCliInProcess`
 * inherit its remaining deadline and scoped environment.
 */
export function withRunScope<T, O extends { timeoutSec?: number }>(
  fn: (argv: string[], opts: O) => Promise<T>,
): (argv: string[], opts: O) => Promise<T> {
  return (argv, rawOpts) => {
    const scoped = resolveRunScope(rawOpts as O & { env?: NodeJS.ProcessEnv });
    if (scoped.expired) {
      return Promise.resolve(scoped.result as unknown as T);
    }
    return fn(argv, scoped.opts as O);
  };
}

function computeScopeDeadline(
  timeoutSec: number | undefined,
  parentDeadline: number | undefined,
): number | undefined {
  const ownDeadline =
    timeoutSec === undefined
      ? undefined
      : currentMs() + Math.max(0, timeoutSec) * 1000;
  if (parentDeadline !== undefined && ownDeadline !== undefined) {
    return Math.min(parentDeadline, ownDeadline);
  }
  return ownDeadline ?? parentDeadline;
}

function makeStderrWriter(
  stderrMode: "pipe" | "inherit" | "ignore",
  parentScope: CliIoScope | undefined,
  errChunks: string[],
): (chunk: string) => void {
  if (stderrMode === "ignore") return () => undefined;
  if (stderrMode === "pipe") return (chunk) => void errChunks.push(chunk);
  if (parentScope !== undefined) return (chunk) => parentScope.onStderr(chunk);
  return (chunk) => {
    guardStderr();
    try {
      process.stderr.write(chunk);
    } catch {
      // Standard error is unusable; the exit code still carries the outcome.
    }
  };
}

function expiredCliResult(): InProcessCliResult {
  return {
    code: 124,
    stdout: "",
    stderr: "",
    timedOut: true,
    bufferExceeded: false,
    spawnFailed: false,
    stderrTail: "",
  };
}

/**
 * How long the scope waits after the deadline for the entry to settle before
 * the caller proceeds. Cooperative cancellation (a scoped runner, a poll or a
 * lock wait observing the scope signal) settles in microtasks, so this is
 * generous; an entry that ignores the signal is still bounded by the race
 * that produced the deadline, and the grace never extends that bound.
 */
const SCOPE_STOP_GRACE_MS = 100;

/** Wait for `work` to settle, or for `ms` to pass, whichever comes first. Never rejects. */
async function settlesWithin(
  work: Promise<unknown>,
  ms: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      grace,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run a CLI entry function in-process with isolated stdout/stderr/stdin
 * capture via `AsyncLocalStorage` (never mutating `process.stdout`,
 * `process.stderr`, `process.stdin`, `process.env`, or `process.cwd()`).
 */
export async function runCliInProcess(
  fn: () => Promise<number>,
  opts: InProcessCliOptions = {},
): Promise<InProcessCliResult> {
  const parentScope = cliIoStorage.getStore();
  const deadlineAt = computeScopeDeadline(
    opts.timeoutSec,
    parentScope?.deadlineAt,
  );
  if (deadlineAt !== undefined && currentMs() >= deadlineAt) {
    return expiredCliResult();
  }
  // The bound is enforced while the entry function runs: the scope's signal
  // aborts every runner inside it at the deadline, so work already under way
  // is cancelled rather than left running after the caller proceeds.
  const controller =
    deadlineAt === undefined ? undefined : new AbortController();
  const timer =
    controller === undefined
      ? undefined
      : setTimeout(
          () => controller.abort(),
          Math.max(1, (deadlineAt ?? 0) - currentMs()),
        );
  timer?.unref?.();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const scope: CliIoScope = {
    stdin: opts.stdin,
    deadlineAt,
    signal: controller?.signal,
    env: opts.env ?? parentScope?.env,
    onStdout: (chunk) => void outChunks.push(chunk),
    onStderr: makeStderrWriter(opts.stderr ?? "pipe", parentScope, errChunks),
  };
  // The bound also ends the wait itself, not only the signal: an operation
  // that never reaches a scoped runner still cannot hold the caller past the
  // deadline. Cooperative work it did start is cancelled by the same signal.
  const deadlineReached = new Promise<"deadline">((resolve) => {
    controller?.signal.addEventListener("abort", () => resolve("deadline"), {
      once: true,
    });
  });
  let code: number | "deadline";
  const entry = executeInCliScope(scope, fn);
  try {
    code =
      controller === undefined
        ? await entry
        : await Promise.race([entry, deadlineReached]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (code === "deadline") {
    // The signal is already aborted, so a cooperative entry settles now; wait
    // its bounded moment so the operation has stopped (and cannot still
    // acquire a lock and write state) before the caller retries or proceeds.
    await settlesWithin(entry, SCOPE_STOP_GRACE_MS);
    return expiredCliResult();
  }
  // A late completion is not a success: work that outlived the bound answers
  // as timed out whatever exit code it produced.
  const expired = deadlineAt !== undefined && currentMs() >= deadlineAt;
  const stderr = errChunks.join("");
  return {
    code: expired ? 124 : code,
    stdout: outChunks.join(""),
    stderr,
    timedOut: expired,
    bufferExceeded: false,
    spawnFailed: false,
    stderrTail: stderr.trimEnd(),
  };
}

async function executeInCliScope(
  scope: CliIoScope,
  fn: () => Promise<number>,
): Promise<number> {
  try {
    return await cliIoStorage.run(scope, fn);
  } catch (error) {
    if (error instanceof ExitError) return error.code;
    const msg = error instanceof Error ? error.message : String(error);
    scope.onStderr(`${msg}\n`);
    return 1;
  }
}

/** The exit code of a command line the parser refuses. */
export const USAGE_EXIT = 2;

/**
 * Exit codes travel as exceptions so `main()` can return them in one place.
 * `cause` keeps the failure that led to the exit, for `JIG_LOG=debug`.
 */
export class ExitError extends Error {
  readonly code: number;
  constructor(code: number, message?: string, options?: { cause?: unknown }) {
    super(message ?? `exit ${code}`, options);
    this.name = "ExitError";
    this.code = code;
  }
}

/**
 * Print `lines` to stderr. A line that cannot be written is lost: the exit
 * that follows must not become a reporting error instead.
 */
function printLines(lines: readonly string[]): void {
  const scope = cliIoStorage.getStore();
  if (scope !== undefined) {
    for (const line of lines) scope.onStderr(`${line}\n`);
    return;
  }
  guardStderr();
  for (const line of lines) {
    try {
      console.error(line);
    } catch {
      // Standard error is unusable; the exit code still carries the outcome.
    }
  }
}

/** Print `lines` to stderr and throw the exit code. */
export function fail(code: number, ...lines: string[]): never {
  printLines(lines);
  throw new ExitError(code);
}

/**
 * `fail`, keeping `cause` (the error or failed child that led here) on the
 * exit, so the boundary can show it under `JIG_LOG=debug`.
 */
export function failFrom(
  cause: unknown,
  code: number,
  ...lines: string[]
): never {
  printLines(lines);
  throw new ExitError(code, undefined, { cause });
}

/**
 * The command-line boundary. Run an async `main` and translate its outcome
 * into the process exit code — via `process.exitCode`, never
 * `process.exit()`, so pending stdout writes to a pipe are flushed rather
 * than truncated. An unexpected error is reported as `<name>: <message>`;
 * under `JIG_LOG=debug` every failure, an `ExitError` included, is also
 * reported with its stack, its causes and a failed child's error output.
 */
export function runMain(name: string, main: () => Promise<number>): void {
  void mainExit(name, main).then((code) => {
    process.exitCode = code;
  });
}

/**
 * The exit code `runMain` gives `main`, for a program that runs a script's
 * `main` inside itself. Never rejects.
 */
export async function mainExit(
  name: string,
  main: () => Promise<number>,
): Promise<number> {
  setLogScript(name);
  try {
    return await main();
  } catch (e) {
    try {
      if (!(e instanceof ExitError)) {
        log.error(e instanceof Error ? e.message : String(e));
        if (logEnabled("debug")) log.debug("stack", failureFields(e));
      } else if (logEnabled("debug"))
        log.debug(`exit ${e.code}`, failureFields(e));
    } catch {
      // The logger does not throw; a getter on the error itself might.
    }
    return e instanceof ExitError ? e.code : 1;
  }
}

/**
 * The exit of a command stopped by `failure`: exit 1, its reason logged as
 * an error, as `runMain` reports an error that reaches it; under
 * `JIG_LOG=debug` its cause follows with its stack.
 */
export function failureExit(failure: Failure): number {
  log.error(failure.reason);
  if (failure.cause !== undefined && logEnabled("debug"))
    log.debug("stack", failureFields(failure.cause));
  return 1;
}

/** Digits-only, per the bash `case` guards on PR numbers and counters. */
export function isDigits(s: string): boolean {
  return /^[0-9]+$/.test(s);
}

/**
 * `isDigits`, plus a bound that keeps the result safe to hand to
 * `Number.parseInt` without precision loss or an `Infinity` result.
 * `isDigits` alone accepts an arbitrarily long run of digits —
 * `current-round.ts` learned this the hard way (`'9'.repeat(400)` parses to
 * `Infinity`, which a `round >= N` cutoff then arms off) and fixed its own
 * `isRoundOrdinal` with this exact pairing, without exporting it — so the
 * next script accepting a bare ordinal (`triage-ladder.ts --round`) re-invented
 * the narrower, unsafe `isDigits`-only check instead of reusing it. Exported
 * here, the one shared primitives module, so a third script has this to reach
 * for instead of a third variant.
 */
export function isSafeDigits(s: string): boolean {
  return isDigits(s) && Number.isSafeInteger(Number(s));
}

/**
 * An environment variable read the way the bash predecessors' `${VAR:-def}`
 * read it: UNSET and EMPTY both take the default. `?? def` does not — it keeps
 * `''`, which every consumer here then rejects as non-numeric, so a variable
 * exported empty by optional templating (`REFLECT_THRESHOLD="$SOMETHING"` with
 * `SOMETHING` unset) turned a documented default into a usage exit 2. Same
 * semantics `readTimeoutEnv` in proc.ts already applies to GH_CALL_TIMEOUT
 * — those were the only two `${VAR:-…}` reads in the ported surface, and this
 * is now the other one.
 */
export function envOrDefault(name: string, def: string): string {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? def : raw;
}

/** Wait for the delay, or return normally when the caller aborts it. */
export async function sleep(
  seconds: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await sleepMs(
      seconds * 1000,
      undefined,
      signal === undefined ? {} : { signal },
    );
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  }
}

/**
 * Quote a string so POSIX `sh`/`bash` reads it back as this one literal — for
 * rendering a suggested command in diagnostics. A path or prompt CAN contain
 * an apostrophe; the `'\''` idiom survives it.
 */
export function shellQuote(s: string): string {
  if (s !== "" && /^[A-Za-z0-9_\-./:=+@%^]+$/.test(s)) return s;
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * Read all of stdin (the reply-body channel). Byte-faithful: no trailing
 * newline is ever stripped — the bash original needed a sentinel-char dance to
 * keep a deliberate trailing blank line alive through `$(cat)`, which strips
 * ALL trailing newlines; reading the stream directly has no such step to
 * defend against.
 */
export async function readStdinAll(): Promise<string> {
  const scope = cliIoStorage.getStore();
  if (scope !== undefined) return scope.stdin ?? "";
  process.stdin.setEncoding("utf8");
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}
