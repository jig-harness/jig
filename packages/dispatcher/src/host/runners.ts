// Scope: whether a runner can work now. One whose account has reached its limit
// or whose sign-in failed is passed over until it may work again, so that no
// attempt is spent on it. The reason goes to the log and to the Hub.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostClock } from "@jig/protocol/hub-client";
import {
  accountBudgets,
  canTrackBudget,
  type NoReading,
  publishesLimit,
} from "./account-budgets.ts";
import type { HostConfig, Runner } from "./config.ts";
import type { Answer } from "./harness.ts";
import { ProgramFailed, runTool, ToolFailed } from "./process.ts";
import {
  accountDigest,
  activeWindows,
  DEFAULT_LIMIT_MS,
  hasQuotaRoom,
  isResetTime,
  type LearnedLimit,
  type Look,
  quotaSignIn,
  windowLimit,
  sharedQuota,
  storedLimits,
} from "./quotas.ts";
import { runnerModelTier, scoutPickupRefusal } from "./runner-model.ts";
import type { Refused } from "./slot.ts";

/** How long a runner is passed over when nobody said until when. */
const UNKNOWN_MS = DEFAULT_LIMIT_MS;
/** The shortest time, also for a limit that says it is over already. */
const SHORTEST_MS = 60_000;
/** And the longest, whatever time was named. */
const LONGEST_MS = 31 * 86_400_000;
const LOOK_MS = 20_000;
/** The name of Claude Code's sign-in in a file of environment variables. */
export const CLAUDE_SIGN_IN = "CLAUDE_CODE_OAUTH_TOKEN";
/** And the directories of Codex's and Antigravity's. */
const CODEX_HOME = "CODEX_HOME";
const ANTIGRAVITY_HOME = "JIG_ANTIGRAVITY_HOME";
const ANTIGRAVITY_TOKEN = join(
  ".gemini",
  "antigravity-cli",
  "antigravity-oauth-token",
);
const OPENCODE_KEY_FILE = "JIG_OPENCODE_KEY_FILE";
const OPENCODE_BASE_URL = "JIG_OPENCODE_BASE_URL";
const ANTHROPIC_AUTH_TOKEN = "ANTHROPIC_AUTH_TOKEN";
const ANTHROPIC_BASE_URL = "ANTHROPIC_BASE_URL";
const ANTHROPIC_API_KEY = "ANTHROPIC_API_KEY";
/** Unit-provided Claude credentials and endpoint inherited when a claude runner
 * omits its own `signIn` and `baseUrl`. */
const CLAUDE_UNIT_VARS = [
  CLAUDE_SIGN_IN,
  ANTHROPIC_API_KEY,
  ANTHROPIC_AUTH_TOKEN,
  ANTHROPIC_BASE_URL,
] as const;
/** Sign-in variables taken out of the host process's environment at start so
 * only the matching runner's harness receives each one. */
export const SIGN_IN_VARS = [
  ...CLAUDE_UNIT_VARS,
  CODEX_HOME,
  ANTIGRAVITY_HOME,
  OPENCODE_KEY_FILE,
  OPENCODE_BASE_URL,
] as const;

type Env = Readonly<Record<string, string>>;
/** How long an idle account goes without asking its provider. The page calls a
 * reading old after five minutes. */
const IDLE_READ_MS = 240_000;
const isCodexRunner = (kind: Runner["kind"]) => kind === "codex";

/** Why a runner is passed over: its account's limit, or its sign-in. */
export interface Skip {
  readonly runner: string;
  readonly why: "limit" | "sign-in";
  readonly untilMs: number;
}

/** What the codes of a refusal say about the runner's account. Any other code
 * says nothing about it. */
const WHY: Readonly<Record<string, Skip["why"]>> = {
  "rate-limited": "limit",
  "budget-exhausted": "limit",
  "credential-revoked": "sign-in",
  unauthorized: "sign-in",
};

