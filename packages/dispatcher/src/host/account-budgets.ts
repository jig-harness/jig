// Scope: the public subset of local runner quota readings, kept across
// dispatcher restarts without storing credentials or provider identifiers.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  AccountBudget,
  AccountBudgetProvider,
} from "@jig/protocol/contract";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostConfig, Runner } from "./config.ts";
import { holdAlone } from "./process.ts";
import {
  accountDigest,
  activeWindows,
  quotaGroup,
  type Look,
  type Window,
} from "./quotas.ts";

const SCHEMA = "jig-account-budgets/v1";
const DIGEST = /^[0-9a-f]{64}$/;
const SAFE_RUNNER_NAME = /^[A-Za-z][A-Za-z0-9 -]{0,47}$/;
const ATTEMPT_KEEP_MS = 300_000;
const providers: Record<Runner["kind"], AccountBudgetProvider> = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "google",
  opencode: "opencode",
};
/** Those whose limits can be read before a launch. */
const publishers = new Set<AccountBudgetProvider>([
  "anthropic",
  "openai",
  "google",
]);
const windowNames = ["short", "weekly"] as const;
/** OpenCode Go also has a monthly allowance. */
const opencodeWindowNames = [...windowNames, "monthly"] as const;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const KEEP_READING_MS = 31 * 86_400_000;
const windowKey = ({ name, group }: Window) => `${group ?? ""}:${name}`;

interface StoredRead {
  readonly atMs: number | null;
  readonly windows: readonly Window[];
  readonly attemptedAtMs?: number;
}

type Storage = Pick<HostConfig, "state" | "instance">;

export interface AccountBudgetsOptions {
  readonly storage?: Storage;
  readonly unitSignIn?: Readonly<Record<string, string>>;
  readonly log?: (event: string, details?: object) => void;
}

/** Why an account has no reading. A dashboard says each in words, and one it
 * does not know as "not reported". */
export type NoReading =
  | "no-limit-published"
  | "not-permitted"
  | "sign-in-ended"
  | "access-expired"
  | "read-failed"
  | "not-read-yet";

/** The provider behind a gateway's address, when it is a known one. */
export function gatewayProvider(baseUrl: string): AccountBudgetProvider {
  const { hostname } = new URL(baseUrl);
  const isAt = (domain: string) =>
    hostname === domain || hostname.endsWith(`.${domain}`);
  if (isAt("openscale.so")) return "openscale";
  if (isAt("melious.ai")) return "melious";
  return isAt("opencode.ai") ? "opencode" : "other";
}

export const runnerProvider = ({ account, baseUrl, kind }: Runner) =>
  account?.provider ?? (baseUrl ? gatewayProvider(baseUrl) : providers[kind]);

/** Whether an OpenCode address is the Go plan's, which publishes its usage
 * windows (`/zen/go/v1/usage`). */
export const isOpencodeGoPath = (baseUrl: string) =>
  /^\/zen\/go(?:\/|$)/.test(new URL(baseUrl).pathname);

/** An OpenCode Go plan at OpenCode's own address. A configured provider
 * cannot make another gateway's address count as one. */
const isOpencodeGo = ({ kind, baseUrl, account }: Runner) =>
  kind === "opencode" &&
  baseUrl !== undefined &&
  gatewayProvider(baseUrl) === "opencode" &&
  (account?.provider ?? "opencode") === "opencode" &&
  isOpencodeGoPath(baseUrl);

/** Whether the runner's program or provider can say how much is used. */
export const publishesLimit = (runner: Runner) =>
  canTrackBudget(runner) &&
  (isOpencodeGo(runner) || publishers.has(providers[runner.kind]));

/** A failed sign-in says more than that there is no limit to show. */
const reasonFor = (runner: Runner, why: NoReading): NoReading =>
  publishesLimit(runner) || why === "sign-in-ended"
    ? why
    : "no-limit-published";

export function canTrackBudget(runner: Runner): boolean {
  return (
    (!runner.baseUrl || isOpencodeGo(runner)) &&
    runner.account?.provider !== "openscale" &&
    runner.account?.provider !== "melious"
  );
}

