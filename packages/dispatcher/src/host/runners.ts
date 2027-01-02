// Scope: whether a runner can work now. A runner whose tool could not start,
// whose account reached its limit, or whose sign-in failed is passed over, so that no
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
import { type AccountRefusal, accountWaits } from "./account-waits.ts";
import type { HostConfig, Runner } from "./config.ts";
import type { Answer } from "./harness.ts";
import { ProgramFailed, runTool, ToolFailed } from "./process.ts";
import { homeOf } from "./harness.ts";
import { harnessInForce, releaseName } from "./release-in-force.ts";
import {
  accountDigest,
  accountWaitKey,
  activeWindows,
  DEFAULT_LIMIT_MS,
  hasQuotaRoom,
  outsideReportedLimit,
  quotaWindows,
  refusedWindows,
  type Look,
  quotaSignIn,
  windowLimit,
  sharedQuota,
} from "./quotas.ts";
import { runnerModelTier, scoutPickupRefusal } from "./runner-model.ts";
import { accountUses, followSignIns } from "./sign-in-moves.ts";
import type { Refused } from "./slot.ts";
import { openToolHolds, TOOL_RETRY_MS } from "./tool-holds.ts";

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
export const isCodexRunner = (kind: Runner["kind"]) => kind === "codex";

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

function observedLook(seen: Look, startedAtMs: number): Look {
  const readAtMs = seen.readAtMs ?? 0;
  return {
    ...seen,
    readAtMs: Number.isSafeInteger(readAtMs)
      ? Math.min(readAtMs, startedAtMs)
      : 0,
  };
}

export interface RunnersOptions {
  readonly config: Pick<HostConfig, "harness" | "installation" | "runners"> &
    Partial<Pick<HostConfig, "state" | "instance">>;
  /** The sign-in the unit holds for Claude Code. */
  readonly unitSignIn: Env;
  /** What every harness is given besides its sign-in. */
  readonly forEvery?: Env;
  readonly clock: HostClock;
  readonly elapsed?: () => number;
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
  const waits = accountWaits(storage, options.elapsed);
  const uses = accountUses(config.runners, unitSignIn, (runner) =>
    signInFile(runner, unitSignIn),
  );
  const signIns = followSignIns(storage, waits, uses);
  const accountKeys = new Map(uses.map((use) => [use.runner.name, use.key]));
  const accountOf = (runner: Runner) =>
    accountKeys.get(runner.name) ??
    accountWaitKey(runner, signInFile(runner, unitSignIn));
  const accounts = Map.groupBy(config.runners, accountOf);
  for (const [key, members] of Map.groupBy(uses, (use) => use.key))
    waits.migrate(
      key,
      members.map((use) => ({ ...use, windows: quotaWindows(use.runner) })),
      clock.now(),
    );
  const launched = new Map<string, Set<string>>();
  const readings = new Map<string, Look>();
  const budgets = accountBudgets(config.runners, {
    ...(storage ? { storage } : {}),
    unitSignIn,
    log,
  });
  const skips = new Map<string, Skip & { readonly stamp?: string }>();
  const tools = openToolHolds(
    () => releaseName(config),
    storage,
    () => clock.now(),
    log,
    () => tell(),
  );
  // An old offer can still reach its reserve after a reload. Holds are keyed
  // by reserve value so reloading away and back keeps an unexpired hold.
  const reserveSkips = new Map<string, Map<string, Skip>>();
  const reserveKey = (reserve: Runner["reserve"]) =>
    JSON.stringify(
      Object.entries(reserve ?? {})
        .filter(([, value]) => value !== undefined)
        .toSorted(([left], [right]) => left.localeCompare(right)),
    );
  const reserveMapFor = (runner: Runner) => {
    const key = reserveKey(runner.reserve);
    let records = reserveSkips.get(key);
    if (!records) {
      records = new Map();
      reserveSkips.set(key, records);
    }
    return records;
  };
  const reserveSkipFor = (runner: Runner) =>
    reserveSkips.get(reserveKey(runner.reserve))?.get(runner.name);
  function pruneExpiredReserves(now: number) {
    for (const [key, records] of reserveSkips) {
      for (const [name, entry] of records)
        if (now >= entry.untilMs) records.delete(name);
      if (records.size === 0) reserveSkips.delete(key);
    }
  }
  const reported = new Map<string, number>();
  function localSkip(runner: Runner): Skip | undefined {
    const local = skips.get(runner.name);
    const reserve = reserveSkipFor(runner);
    return local && (!reserve || local.untilMs >= reserve.untilMs)
      ? local
      : reserve;
  }

