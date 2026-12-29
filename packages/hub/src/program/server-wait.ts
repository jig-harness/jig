// Scope: a start whose PostgreSQL server is away, or where a session that was cut
// off still holds the lock on the decisions. It waits and tries again. Every
// other refusal ends the start, and so does another start that took over.
import type { HubClock } from "../core/clock.ts";
import type { RecoveryFence } from "../recovery-log/port.ts";
import { PostgresFailure } from "../storage/postgres/failure.ts";
import { type Code, primary, Refusal } from "./failure.ts";
import { LEAST_RUN_MS } from "./pause-watch.ts";

/** The server cannot be reached, gave no answer in time, or ends its sessions:
 * the codes of a session here, of PostgreSQL and of its driver. A refused
 * password (28P01) or a database that is not there (3D000) is none of them. */
const AWAY =
  /^(?:lost|deadline|paused|08[0-9A-Z]{3}|57P0[1235]|ERR_POSTGRES_(?:CONNECTION_[A-Z]+|IDLE_TIMEOUT))$/;

/** PostgreSQL's code for a lock that took too long. */
const LOCKED = "55P03";

/** Between two tries. The last one repeats. */
const WAITS_MS = [1_000, 5_000, 15_000, 30_000] as const;

/** The code of the server, its driver or a session in the innermost cause. */
function serverProblem(error: unknown): string | undefined {
  let problem: string | undefined;
  let at = primary(error);
  for (let depth = 0; depth < 8 && at instanceof Object; depth++) {
    const { name, code, errno, cause } = at as Record<string, unknown>;
    if (typeof errno === "string") problem = errno;
    else if (name === "TimeoutError") problem = "deadline";
    else if (typeof code === "string") problem = code;
    at = cause;
  }
  return problem;
}

const fenceOf = (run: string | undefined) => run?.split(" ")[0];

const isLock = (error: unknown): boolean =>
  error instanceof PostgresFailure
    ? error.code === LOCKED
    : error instanceof Error && isLock(error.cause);

export interface ServerWaitOptions {
  readonly clock: HubClock;
  /** The monotonic reading when this start began. */
  readonly startedAtMs: number;
  /** What the last run on this store left beside it: its fence, a space and the
   * count of its commits. A Hub that starts, or that decides, changes it. */
  readonly lastRun: () => string | undefined;
  /** The session that holds the lock on the decisions, or `known` while that
   * session is there. */
  readonly decider: (known?: string) => Promise<string | undefined>;
  readonly onWait: (
    why: "away" | "held" | "ended",
    code: Code | undefined,
    problem: string,
  ) => void;
}

export function serverWait({
  clock,
  startedAtMs,
  lastRun,
  decider,
  onWait,
}: ServerWaitOptions) {
  let met: unknown;
  let tries = 0;
  let told: string | undefined;
  let known: { readonly run: string | undefined } | undefined;
  let hasWaited = false;
  /** The fence that this try got from the log. No other Hub can have it. */
  let ours: number | undefined;

  /** A Hub that started meanwhile keeps the store, and once this start has
   * waited, so does one that decided. What this try wrote itself stands under
   * its own fence. */
  function requireNoOther() {
    const run = lastRun();
    const isOurs = ours !== undefined && fenceOf(run) === String(ours);
    const isSame = hasWaited
      ? run === known?.run
      : fenceOf(run) === fenceOf(known?.run);
    if (known && !isSame && !isOurs)
      throw new Refusal(
        "recovery-unsafe",
        undefined,
        "another Hub used this store during this start",
      );
    return run;
  }

  /** What ended the try, when it can pass. */
  function passing(error: unknown) {
    const refused = primary(error);
    const code = refused instanceof Refusal ? refused.code : undefined;
    if (
      code !== undefined &&
      code !== "storage-unavailable" &&
      code !== "recovery-unavailable"
    )
      return undefined;
    // A refused recovery says only that the log or the database did not answer.
    const cause = code === "recovery-unavailable" ? (met ?? error) : error;
    const problem = serverProblem(cause);
    if (problem === undefined) return undefined;
    const locked = isLock(primary(cause));
    // A lock in the log's database has no name here, so only time tells.
    if (problem !== LOCKED && !AWAY.test(problem)) return undefined;
    return { code, problem, locked };
  }

  /** The session to wait for, unless it let go of the lock meanwhile. */
  async function holder() {
    try {
      return { session: await decider() };
    } catch (error) {
      if (AWAY.test(serverProblem(error) ?? "")) return "away" as const;
      throw error;
    }
  }

  /** Whether the session is there still, as far as anybody can tell. */
  async function remains(session: string) {
    try {
      return (await decider(session)) !== undefined;
    } catch (error) {
      // Any other refusal is for the start itself to name.
      return AWAY.test(serverProblem(error) ?? "");
    }
  }

  return {
    /** Before each try. */
    begin() {
      met = undefined;
      ours = undefined;
      known ??= { run: lastRun() };
    },
    /** Told what the try met. The first problem of the server explains it. */
    meet(error: unknown) {
      if (met === undefined && error instanceof Object) {
        const problem = serverProblem(error) ?? "";
        if (AWAY.test(problem) || /^[0-9A-Z]{5}$/.test(problem)) met = error;
      }
    },
    /** Before a try moves the fence, which would stop the other Hub. A start
     * that has not waited takes the store over from a Hub that served before
     * it, as every start does. */
    requireNoOther,
    /** Told of the fence that the log gave this try. Until then another start
     * can get the same one. */
    fenced({
      coordinatorFenceToken,
    }: Pick<RecoveryFence, "coordinatorFenceToken">) {
      ours = coordinatorFenceToken;
    },
    /** Wait, and say whether to try again after `error`. This keeps nothing
     * open, so another Hub can start and serve meanwhile. */
    async again(error: unknown): Promise<boolean> {
      const ended = passing(error);
      if (!ended) return false;
      // Another Hub can also have started while this try still ran.
      hasWaited = true;
      known = { run: requireNoOther() };
      const hasFenced = ours !== undefined;
      ours = undefined;
      const found = ended.locked ? await holder() : "away";
      const session = found === "away" ? undefined : found.session;
      // One that let go of the lock may belong to a Hub that serves, so nothing
      // waits for that. Once this try has its fence, it was a session that this
      // start itself had just closed, or a Hub that started later. That Hub
      // leaves its own run, which ends this start after the wait.
      if (found !== "away" && session === undefined && !hasFenced) return false;
      const lock = session === undefined ? "ended" : "held";
      const why = found === "away" ? found : lock;
      if (told !== why) onWait(why, ended.code, ended.problem);
      told = why;
      for (;;) {
        const leftMs = LEAST_RUN_MS - (clock.monotonicMs() - startedAtMs);
        const waitMs = WAITS_MS[Math.min(tries, WAITS_MS.length - 1)] ?? 0;
        tries += 1;
        await clock.sleep(Math.max(0, Math.min(leftMs, waitMs)));
        requireNoOther();
        if (leftMs <= waitMs) return false;
        if (session === undefined || !(await remains(session))) return true;
      }
    },
  };
}

export type ServerWait = ReturnType<typeof serverWait>;