function fileError(error: unknown): error is Error & { code: string } {
  return (
    error instanceof Error && "code" in error && typeof error.code === "string"
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFutureTimestamp(value: unknown, afterMs: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > afterMs
  );
}

function parseWindowsList(
  windows: unknown,
  atMs: number,
): Window[] | undefined {
  if (!Array.isArray(windows) || windows.length === 0 || windows.length > 4)
    return undefined;
  const parsed = activeWindows(windows, atMs);
  if (
    parsed.length !== windows.length ||
    parsed.some((entry) => entry.usedPercent > 100)
  )
    return undefined;
  return new Set(parsed.map(windowKey)).size === parsed.length
    ? parsed
    : undefined;
}

function parseStoredRead(value: unknown): StoredRead | undefined {
  if (!isObjectRecord(value)) return undefined;
  const { atMs, windows, attemptedAtMs } = value;
  const attempt =
    attemptedAtMs === undefined
      ? undefined
      : isFutureTimestamp(attemptedAtMs, 0)
        ? attemptedAtMs
        : null;
  if (attempt === null) return undefined;
  if (atMs === null) {
    if (
      !Array.isArray(windows) ||
      windows.length !== 0 ||
      attempt === undefined
    )
      return undefined;
    return { atMs: null, windows: [], attemptedAtMs: attempt };
  }
  if (!isFutureTimestamp(atMs, 0)) return undefined;
  const parsed = parseWindowsList(windows, atMs);
  if (!parsed) return undefined;
  return attempt === undefined
    ? { atMs, windows: parsed }
    : { atMs, windows: parsed, attemptedAtMs: attempt };
}

function parseAccountsRecord(raw: unknown): Map<string, StoredRead> {
  const loaded = new Map<string, StoredRead>();
  if (!isObjectRecord(raw) || raw.schema !== SCHEMA) return loaded;
  if (!isObjectRecord(raw.accounts)) return loaded;
  for (const [key, entry] of Object.entries(raw.accounts)) {
    if (!DIGEST.test(key)) continue;
    const read = parseStoredRead(entry);
    if (read) loaded.set(key, read);
  }
  return loaded;
}

function loadStored(file: string): Map<string, StoredRead> {
  try {
    const text = readPrivate(file);
    return text === undefined
      ? new Map()
      : parseAccountsRecord(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError || fileError(error)) return new Map();
    throw error;
  }
}

function mergeEntry(
  prior: StoredRead | undefined,
  next: StoredRead,
): StoredRead {
  if (!prior) return next;
  const reading = (next.atMs ?? 0) >= (prior.atMs ?? 0) ? next : prior;
  const attemptedAtMs = Math.max(
    prior.attemptedAtMs ?? 0,
    next.attemptedAtMs ?? 0,
  );
  return attemptedAtMs > 0
    ? { atMs: reading.atMs, windows: reading.windows, attemptedAtMs }
    : { atMs: reading.atMs, windows: reading.windows };
}

function pruneEntry(read: StoredRead, nowMs: number): StoredRead | undefined {
  const keepReading =
    read.atMs !== null && nowMs - read.atMs <= KEEP_READING_MS;
  const keepAttempt =
    read.attemptedAtMs !== undefined &&
    read.attemptedAtMs <= nowMs &&
    nowMs - read.attemptedAtMs < ATTEMPT_KEEP_MS;
  if (!keepReading && !keepAttempt) return undefined;
  const atMs = keepReading ? read.atMs : null;
  const windows = keepReading ? read.windows : [];
  return keepAttempt
    ? { atMs, windows, attemptedAtMs: read.attemptedAtMs }
    : { atMs, windows };
}

function saveStored(
  storage: Storage,
  reads: ReadonlyMap<string, StoredRead>,
  nowMs: number,
  log?: AccountBudgetsOptions["log"],
) {
  const file = join(storage.state, `${storage.instance}.account-budgets.json`);
  try {
    mkdirSync(storage.state, { recursive: true, mode: 0o700 });
    using _writer = holdAlone(`${file}.lock`);
    const merged = loadStored(file);
    for (const [key, read] of reads)
      merged.set(key, mergeEntry(merged.get(key), read));
    const accounts: Record<string, StoredRead> = {};
    for (const [key, read] of merged) {
      const kept = pruneEntry(read, nowMs);
      if (kept) accounts[key] = kept;
    }
    writePrivate(file, JSON.stringify({ schema: SCHEMA, accounts }));
  } catch (error) {
    // The readings are shown, never obeyed: a launch goes on without them.
    log?.("account-budgets-not-saved", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

function formatWindows(
  active: readonly Window[],
  runners: readonly Runner[],
): AccountBudget["windows"] {
  const groups =
    runners[0]?.kind === "antigravity"
      ? (["gemini", "claude-gpt"] as const)
      : [undefined];
  return groups.flatMap((group) => {
    const members = runners.filter((runner) => quotaGroup(runner) === group);
    const names =
      runners[0]?.kind === "opencode" ? opencodeWindowNames : windowNames;
    return names.flatMap((name) => {
      const window = active.find(
        (entry) => entry.name === name && entry.group === group,
      );
      const reserves = members.flatMap((runner) =>
        name === "monthly" ? [] : (runner.reserve?.[name] ?? []),
      );
      if (!window && reserves.length === 0) return [];
      return [
        {
          name,
          ...(group === undefined
            ? {}
            : { group, applies: members.length > 0 }),
          reservePercent: reserves.length ? Math.max(...reserves) : null,
          usedPercent: window?.usedPercent ?? null,
          resetsAtMs: window?.resetsAtMs ?? null,
          ...(window?.durationMs ? { durationMs: window.durationMs } : {}),
        },
      ];
    });
  });
}

function accountLimit(
  runners: readonly Runner[],
  whenLimited: (runner: Runner) => number | null,
): number | null {
  const firstFree = Math.min(
    ...runners.map((runner) => whenLimited(runner) ?? 0),
  );
  return firstFree > 0 && Number.isFinite(firstFree) ? firstFree : null;
}

function budgetFor(
  runners: readonly [Runner, ...Runner[]],
  index: number,
  read: StoredRead | undefined,
  limitUntilMs: number | null,
  reason: NoReading,
  nowMs: number,
): AccountBudget {
  const runner = runners.find(({ account }) => account) ?? runners[0];
  const { account } = runner;
  const active =
    read && read.atMs !== null && read.atMs <= nowMs
      ? read.windows.filter(
          (window) => reason === "access-expired" || window.resetsAtMs > nowMs,
        )
      : [];
  const safeRunnerName = SAFE_RUNNER_NAME.test(runner.name)
    ? runner.name
    : `Account ${index + 1}`;
  const models = [
    ...new Set(
      runners
        .map(({ model }) => model)
        .filter((model) => MODEL_NAME.test(model)),
    ),
  ]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 24);
  return {
    name: account?.name ?? safeRunnerName,
    provider: runnerProvider(runner),
    shared: runners.some((member) => member.account?.shared),
    readAtMs: active.length > 0 && read ? read.atMs : null,
    windows: formatWindows(active, runners),
    models,
    limitUntilMs,
    ...(active.length === 0 ||
    reason === "access-expired" ||
    reason === "sign-in-ended"
      ? { noReading: reason }
      : {}),
  };
}

export function accountBudgets(
  runners: readonly Runner[],
  options: AccountBudgetsOptions = {},
) {
  const { storage, unitSignIn, log } = options;
  const keyOf = (runner: Runner) => accountDigest(runner, unitSignIn);
  const reads = storage
    ? loadStored(
        join(storage.state, `${storage.instance}.account-budgets.json`),
      )
    : new Map<string, StoredRead>();

  return {
    recordAttempt(runner: Runner, nowMs: number) {
      if (!canTrackBudget(runner)) return;
      const key = keyOf(runner);
      const prior = reads.get(key);
      reads.set(key, {
        atMs: prior?.atMs ?? null,
        windows: prior?.windows ?? [],
        attemptedAtMs: nowMs,
      });
      if (storage) saveStored(storage, reads, nowMs, log);
    },

    remember(runner: Runner, look: Look, nowMs: number): boolean {
      if (!canTrackBudget(runner)) return false;
      const observed = activeWindows(look.windows, nowMs);
      // A failed or empty read never replaces a known reading with zero or blank.
      if (observed.length === 0) return false;
      const windows = [
        ...new Map(
          observed.map((window) => [
            windowKey(window),
            { ...window, usedPercent: Math.min(100, window.usedPercent) },
          ]),
        ).values(),
      ].slice(0, 4);
      const key = keyOf(runner);
      const attemptedAtMs = Math.max(reads.get(key)?.attemptedAtMs ?? 0, nowMs);
      reads.set(key, { atMs: nowMs, windows, attemptedAtMs });
      if (storage) saveStored(storage, reads, nowMs, log);
      return true;
    },

    lastAttemptAt(runner: Runner, nowMs: number): number | undefined {
      if (!canTrackBudget(runner)) return undefined;
      const attemptedAtMs = reads.get(keyOf(runner))?.attemptedAtMs;
      return attemptedAtMs !== undefined && attemptedAtMs <= nowMs
        ? attemptedAtMs
        : undefined;
    },

    lastReadAt(runner: Runner, nowMs: number): number | undefined {
      if (!canTrackBudget(runner)) return undefined;
      const read = reads.get(keyOf(runner));
      if (!read || read.atMs === null || read.atMs > nowMs) return undefined;
      return read.windows.every((window) => window.resetsAtMs > nowMs)
        ? read.atMs
        : undefined;
    },

    /** When the reading says this account's weekly window resets, when it
     * still has one. */
    weeklyReset(runner: Runner, nowMs: number): number | undefined {
      if (!canTrackBudget(runner)) return undefined;
      const read = reads.get(keyOf(runner));
      if (!read || read.atMs === null || read.atMs > nowMs) return undefined;
      const group = quotaGroup(runner);
      return activeWindows(read.windows, nowMs).find(
        (window) => window.name === "weekly" && window.group === group,
      )?.resetsAtMs;
    },

    report(
      whenLimited: (runner: Runner) => number | null,
      whyUnread: (runner: Runner) => NoReading,
      nowMs: number,
      currentRunners = runners,
    ): AccountBudget[] {
      return [...Map.groupBy(currentRunners, keyOf)].flatMap(
        ([key, [first, ...others]], index) => {
          if (!first) return [];
          const members = [first, ...others] as const;
          const reasons = members.map(whyUnread);
          const reason = reasons.includes("access-expired")
            ? "access-expired"
            : reasons.every((entry) => entry === "sign-in-ended")
              ? "sign-in-ended"
              : (reasons.find((entry) => entry !== "sign-in-ended") ??
                "not-read-yet");
          return [
            budgetFor(
              members,
              index,
              canTrackBudget(first) ? reads.get(key) : undefined,
              accountLimit(members, whenLimited),
              reasonFor(first, reason),
              nowMs,
            ),
          ];
        },
      );
    },
  };
}