/** The file whose change signals that a failed sign-in was renewed. */
export function signInFile(
  { kind, signIn }: Runner,
  unitSignIn: Env,
): string | undefined {
  if (isCodexRunner(kind)) {
    const home = signIn ?? unitSignIn[CODEX_HOME] ?? process.env[CODEX_HOME];
    return home && join(home, "auth.json");
  }
  if (kind === "antigravity") {
    const home =
      signIn ?? unitSignIn[ANTIGRAVITY_HOME] ?? process.env[ANTIGRAVITY_HOME];
    return home && join(home, ANTIGRAVITY_TOKEN);
  }
  if (kind === "opencode")
    return (
      signIn ?? unitSignIn[OPENCODE_KEY_FILE] ?? process.env[OPENCODE_KEY_FILE]
    );
  return signIn;
}

/** Changes whenever the owner, or the harness, renews the sign-in. */
function stampOf(runner: Runner, unitSignIn: Env): string | undefined {
  const file = signInFile(runner, unitSignIn);
  if (!file) {
    if (isCodexRunner(runner.kind)) return "unit";
    return createHash("sha256")
      .update(JSON.stringify(CLAUDE_UNIT_VARS.map((name) => unitSignIn[name])))
      .digest("hex");
  }
  try {
    const { mtimeMs = 0, ino = 0 } =
      statSync(file, { throwIfNoEntry: false }) ?? {};
    return `${ino}:${mtimeMs}`;
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined;
    throw error;
  }
}

function optionalHttpsUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const isPlain =
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash;
  if (!isPlain)
    throw new ProgramFailed(`${ANTHROPIC_BASE_URL} is not a plain https URL`);
  return raw;
}

