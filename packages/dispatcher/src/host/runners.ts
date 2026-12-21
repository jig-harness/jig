// Scope: whether a runner can work now. One whose account has reached its limit
// or whose sign-in failed is passed over until it may work again, so that no
// attempt is spent on it. The reason goes to the log and to the Hub.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { HostClock } from "@jig/protocol/hub-client";
import type { HostConfig, Runner } from "./config.ts";
import type { Answer } from "./harness.ts";
import { ProgramFailed, runTool } from "./process.ts";
import {
  DEFAULT_LIMIT_MS,
  type Look,
  outsideLimit,
  quotaSignIn,
  reserveReached,
  sharedQuota,
} from "./quotas.ts";

/** How long a runner is passed over when nobody said until when. */
const UNKNOWN_MS = DEFAULT_LIMIT_MS;
/** The shortest time, also for a limit that says it is over already. */
const SHORTEST_MS = 60_000;
/** And the longest, whatever time was named. */
const LONGEST_MS = 31 * 86_400_000;
const LOOK_MS = 20_000;
/** The name of Claude Code's sign-in in a file of environment variables. */
export const CLAUDE_SIGN_IN = "CLAUDE_CODE_OAUTH_TOKEN";
/** And the directory of Codex's. */
const CODEX_HOME = "CODEX_HOME";

type Env = Readonly<Record<string, string>>;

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

/** Codex without a sign-in of its own uses the one the unit names. */
function signInFile({ kind, signIn }: Runner): string | undefined {
  if (kind !== "codex") return signIn;
  const home = signIn ?? process.env[CODEX_HOME];
  return home && join(home, "auth.json");
}

/** Changes whenever the owner, or the harness, renews the sign-in. */
function stampOf(runner: Runner): string {
  const file = signInFile(runner);
  if (!file) return "";
  const { mtimeMs = 0, ino = 0 } =
    statSync(file, { throwIfNoEntry: false }) ?? {};
  return `${ino}:${mtimeMs}`;
}

function claudeSignIn(file: string): Env {
  const line = readFileSync(file, "utf8")
    .split("\n")
    .find((each) => each.startsWith(`${CLAUDE_SIGN_IN}=`));
  const token = line?.slice(CLAUDE_SIGN_IN.length + 1).trim();
  if (!token) throw new ProgramFailed(`It holds no ${CLAUDE_SIGN_IN}`);
  return { [CLAUDE_SIGN_IN]: token };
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
  const shared = sharedQuota(clock);
  const skips = new Map<Runner, Skip & { readonly stamp: string }>();

  const skippedRunners = () =>
    [...skips.values()].map(({ stamp: _, ...skip }) => skip);
  const tell = () => changed(skippedRunners());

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
    const { name } = runner;
    const stamp = stampOf(runner);
    skips.set(runner, { runner: name, why, untilMs, stamp });
    const until = Temporal.Instant.fromEpochMilliseconds(untilMs).toString();
    log("runner-skipped", { runner: name, why, reason, until });
    tell();
  }

  /** Whether the runner is not passed over, or no longer. */
  function isUsable(runner: Runner): boolean {
    const skipped = skips.get(runner);
    if (!skipped) return true;
    // A renewed sign-in mends a failed one. It does not end a limit.
    const isMended =
      skipped.why === "sign-in" && stampOf(runner) !== skipped.stamp;
    if (clock.now() < skipped.untilMs && !isMended) return false;
    skips.delete(runner);
    log("runner-back", { runner: runner.name });
    tell();
    return true;
  }

  function canLaunch(runner: Runner): boolean {
    const usable = isUsable(runner);
    const skipped = skips.get(runner);
    const { state, instance } = config;
    const external =
      state && instance ? outsideLimit({ state, instance }, runner) : undefined;
    if (external === undefined || external <= clock.now()) return usable;
    if (external > (skipped?.untilMs ?? 0))
      skip(
        runner,
        "limit",
        "An outside consumer reported the account limit",
        external,
        0,
      );
    return false;
  }

  /** What the harness can tell of the account without an agent. An older one
   * has no such command, and no answer stands in no attempt's way. */
  async function look(
    runner: Runner,
    env: Env,
    signal: AbortSignal,
  ): Promise<Look | undefined> {
    try {
      const { program } = config.harness;
      const limits = { signal, timeoutMs: LOOK_MS, env };
      const said: unknown = JSON.parse(
        await runTool(program, ["limits", runner.kind], limits),
      );
      return isLook(said) ? said : undefined;
    } catch (error) {
      if (error instanceof ProgramFailed || error instanceof SyntaxError)
        return undefined;
      throw error;
    }
  }

  function envOf(runner: Runner): Env | undefined {
    const { kind, signIn } = runner;
    if (kind === "codex") return signIn ? { [CODEX_HOME]: signIn } : {};
    if (!signIn) return unitSignIn;
    try {
      return claudeSignIn(signIn);
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      skip(runner, "sign-in", `The sign-in file cannot be used: ${said}`);
      return undefined;
    }
  }

  async function seeLimits(runner: Runner, env: Env, signal: AbortSignal) {
    if (runner.quotaSource) {
      return shared(runner, () => {
        const token = quotaSignIn(runner.quotaSource ?? "");
        if (!token) return Promise.resolve(undefined);
        return look(
          runner,
          {
            [CLAUDE_SIGN_IN]: token,
            ANTHROPIC_API_KEY: "",
            ANTHROPIC_AUTH_TOKEN: "",
            ANTHROPIC_BASE_URL: "",
          },
          signal,
        );
      });
    }
    return runner.reserve
      ? shared(runner, () => look(runner, env, signal))
      : look(runner, env, signal);
  }

  return {
    isUsable,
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
      const seen = await seeLimits(runner, env, signal);
      if (!canLaunch(runner)) return undefined;
      const reserve = seen && reserveReached(seen, runner.reserve, clock.now());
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
    learn(runner: Runner, answer: Answer) {
      if (answer.kind !== "refused") return;
      const why = WHY[answer.code];
      if (why) skip(runner, why, answer.reason, answer.retryAtMs);
    },
  };
}

export type Runners = ReturnType<typeof openRunners>;