  function accountSkip(runner: Runner): Skip | undefined {
    const key = accountOf(runner);
    const current = waits.get(key);
    const left = waits.blockedFor(key);
    if (
      !left &&
      !current.trial &&
      !(current.strikes && launched.get(key)?.size)
    )
      return undefined;
    const untilMs = current.wait?.untilMs ?? 0;
    return {
      runner: runner.name,
      why: "limit",
      untilMs:
        untilMs > clock.now() ? untilMs : clock.now() + Math.max(1, left),
    };
  }

  const skippedRunners = () =>
    config.runners.flatMap((runner) => {
      const local = localSkip(runner);
      const account = accountSkip(runner);
      if (!local) return account ? [account] : [];
      if (account && local.untilMs < account.untilMs) return [account];
      const { runner: name, why, untilMs } = local;
      return [{ runner: name, why, untilMs }];
    });
  const tell = () => changed(skippedRunners());

  function reportAccount(runner: Runner, reason: string, say = true) {
    const blocked = accountSkip(runner);
    const prior = reported.get(runner.name);
    if (blocked && prior === undefined) {
      reported.set(runner.name, blocked.untilMs);
      log("runner-skipped", {
        ...blocked,
        reason,
        until: Temporal.Instant.fromEpochMilliseconds(
          Math.ceil(blocked.untilMs),
        ).toString(),
      });
    } else if (!blocked && reported.delete(runner.name)) {
      log("runner-back", { runner: runner.name });
    } else return;
    if (say) tell();
  }

  function reportPeers(key: string, reason: string) {
    for (const member of accounts.get(key) ?? [])
      reportAccount(member, reason, false);
    tell();
  }

  function skip(
    runner: Runner,
    why: Skip["why"],
    reason: string,
    resetsAtMs = clock.now() + UNKNOWN_MS,
    shortestMs = SHORTEST_MS,
    records = skips,
  ) {
    const { name } = runner;
    const nowMs = clock.now();
    const untilMs = Math.ceil(
      Math.min(Math.max(resetsAtMs, nowMs + shortestMs), nowMs + LONGEST_MS),
    );
    const stamp = why === "sign-in" ? stampOf(runner, unitSignIn) : undefined;
    records.set(name, {
      runner: name,
      why,
      untilMs,
      ...(stamp === undefined ? {} : { stamp }),
    });
    const until = Temporal.Instant.fromEpochMilliseconds(untilMs).toString();
    log("runner-skipped", { runner: name, why, reason, until });
    tell();
  }

  /** The spend cap, by runner, that the Hub named for a runner's account. */
  const caps = new Map<string, { reason: string; untilMs: number }>();

  /** Pass over the runner until the Hub may admit its launch, with every other
   * that would get the same answer. A cap can price one model of its account and
   * not another, so a runner on another model asks for itself. */
  function spendCapped(
    { name, account, model }: Runner,
    reason: string,
    retryMs = UNKNOWN_MS,
  ) {
    const untilMs = clock.now() + Math.max(retryMs, SHORTEST_MS);
    for (const runner of config.runners) {
      if (
        runner.name !== name &&
        (account === undefined ||
          runner.account?.name !== account.name ||
          runner.model !== model)
      )
        continue;
      caps.set(runner.name, { reason, untilMs });
      if ((skips.get(runner.name)?.untilMs ?? 0) < untilMs)
        skip(runner, "limit", reason, untilMs);
    }
  }

  /** What to say when a spend cap keeps back every one of `candidates`. */
  function spendCapOn(candidates: readonly Runner[]): string | undefined {
    const found = candidates.map(({ name }) => caps.get(name));
    return found.every((cap) => cap && cap.untilMs > clock.now())
      ? found[0]?.reason
      : undefined;
  }

  /** The first of `candidates` that the Hub keeps back, and why. */
  function keptBackOf(candidates: readonly Runner[]): string | undefined {
    for (const { name } of candidates) {
      const cap = caps.get(name);
      if (cap && cap.untilMs > clock.now()) return `${name}: ${cap.reason}`;
    }
    return undefined;
  }

  function expireSkip(runner: Runner, now: number): boolean {
    const skipped = skips.get(runner.name);
    if (!skipped) return false;
    const renewed =
      skipped.stamp === undefined ? undefined : stampOf(runner, unitSignIn);
    const isMended = renewed !== undefined && renewed !== skipped.stamp;
    return (now >= skipped.untilMs || isMended) && skips.delete(runner.name);
  }