function claudeSignIn(file: string): Env {
  const lines = readFileSync(file, "utf8").split("\n");
  const entryOf = (name: string) =>
    lines
      .find((each) => each.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim();
  const token = entryOf(CLAUDE_SIGN_IN);
  if (!token) throw new ProgramFailed(`It holds no ${CLAUDE_SIGN_IN}`);
  const baseUrl = optionalHttpsUrl(entryOf(ANTHROPIC_BASE_URL));
  return baseUrl
    ? { [CLAUDE_SIGN_IN]: token, [ANTHROPIC_BASE_URL]: baseUrl }
    : { [CLAUDE_SIGN_IN]: token };
}

/** A line of an environment file, such as Claude's own sign-in: no key. */
const VARIABLE = /^[A-Z][A-Z0-9_]*=[^=]/;

function providerKeySignIn(file: string, baseUrl: string): Env {
  const key = readFileSync(file, "utf8").split(/\r?\n/, 1)[0]?.trim();
  if (!key || VARIABLE.test(key)) throw new ProgramFailed("It holds no key");
  return {
    [ANTHROPIC_AUTH_TOKEN]: key,
    [ANTHROPIC_BASE_URL]: baseUrl,
    [ANTHROPIC_API_KEY]: "",
  };
}

const isLook = (value: unknown): value is Look => {
  const { schema, state, resetsAtMs, reason } = (value ?? {}) as Record<
    string,
    unknown
  >;
  return (
    schema === "jig-runner-limits/v1" &&
    typeof state === "string" &&
    (resetsAtMs === null || typeof resetsAtMs === "number") &&
    typeof reason === "string"
  );
};

export interface RunnersOptions {
  readonly config: Pick<HostConfig, "harness" | "runners"> &
    Partial<Pick<HostConfig, "state" | "instance">>;
  /** The sign-in the unit holds for Claude Code. */
  readonly unitSignIn: Env;
  /** What every harness is given besides its sign-in. */
  readonly forEvery?: Env;
  readonly clock: HostClock;
  readonly log: (event: string, details?: object) => void;
  /** Told of all that are passed over, whenever that changes. */
  readonly changed: (skipped: readonly Skip[]) => void;
}

export function openRunners(options: RunnersOptions) {
  const { config, unitSignIn, forEvery = {}, clock, log, changed } = options;
  for (const runner of config.runners) reportModelPolicy(runner, log);
  const keyOf = (runner: Runner) => accountDigest(runner, unitSignIn);
  const shared = sharedQuota(clock, keyOf);
  const { state, instance } = config;
  const storage = state && instance ? { state, instance } : undefined;
  const limits = storage && storedLimits(storage);
  const budgets = accountBudgets(config.runners, {
    ...(storage ? { storage } : {}),
    unitSignIn,
    log,
  });
  const skips = new Map<
    Runner,
    Skip & { readonly stamp?: string; readonly learned?: LearnedLimit }
  >();

  const skippedRunners = () =>
    [...skips.values()].map(({ stamp: _, learned: _limit, ...skip }) => skip);
  const tell = () => changed(skippedRunners());

  function rememberSkip(
    runner: Runner,
    why: Skip["why"],
    reason: string,
    untilMs: number,
    stamp?: string,
    learned?: LearnedLimit,
  ) {
    const { name } = runner;
    skips.set(runner, {
      runner: name,
      why,
      untilMs,
      ...(stamp === undefined ? {} : { stamp }),
      ...(learned === undefined ? {} : { learned }),
    });
    const until = Temporal.Instant.fromEpochMilliseconds(untilMs).toString();
    log("runner-skipped", { runner: name, why, reason, until });
    tell();
  }

  function skip(
    runner: Runner,
    why: Skip["why"],
    reason: string,
    resetsAtMs = clock.now() + UNKNOWN_MS,
    shortestMs = SHORTEST_MS,
  ) {
    const nowMs = clock.now();
    const untilMs = Math.ceil(
      Math.min(Math.max(resetsAtMs, nowMs + shortestMs), nowMs + LONGEST_MS),
    );
    rememberSkip(
      runner,
      why,
      reason,
      untilMs,
      why === "sign-in" ? stampOf(runner, unitSignIn) : undefined,
    );
  }

  /** Whether the runner is not passed over, or no longer. */
  function isUsable(runner: Runner): boolean {
    const skipped = skips.get(runner);
    if (!skipped) return true;
    const stamp =
      skipped.stamp === undefined ? undefined : stampOf(runner, unitSignIn);
    const isMended = stamp !== undefined && stamp !== skipped.stamp;
    if (clock.now() < skipped.untilMs && !isMended) return false;
    back(runner);
    return true;
  }

  function back(runner: Runner) {
    if (!skips.delete(runner)) return;
    log("runner-back", { runner: runner.name });
    tell();
  }

  function canLaunch(runner: Runner): boolean {
    const usable = isUsable(runner);
    if (!limits) return usable;
    const external = limits.outside(runner);
    const credential = signInFile(runner, unitSignIn);
    const stamp = stampOf(runner, unitSignIn);
    const learned =
      stamp === undefined
        ? undefined
        : limits.learned(runner, credential, stamp);
    const saved = learned?.untilMs ?? 0;
    const untilMs = Math.max(external, saved);
    if (untilMs <= clock.now()) return usable;
    if (untilMs <= (skips.get(runner)?.untilMs ?? 0)) return false;
    if (saved > external)
      rememberSkip(
        runner,
        "limit",
        "A run reported the account limit",
        saved,
        stamp,
        learned,
      );
    else
      skip(
        runner,
        "limit",
        "An outside consumer reported the account limit",
        external,
        0,
      );
    return false;
  }

  const limitsFailures = new Set<Runner>();
  function limitsUnavailable(runner: Runner, reason: string) {
    if (limitsFailures.has(runner)) return;
    limitsFailures.add(runner);
    log("runner-limits-unavailable", { runner: runner.name, reason });
  }

  /** Ask the harness without an agent, from a directory outside its installation. */
  async function look(
    runner: Runner,
    env: Env,
    signal: AbortSignal,
  ): Promise<Look | undefined> {
    let cwd: string;
    try {
      cwd = mkdtempSync(join(tmpdir(), "jig-limits-"));
    } catch (error) {
      limitsUnavailable(runner, String(error));
      return undefined;
    }
    try {
      const { program } = config.harness;
      const startedAtMs = clock.now();
      const limits = { cwd, signal, timeoutMs: LOOK_MS, env };
      const said: unknown = JSON.parse(
        await runTool(program, ["limits", runner.kind], limits),
      );
      if (isLook(said)) {
        limitsFailures.delete(runner);
        // A harness can reuse a provider reading from before this invocation.
        const readAtMs = said.readAtMs ?? startedAtMs;
        return {
          ...said,
          readAtMs: Number.isSafeInteger(readAtMs)
            ? Math.min(readAtMs, startedAtMs)
            : 0,
        };
      }
      limitsUnavailable(
        runner,
        "The harness returned an invalid limits answer",
      );
    } catch (error) {
      if (error instanceof ToolFailed) {
        const lacksCommand =
          error.exit?.code === 2 &&
          error.exit.stderr.endsWith(
            "Error: Unexpected option or subcommand: `limits`.",
          );
        if (!lacksCommand && !signal.aborted)
          limitsUnavailable(runner, error.message);
      } else if (error instanceof SyntaxError) {
        limitsUnavailable(
          runner,
          "The harness returned invalid JSON for limits",
        );
      } else {
        throw error;
      }
    } finally {
      try {
        rmSync(cwd, { force: true, recursive: true });
      } catch {
        // A leftover in the temporary directory stands in no attempt's way.
      }
    }
    return undefined;
  }

  const singleVar = (name: string, value: string | undefined): Env =>
    value ? { [name]: value } : {};

  function envOf(runner: Runner): Env | undefined {
    const { kind, signIn, baseUrl } = runner;
    if (isCodexRunner(kind))
      return singleVar(CODEX_HOME, signIn ?? unitSignIn[CODEX_HOME]);
    if (kind === "antigravity")
      return singleVar(
        ANTIGRAVITY_HOME,
        signIn ?? unitSignIn[ANTIGRAVITY_HOME],
      );
    if (kind === "opencode")
      return {
        ...singleVar(
          OPENCODE_KEY_FILE,
          signIn ?? unitSignIn[OPENCODE_KEY_FILE],
        ),
        ...singleVar(
          OPENCODE_BASE_URL,
          baseUrl ?? unitSignIn[OPENCODE_BASE_URL],
        ),
      };
    if (!signIn)
      return Object.fromEntries(
        CLAUDE_UNIT_VARS.flatMap((name) =>
          unitSignIn[name] ? [[name, unitSignIn[name]]] : [],
        ),
      );
    try {
      return baseUrl
        ? providerKeySignIn(signIn, baseUrl)
        : claudeSignIn(signIn);
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      skip(runner, "sign-in", `The sign-in file cannot be used: ${said}`);
      return undefined;
    }
  }

  const unread = new Set<Runner>();
  /** Whether nobody can tell how near the runner's reserve is, for hours maybe:
   * its quota sign-in has ended or cannot be read. */
  function isUnread(runner: Runner): boolean {
    const { name, quotaSource, reserve } = runner;
    if (!reserve || !quotaSource) return false;
    if (quotaSignIn(quotaSource, clock.now()).state === "ready") {
      unread.delete(runner);
      return false;
    }
    if (!unread.has(runner)) {
      unread.add(runner);
      log("quota-unread", {
        runner: name,
        reason: "Usage is unavailable from the configured quota sign-in",
      });
    }
    return true;
  }

  async function seeLimits(runner: Runner, env: Env, signal: AbortSignal) {
    if (runner.quotaSource) {
      const signIn = quotaSignIn(runner.quotaSource, clock.now());
      if (signIn.state !== "ready") return undefined;
      return shared(runner, () => {
        return look(
          runner,
          {
            [CLAUDE_SIGN_IN]: signIn.token,
            ANTHROPIC_API_KEY: "",
            ANTHROPIC_AUTH_TOKEN: "",
            ANTHROPIC_BASE_URL: "",
          },
          signal,
        );
      });
    }
    return runner.reserve || runner.account
      ? shared(runner, () => look(runner, env, signal))
      : look(runner, env, signal);
  }

  const measuredAt = new Map<string, number>();
  /** The accounts whose last read brought nothing, and the sign-in it used. */
  const unanswered = new Map<
    string,
    { why: NoReading; stamp: string | undefined }
  >();
  function whyUnread(runner: Runner): NoReading {
    if (skips.get(runner)?.why === "sign-in") return "sign-in-ended";
    if (runner.quotaSource) {
      const current = quotaSignIn(runner.quotaSource, clock.now()).state;
      if (current !== "ready") return current;
    }
    const last = unanswered.get(keyOf(runner))?.why;
    return last === "access-expired"
      ? "not-read-yet"
      : (last ?? "not-read-yet");
  }

  /** Why a read brought nothing, or undefined when it brought windows. */
  function noReadingOf(
    { quotaSource }: Runner,
    seen: Look | undefined,
  ): NoReading | undefined {
    if (quotaSource) {
      const state = quotaSignIn(quotaSource, clock.now()).state;
      if (state !== "ready") return state;
    }
    if (seen?.cause === "not-permitted") return "not-permitted";
    if (seen?.state === "credential-revoked") return "sign-in-ended";
    return activeWindows(seen?.windows, clock.now()).length > 0
      ? undefined
      : "read-failed";
  }

  async function measure(runner: Runner, env: Env, signal: AbortSignal) {
    const atMs = clock.now();
    measuredAt.set(keyOf(runner), atMs);
    budgets.recordAttempt(runner, atMs);
    const key = keyOf(runner);
    const peers = config.runners
      .filter((member) => keyOf(member) === key)
      .map((member) => ({ member, stamp: stampOf(member, unitSignIn) }));
    const seen = await seeLimits(runner, env, signal);
    if (seen && !signal.aborted)
      for (const { member, stamp } of peers) {
        if (stamp === stampOf(member, unitSignIn))
          reconcileLimit(member, stamp, seen);
      }
    if (seen?.readAtMs !== undefined)
      budgets.remember(runner, seen, seen.readAtMs);
    const why = signal.aborted ? undefined : noReadingOf(runner, seen);
    if (why)
      unanswered.set(keyOf(runner), {
        why,
        stamp: stampOf(runner, unitSignIn),
      });
    else unanswered.delete(keyOf(runner));
    return seen;
  }

  function reconcileLimit(
    runner: Runner,
    stamp: string | undefined,
    seen: Look,
  ) {
    const nowMs = clock.now();
    const credential = signInFile(runner, unitSignIn);
    const skip = skips.get(runner);
    const persisted =
      stamp === undefined
        ? undefined
        : limits?.learned(runner, credential, stamp);
    const observed = skip?.stamp === stamp ? skip?.learned : undefined;
    const learned =
      observed && observed.refusedAtMs > (persisted?.refusedAtMs ?? -1)
        ? observed
        : persisted;
    // Even a conflicting provider reading gives the account time before the
    // next attempt. An in-flight reading from before a new refusal cannot clear it.
    if (
      !learned ||
      nowMs < learned.refusedAtMs + SHORTEST_MS ||
      !hasQuotaRoom(runner, seen, learned, nowMs)
    )
      return;
    if (persisted) limits?.clear(runner, credential);
    if (skip?.learned) back(runner);
    canLaunch(runner);
  }

  function limitDeadline(nowMs: number, refusedAtMs: number, reset?: number) {
    const untilMs = reset ?? refusedAtMs + UNKNOWN_MS;
    return Math.min(
      Math.max(isResetTime(untilMs) ? untilMs : 0, refusedAtMs + SHORTEST_MS),
      nowMs + LONGEST_MS,
    );
  }

  function learnLimit(
    runner: Runner,
    reason: string,
    resetsAtMs?: number,
    refusedAtMs = clock.now(),
  ) {
    const stamp = stampOf(runner, unitSignIn);
    const credential = signInFile(runner, unitSignIn);
    const nowMs = clock.now();
    const untilMs = limitDeadline(nowMs, refusedAtMs, resetsAtMs);
    const windows =
      resetsAtMs === undefined
        ? []
        : budgets.windowsAtRefusal(runner, refusedAtMs, resetsAtMs);
    let learned: LearnedLimit = {
      untilMs,
      refusedAtMs,
      ...(windows.length ? { windows } : {}),
    };
    if (limits && stamp !== undefined) {
      try {
        learned = limits.remember(runner, credential, stamp, learned);
      } catch {
        log("runner-limit-not-saved", { runner: runner.name });
      }
    }
    rememberSkip(runner, "limit", reason, learned.untilMs, stamp, learned);
  }

  /** Whether to read the account when nothing starts on it. A sign-in that may
   * not read its usage is asked once, and again when its file changes. */
  function canRefreshBudget(runner: Runner): boolean {
    if (runner.kind === "opencode") {
      const stamp = stampOf(runner, unitSignIn);
      const learned =
        stamp === undefined
          ? undefined
          : limits?.learned(runner, signInFile(runner, unitSignIn), stamp);
      return (
        skips.get(runner)?.learned !== undefined ||
        (learned?.untilMs ?? 0) > clock.now()
      );
    }
    if (!canTrackBudget(runner)) return false;
    if (
      runner.quotaSource ||
      isCodexRunner(runner.kind) ||
      runner.kind === "antigravity"
    )
      return true;
    const last = unanswered.get(keyOf(runner));
    return (
      publishesLimit(runner) &&
      (runner.signIn !== undefined ||
        unitSignIn[CLAUDE_SIGN_IN] !== undefined) &&
      (last?.why !== "not-permitted" ||
        last.stamp !== stampOf(runner, unitSignIn))
    );
  }

  function isIdleReadDue(runner: Runner, key: string, nowMs: number): boolean {
    const last =
      measuredAt.get(key) ??
      budgets.lastAttemptAt(runner, nowMs) ??
      budgets.lastReadAt(runner, nowMs);
    return last === undefined || nowMs - last >= IDLE_READ_MS;
  }

  function limitedUntil(runner: Runner): number | null {
    const skip = skips.get(runner);
    return skip?.why === "limit" && skip.untilMs > clock.now()
      ? skip.untilMs
      : null;
  }

  /** Keep from an attempt's answer what it says about the account. */
  function learn(runner: Runner, answer: Answer) {
    if (answer.kind !== "refused") return;
    const why = WHY[answer.code];
    if (!why) return;
    if (why === "limit") learnLimit(runner, answer.reason, answer.retryAtMs);
    else skip(runner, why, answer.reason, answer.retryAtMs);
  }

  /** What a slot keeps of a refusal, for `learnSaved` of the next process. */
  const savedRefusal =
    (runner: Runner) =>
    (said: Extract<Answer, { kind: "refused" }>): Refused => {
      const { code, reason, retryAtMs } = said;
      if (!WHY[code]) return { code, reason };
      const stamp = stampOf(runner, unitSignIn);
      const refusedAtMs = clock.now();
      return {
        code,
        reason,
        runner: runner.name,
        refusedAtMs,
        retryAtMs: retryAtMs ?? refusedAtMs + UNKNOWN_MS,
        ...(stamp === undefined ? {} : { stamp }),
      };
    };

  /** Restore what a saved refusal said, before a restarted host releases it.
   * One that is over, or not known to be of the current sign-in, says nothing. */
  function learnSaved(saved: Refused) {
    const { runner: name, code, reason, retryAtMs, stamp, refusedAtMs } = saved;
    const runner = config.runners.find((each) => each.name === name);
    if (!runner || retryAtMs === undefined) return;
    if (stamp === undefined || stamp !== stampOf(runner, unitSignIn)) return;
    const nowMs = clock.now();
    if (
      refusedAtMs !== undefined &&
      isResetTime(refusedAtMs) &&
      WHY[code] === "limit"
    ) {
      if (limitDeadline(nowMs, refusedAtMs, retryAtMs) > nowMs)
        learnLimit(runner, reason, retryAtMs, refusedAtMs);
    } else if (retryAtMs > nowMs) {
      learn(runner, { kind: "refused", code, reason, retryAtMs });
    }
  }

  return {
    accountBudgets: () => budgets.report(limitedUntil, whyUnread, clock.now()),

    /** A future reset only when every candidate is stopped by an account limit. */
    capacityUntil(candidates: readonly Runner[]): number | undefined {
      const limits = candidates.map(limitedUntil);
      return limits.length && limits.every((until) => until !== null)
        ? Math.min(...limits)
        : undefined;
    },

    async refreshBudgets(signal: AbortSignal) {
      let read = false;
      const seenAccounts = new Set<string>();
      for (const runner of config.runners) {
        if (signal.aborted) break;
        if (!canRefreshBudget(runner)) continue;
        const key = keyOf(runner);
        if (seenAccounts.has(key)) continue;
        seenAccounts.add(key);
        if (!isIdleReadDue(runner, key, clock.now())) continue;
        const env = envOf(runner);
        if (env && (await measure(runner, { ...env, ...forEvery }, signal)))
          read = true;
      }
      return read;
    },
    isUsable,
    isUnread,
    canLaunch,
    skippedRunners,

    /** Say of each runner whose time has come that it is back. The Hub offers
     * nothing to a host without one, so no offer would make it look. */
    lookAgain() {
      for (const runner of config.runners) canLaunch(runner);
    },

    /** The runner's sign-in for one harness, or undefined when the runner
     * cannot work now and is passed over from here. */
    async ready(runner: Runner, signal: AbortSignal): Promise<Env | undefined> {
      if (!canLaunch(runner)) return undefined;
      const signIn = envOf(runner);
      const env = signIn && { ...signIn, ...forEvery };
      if (!env) return undefined;
      const seen = await measure(runner, env, signal);
      if (!canLaunch(runner)) return undefined;
      const reserve = seen && windowLimit(seen, runner, clock.now());
      if (reserve) {
        skip(runner, "limit", reserve.reason, reserve.resetsAtMs, 0);
        return undefined;
      }
      const why = seen && WHY[seen.state];
      if (!why || (runner.quotaSource && why === "sign-in")) return env;
      skip(runner, why, seen.reason, seen.resetsAtMs ?? undefined);
      return undefined;
    },

    /** Keep from an attempt's answer what it says about the account. */
    learn,
    savedRefusal,
    learnSaved,
  };
}

function reportModelPolicy(runner: Runner, log: RunnersOptions["log"]) {
  const { name, stages } = runner;
  const tier = runnerModelTier(runner);
  if (tier === undefined)
    log("runner-model-unclassified", {
      runner: name,
      reason: "Model not classified",
    });
  if (tier !== "scout") return;
  if (!stages || stages.includes("pickup"))
    log("runner-pickup-refused", {
      runner: name,
      reason: scoutPickupRefusal(runner),
    });
  if (!stages || stages.includes("repair"))
    log("runner-repair-warning", {
      runner: name,
      reason: `${name} uses a Scout model for repairs (ADR-0009). Remove repair from its stages or choose another model.`,
    });
}

export type Runners = ReturnType<typeof openRunners>;
