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
import { accountDigest, activeWindows, type Look } from "./quotas.ts";

const SCHEMA = "jig-account-budgets/v1";
const DIGEST = /^[0-9a-f]{64}$/;
const SAFE_RUNNER_NAME = /^[A-Za-z][A-Za-z0-9 -]{0,47}$/;
const providers: Record<Runner["kind"], AccountBudgetProvider> = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "google",
  opencode: "opencode",
};
const windowNames = ["short", "weekly"] as const;
type WindowName = (typeof windowNames)[number];

interface StoredWindow {
  readonly name: WindowName;
  readonly usedPercent: number;
  readonly resetsAtMs: number;
}

interface StoredRead {
  readonly atMs: number;
  readonly windows: readonly StoredWindow[];
}

type Storage = Pick<HostConfig, "state" | "instance">;

export interface AccountBudgetsOptions {
  readonly storage?: Storage;
  readonly log?: (event: string, details?: object) => void;
}

export function canTrackBudget(runner: Runner): boolean {
  return (
    !runner.baseUrl &&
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

function isPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

function isFutureTimestamp(value: unknown, afterMs: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > afterMs
  );
}

function parseStoredWindow(
  value: unknown,
  atMs: number,
): StoredWindow | undefined {
  if (!isObjectRecord(value)) return undefined;
  const { name, usedPercent, resetsAtMs } = value;
  if (name !== "short" && name !== "weekly") return undefined;
  if (!isPercent(usedPercent) || !isFutureTimestamp(resetsAtMs, atMs))
    return undefined;
  return { name, usedPercent, resetsAtMs };
}

function parseStoredRead(value: unknown): StoredRead | undefined {
  if (!isObjectRecord(value)) return undefined;
  const { atMs, windows } = value;
  if (!isFutureTimestamp(atMs, 0)) return undefined;
  if (!Array.isArray(windows) || windows.length === 0 || windows.length > 2)
    return undefined;
  const parsed: StoredWindow[] = [];
  const seen = new Set<WindowName>();
  for (const entry of windows) {
    const window = parseStoredWindow(entry, atMs);
    if (!window || seen.has(window.name)) return undefined;
    seen.add(window.name);
    parsed.push(window);
  }
  return { atMs, windows: parsed };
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
    for (const [key, read] of reads) {
      const prior = merged.get(key);
      if (!prior || read.atMs >= prior.atMs) merged.set(key, read);
    }
    const accounts: Record<string, StoredRead> = {};
    for (const [key, read] of merged) {
      const active = read.windows.filter((window) => window.resetsAtMs > nowMs);
      if (active.length > 0)
        accounts[key] = { atMs: read.atMs, windows: active };
    }
    writePrivate(file, JSON.stringify({ schema: SCHEMA, accounts }));
  } catch (error) {
    if (!fileError(error)) throw error;
    log?.("account-budgets-not-saved", { reason: error.message });
  }
}

function formatWindows(
  active: readonly StoredWindow[],
  reserve: Runner["reserve"],
): AccountBudget["windows"] {
  return windowNames.flatMap((name) => {
    const window = active.find((entry) => entry.name === name);
    const reservePercent = reserve?.[name] ?? null;
    if (!window && reservePercent === null) return [];
    return [
      {
        name,
        reservePercent,
        usedPercent: window ? window.usedPercent : null,
        resetsAtMs: window?.resetsAtMs ?? null,
      },
    ];
  });
}

function budgetFor(
  runner: Runner,
  index: number,
  read: StoredRead | undefined,
  limitUntilMs: number | null,
  nowMs: number,
): AccountBudget {
  const { account, kind, baseUrl, reserve } = runner;
  const active =
    read && read.atMs <= nowMs
      ? read.windows.filter((window) => window.resetsAtMs > nowMs)
      : [];
  const safeRunnerName = SAFE_RUNNER_NAME.test(runner.name)
    ? runner.name
    : `Account ${index + 1}`;
  return {
    name: account?.name ?? safeRunnerName,
    provider: account?.provider ?? (baseUrl ? "other" : providers[kind]),
    shared: account?.shared ?? false,
    readAtMs: active.length > 0 && read ? read.atMs : null,
    windows: formatWindows(active, reserve),
    limitUntilMs,
  };
}

export function accountBudgets(
  runners: readonly Runner[],
  options: AccountBudgetsOptions = {},
) {
  const { storage, log } = options;
  const reads = storage
    ? loadStored(
        join(storage.state, `${storage.instance}.account-budgets.json`),
      )
    : new Map<string, StoredRead>();

  return {
    remember(runner: Runner, look: Look, nowMs: number): boolean {
      if (!canTrackBudget(runner)) return false;
      const observed = activeWindows(look.windows, nowMs);
      // A failed or empty read never replaces a known reading with zero or blank.
      if (observed.length === 0) return false;
      const windows: StoredWindow[] = windowNames.flatMap((name) => {
        const found = observed.find((entry) => entry.name === name);
        return found
          ? [
              {
                name,
                usedPercent: Math.min(100, found.usedPercent),
                resetsAtMs: found.resetsAtMs,
              },
            ]
          : [];
      });
      if (windows.length === 0) return false;
      reads.set(accountDigest(runner), { atMs: nowMs, windows });
      if (storage) saveStored(storage, reads, nowMs, log);
      return true;
    },

    lastReadAt(runner: Runner, nowMs: number): number | undefined {
      if (!canTrackBudget(runner)) return undefined;
      const read = reads.get(accountDigest(runner));
      if (!read || read.atMs > nowMs) return undefined;
      return read.windows.every((window) => window.resetsAtMs > nowMs)
        ? read.atMs
        : undefined;
    },

    report(
      whenLimited: (runner: Runner) => number | null,
      nowMs: number,
    ): AccountBudget[] {
      return runners.map((runner, index) =>
        budgetFor(
          runner,
          index,
          canTrackBudget(runner) ? reads.get(accountDigest(runner)) : undefined,
          whenLimited(runner),
          nowMs,
        ),
      );
    },
  };
}