  /** Whether the runner is not passed over, or no longer. */
  function isLocallyUsable(runner: Runner): boolean {
    const { name } = runner;
    const now = clock.now();
    const key = reserveKey(runner.reserve);
    const reserves = reserveSkips.get(key);
    const until = reserves?.get(name)?.untilMs ?? Infinity;
    const ended = expireSkip(runner, now);
    const reserveEnded =
      now >= until && reserves !== undefined && reserves.delete(name);
    if (reserves?.size === 0) reserveSkips.delete(key);
    const usable = !skips.has(name) && !(reserves?.has(name) ?? false);
    if (ended || reserveEnded) {
      if (usable) log("runner-back", { runner: name });
      tell();
    }
    return usable;
  }

  const isUsable = (runner: Runner) =>
    isLocallyUsable(runner) &&
    tools.retryAt(runner.name) === undefined &&
    !accountSkip(runner);

  /** Whether the runner's account has a wait learned after its launch was
   * admitted. An admitted launch clears the wait it was admitted with. */
  function accountWaiting(runner: Runner): boolean {
    if (waits.get(accountOf(runner)).wait !== undefined) return true;
    const external = storage && outsideReportedLimit(storage, runner);
    return !!external && external > clock.now();
  }

  function canLaunch(runner: Runner): boolean {
    reportAccount(runner, "A run reported the account limit");
    const external = storage && outsideReportedLimit(storage, runner);
    if (!external || external <= clock.now()) return isUsable(runner);
    if (external > (skips.get(runner.name)?.untilMs ?? 0))
      skip(
        runner,
        "limit",
        "An outside consumer reported the account limit",
        external,
        0,
      );
    return false;
  }

  function start(runner: Runner, id: string): boolean {
    if (!canLaunch(runner)) return false;
    const key = accountOf(runner);
    if (!waits.take(key, id)) return false;
    const active = launched.get(key) ?? new Set<string>();
    active.add(id);
    launched.set(key, active);
    if (waits.get(key).trial)
      reportPeers(key, "A trial is checking the account");
    return true;
  }

  function ended(runner: Runner, id: string, succeeded = false) {
    const key = accountOf(runner);
    if (!launched.get(key)?.delete(id)) return;
    waits.finish(key, id, succeeded);
    if (waits.get(key).strikes || reported.has(runner.name))
      reportPeers(key, "The account is waiting for its next trial");
  }

  function recovered() {
    for (const key of accounts.keys()) {
      const trial = waits.get(key).trial;
      if (trial) waits.finish(key, trial, false);
    }
  }

  const limitsFailures = new WeakSet<Runner>();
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
      const harness = await harnessInForce(config);
      const startedAtMs = clock.now();
      const limits = {
        cwd,
        signal,
        timeoutMs: LOOK_MS,
        env: { ...env, ...homeOf(harness) },
      };
      const said: unknown = JSON.parse(
        await runTool(harness.program, ["limits", runner.kind], limits),
      );
      if (isLook(said)) {
        limitsFailures.delete(runner);
        return observedLook(said, startedAtMs);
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

  const unread = new WeakSet<Runner>();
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
    if (skips.get(runner.name)?.why === "sign-in") return "sign-in-ended";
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
    const account = accountOf(runner);
    const prior = waits.get(account).wait;
    const seen = await seeLimits(runner, env, signal);
    if (seen && !signal.aborted) {
      readings.set(key, seen);
      reconcileLimit(account, key, prior, seen);
    }
    if (seen) budgets.remember(runner, seen, seen.readAtMs || atMs);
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
    key: string,
    source: string,
    wait: ReturnType<typeof waits.get>["wait"],
    seen: Look,
  ) {
    if (wait?.source !== source || !seen.readAtMs || seen.readAtMs <= wait.atMs)
      return;
    if (!hasQuotaRoom(seen, wait.windows, clock.now())) return;
    waits.clear(key, wait);
    reportPeers(key, "The account is waiting for its next trial");
  }

  /** Whether to read the account when nothing starts on it. A sign-in that may
   * not read its usage is asked once, and again when its file changes. Other
   * OpenCode plans than Go are read only to end a learned wait. */
  function canRefreshBudget(runner: Runner): boolean {
    if (runner.kind === "opencode")
      return (
        publishesLimit(runner) ||
        waits.get(accountOf(runner)).wait !== undefined
      );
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
    const account = accountSkip(runner)?.untilMs ?? 0;
    const local = skips.get(runner.name);
    const reserve = reserveSkipFor(runner);
    const until = Math.max(
      account,
      local?.why === "limit" ? local.untilMs : 0,
      reserve?.untilMs ?? 0,
    );
    return until > clock.now() ? until : null;
  }

  /** A slot and the account record use the same revision-tagged refusal. */
  const savedRefusal =
    (runner: Runner) =>
    (said: Extract<Answer, { kind: "refused" }>): Refused => {
      const { code, reason, retryAtMs, toolUnavailable, installationTool } =
        said;
      const at = clock.now();
      if (toolUnavailable)
        return {
          code,
          reason,
          toolUnavailable,
          runner: runner.name,
          retryAtMs: at + TOOL_RETRY_MS,
          ...(installationTool ? { installationTool } : {}),
        };
      if (WHY[code] === "limit") {
        const windows = refusedWindows(
          runner,
          readings.get(keyOf(runner)),
          retryAtMs,
          at,
        );
        const account = waits.refusal(
          accountOf(runner),
          at,
          retryAtMs,
          windows,
          keyOf(runner),
        );
        return { code, reason, runner: runner.name, account };
      }
      if (!WHY[code]) return { code, reason };
      const stamp = stampOf(runner, unitSignIn);
      return {
        code,
        reason,
        runner: runner.name,
        retryAtMs: retryAtMs ?? at + UNKNOWN_MS,
        ...(stamp === undefined ? {} : { stamp }),
      };
    };

  function learnAccount(account: AccountRefusal, reason: string) {
    for (const refusal of signIns.forward(account)) {
      if (!accounts.has(refusal.key)) continue;
      waits.learn(refusal);
      signIns.remember(refusal.key);
      reportPeers(refusal.key, reason);
    }
  }

  function learnSaved(saved: Refused) {
    if (saved.toolUnavailable) return tools.learn(saved);
    if (saved.account) return learnAccount(saved.account, saved.reason);
    const runner = config.runners.find(({ name }) => name === saved.runner);
    if (
      !runner ||
      saved.retryAtMs === undefined ||
      saved.retryAtMs <= clock.now()
    )
      return;
    if (
      saved.stamp === undefined ||
      saved.stamp !== stampOf(runner, unitSignIn)
    )
      return;
    if (WHY[saved.code] === "sign-in") {
      skip(runner, "sign-in", saved.reason, saved.retryAtMs);
      return;
    }
    const key = accountOf(runner);
    if (WHY[saved.code] === "limit" && waits.get(key).revision === 0)
      learn(runner, {
        kind: "refused",
        code: saved.code,
        reason: saved.reason,
        retryAtMs: saved.retryAtMs,
      });
  }

  function learn(runner: Runner, answer: Answer, saved?: Refused) {
    if (answer.kind !== "refused") return;
    const why = WHY[answer.code];
    if (answer.toolUnavailable || why === "limit")
      learnSaved(saved ?? savedRefusal(runner)(answer));
    else if (why === "sign-in")
      skip(runner, why, answer.reason, answer.retryAtMs);
  }

  return {
    accountBudgets: () =>
      budgets.report(limitedUntil, whyUnread, clock.now(), config.runners),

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
    /** When the account's weekly window resets, from its latest reading. */
    weeklyReset: (runner: Runner) =>
      isUnread(runner) ? undefined : budgets.weeklyReset(runner, clock.now()),
    toolRetryAt: (runner: Runner) => tools.retryAt(runner.name),
    toolHolds: () =>
      tools.report(
        new Set(
          config.runners
            .filter(({ weight }) => weight !== 0)
            .map(({ name }) => name),
        ),
      ),
    canLaunch,
    accountWaiting,
    spendCapped,
    spendCapOn,
    keptBackOf,
    skippedRunners,
    needsSkipCheck: () =>
      reported.size > 0 ||
      skips.size > 0 ||
      tools.needsCheck() ||
      config.runners.some((runner) => reserveSkipFor(runner) !== undefined),

    /** Say of each runner whose time has come that it is back. The Hub offers
     * nothing to a host without one, so no offer would make it look. */
    lookAgain() {
      tools.lookAgain();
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
        const { reason, resetsAtMs } = reserve;
        pruneExpiredReserves(clock.now());
        skip(runner, "limit", reason, resetsAtMs, 0, reserveMapFor(runner));
        return undefined;
      }
      const why = seen && WHY[seen.state];
      if (!why || (runner.quotaSource && why === "sign-in")) return env;
      learn(runner, {
        kind: "refused",
        code: seen.state,
        reason: seen.reason,
        ...(seen.resetsAtMs === null ? {} : { retryAtMs: seen.resetsAtMs }),
      });
      return undefined;
    },

    /** Keep from an attempt's answer what it says about the account. */
    start,
    ended,
    recovered,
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

export type AttemptRunners = Pick<
  Runners,
  | "isUsable"
  | "toolRetryAt"
  | "canLaunch"
  | "accountWaiting"
  | "spendCapped"
  | "spendCapOn"
  | "keptBackOf"
  | "capacityUntil"
  | "ready"
  | "learn"
  | "savedRefusal"
  | "start"
  | "ended"
>;
