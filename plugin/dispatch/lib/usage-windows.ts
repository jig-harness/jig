/**
 * An OpenCode Go account's usage windows, read before a launch on it starts
 * (design/provider-accounts.md § Usage windows). The plan bounds use in a
 * rolling five-hour window, a weekly and a monthly one; without this read the
 * dispatcher would learn a window is spent only when a pass meets a 429.
 *
 * The read runs in the launch's wrapper, once its credential is resolved
 * (`provider-launch.ts`), since only the wrapper holds the key: the tick never
 * runs the credential command. It goes through the governed transport
 * (`shared/outbound/opencode-go-usage.ts`): a deadline of `USAGE_TIMEOUT_MS`,
 * one ledger request, the endpoint's own 429 held in the budget record.
 *
 * - **Reuse.** What a read found (its windows, or its failure) is kept under
 *   the dispatch state's `usage-windows/`, named by a hash of the account's
 *   identity and holding no key, and no request is sent for the account
 *   again within `USAGE_TTL_MS` of the last: a launch in that time decides
 *   on the kept reading. So an account costs about one request every five
 *   minutes, however many launches it takes; launches that start together
 *   on an expired reading may each send one, since nothing locks the read.
 * - **A spent window** (`rate-limited`, or at 100% or more) parks the
 *   account: the wrapper writes its wall (`walls.ts`) until the latest reset
 *   of the windows that are spent, the launch starts nothing and gives its
 *   reservation back, and admission passes the account over until then.
 * - **A refused key** (`unauthorized`: a 401 or 403, or an `AuthError` or
 *   `EntitlementError`) is held as a refused credential is
 *   (`holdForCredential`): `wall_backoff` and the account's sign-in need.
 * - **Any other failure** (no answer, a server fault, an answer that does
 *   not read, the endpoint's own 429) parks nothing: the launch goes ahead as
 *   it would without the read, the failure is said in the wrapper's log and
 *   kept beside the reading, where `jig budget` and the dashboard show it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { ok } from "../../shared/outcome.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget.ts";
import {
  FAILURE_CLASSES,
  type FailureClass,
} from "../../shared/outbound/failure.ts";
import {
  cappedUntil,
  farReset,
  parseUsage,
  readUsage,
  USAGE_PROVIDER,
  USAGE_WINDOW_DURATION_SEC,
  USAGE_WINDOWS,
  type UsageWindows,
  windowCapped,
} from "../../shared/outbound/opencode-go-usage.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { providerSignInNeeded } from "./account-startup.ts";
import { subscriptionLineUsage } from "./codex-usage.ts";
import { displayUsageWindow } from "./usage-display.ts";
import type { LineUsage } from "./dashboard-contract.ts";
import type { MachineAccount } from "./machine-config.ts";
import {
  credentialResolved,
  type HeldFailure,
  heldRefusal,
  holdForCredential,
} from "./provider-credential.ts";
import { writeWall } from "./walls.ts";

/**
 * How long a reading is used before the endpoint is asked again. The rolling
 * window is five hours, so a reading five minutes old is within 2% of it, and
 * a pass that spends a window inside that time meets the provider's 429,
 * which parks the account as before.
 */
export const USAGE_TTL_MS = 5 * 60_000;

/** The deadline of one read. */
const USAGE_TIMEOUT_MS = 10_000;

/** The account a reading belongs to. */
type UsageAccount = Pick<
  MachineAccount,
  | "name"
  | "vendor"
  | "configDir"
  | "identity"
  | "provider"
  | "outsideConsumers"
  | "reserve"
>;

/** What the last read of an account found, as kept. */
export interface UsageReading {
  account: string;
  identity: string;
  /** When the last request was sent, or refused before it left. */
  askedAt: string;
  /** When the windows were last read; `null` before any read succeeded. */
  readAt: string | null;
  windows: UsageWindows | null;
  /** The last read, when it failed. */
  failure: { at: string; code: FailureClass; reason: string } | null;
}

/** The file an account's reading is kept in. */
function readingPath(identity: string, root: string): string {
  const name = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  return join(root, "usage-windows", `${name}.json`);
}

/** Whether `account` is one whose usage windows are read. */
function readsWindows(account: UsageAccount): boolean {
  return account.provider?.provider === USAGE_PROVIDER;
}

function failureOf(value: unknown): UsageReading["failure"] | undefined {
  if (value === null) return null;
  if (!isMapping(value)) return undefined;
  const { at, code, reason } = value;
  return typeof at === "string" &&
    typeof reason === "string" &&
    (FAILURE_CLASSES as readonly unknown[]).includes(code)
    ? { at, code: code as FailureClass, reason }
    : undefined;
}

/** The reading kept for `account`; `null` when there is none, or it does not read. */
export function readUsageReading(
  account: UsageAccount,
  root = stateRoot(),
): UsageReading | null {
  if (!readsWindows(account)) return null;
  let value: unknown;
  try {
    value = JSON.parse(
      readFileSync(readingPath(account.identity, root), "utf8"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      swallow(error, `the usage reading of ${account.name} does not read`);
    return null;
  }
  if (!isMapping(value) || value.identity !== account.identity) return null;
  const windows =
    value.windows === null ? null : parseUsage({ usage: value.windows });
  const failure = failureOf(value.failure);
  if (
    typeof value.askedAt !== "string" ||
    !(value.readAt === null || typeof value.readAt === "string") ||
    (windows !== null && !windows.ok) ||
    failure === undefined
  )
    return null;
  return {
    account: account.name,
    identity: account.identity,
    askedAt: value.askedAt,
    readAt: value.readAt,
    windows: windows === null ? null : windows.value,
    failure,
  };
}

function keepReading(reading: UsageReading, root: string): void {
  try {
    const path = readingPath(reading.identity, root);
    mkdirSync(join(root, "usage-windows"), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(reading)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    swallow(error, `the usage reading of ${reading.account} was not kept`);
  }
}

/** What the gate needs beyond the account and its key. */
export interface UsageGateOptions {
  wallBackoffMs: number;
  nowMs?: number;
  root?: string;
  fetchImpl?: typeof fetch;
  governor?: BudgetGovernor;
  /** Where a line for the wrapper's log goes. */
  say?: (line: string) => void;
}

type GateCode = "rate-limited" | "unauthorized";

/** What the gate answers: the launch goes ahead, or a refusal that parks or holds the account, marked when its wall could not be written. */
export type GateOutcome =
  | { ok: true; value: undefined }
  | { ok: false; failure: HeldFailure<GateCode> };

/** What a wrapper's log adds when a park or hold could not be written: the launch's exit says so, which closes the account until a person clears it. */
const UNRECORDED =
  "; its park could not be recorded, so no launch is admitted on the account until a person clears this launch's record";

/** Park `account` until the latest reset of its spent windows: the launch starts nothing. */
function parkSpent(
  account: UsageAccount,
  windows: UsageWindows,
  nowMs: number,
  options: { root: string; say: (line: string) => void },
): GateOutcome {
  const capped = cappedUntil(windows, nowMs);
  if (capped === null) return ok(undefined);
  const resetAt = isoFromMs(capped.resetAtMs);
  const spent = capped.windows
    .map((name) => `${name} ${windows[name].percent}%`)
    .join(", ");
  const source = `the OpenCode Go plan's usage window${capped.windows.length === 1 ? " is" : "s are"} spent (${spent}): retried at ${resetAt}`;
  let recorded = true;
  try {
    writeWall(
      {
        account: account.name,
        vendor: account.vendor,
        configDir: account.configDir,
        resetAt,
        refusal: "rate-limited",
        since: isoFromMs(nowMs),
        source,
      },
      options.root,
    );
  } catch (error) {
    swallow(error, `the park of ${account.name} could not be recorded`);
    recorded = false;
  }
  options.say(
    `jig dispatch run: ${account.name}: ${source}${recorded ? "" : UNRECORDED}`,
  );
  return heldRefusal("rate-limited", source, recorded);
}

/** Whether the kept reading is recent enough to decide on without asking again. */
function fresh(
  reading: UsageReading | null,
  nowMs: number,
): reading is UsageReading {
  if (reading === null) return false;
  const asked = parseMs(reading.askedAt);
  return asked <= nowMs && nowMs - asked < USAGE_TTL_MS;
}

/** Where a gate decides: its time, the dispatch state and the wrapper's log. */
interface GateAt {
  nowMs: number;
  root: string;
  say: (line: string) => void;
}

/** Keep what a read found and park the account when a window is spent; a reset past `LONGEST_RESET_MS` is an answer that does not read. */
function settleRead(
  account: UsageAccount,
  kept: UsageReading | null,
  windows: UsageWindows,
  options: { wallBackoffMs: number; at: GateAt },
): GateOutcome {
  const { at } = options;
  const far = farReset(windows, at.nowMs);
  if (far !== null)
    return settleFailure(
      account,
      kept,
      {
        code: "invalid",
        reason: `OpenCode Go's usage endpoint answered a ${far} window that resets at ${windows[far].resetsAt}, more than 32 days ahead, which no window of the plan does`,
      },
      options.wallBackoffMs,
      at,
    );
  const iso = isoFromMs(at.nowMs);
  keepReading(
    {
      account: account.name,
      identity: account.identity,
      askedAt: iso,
      readAt: iso,
      windows,
      failure: null,
    },
    at.root,
  );
  credentialResolved(account, at.root, at.nowMs);
  return parkSpent(account, windows, at.nowMs, at);
}

/** Keep a failed read beside the last windows: a refused key holds the account, any other failure lets the launch go ahead. */
function settleFailure(
  account: UsageAccount,
  kept: UsageReading | null,
  failure: { code: FailureClass; reason: string },
  wallBackoffMs: number,
  at: GateAt,
): GateOutcome {
  const iso = isoFromMs(at.nowMs);
  const { code, reason } = failure;
  keepReading(
    {
      account: account.name,
      identity: account.identity,
      askedAt: iso,
      readAt: kept?.readAt ?? null,
      windows: kept?.windows ?? null,
      failure: { at: iso, code, reason },
    },
    at.root,
  );
  if (code === "unauthorized")
    return holdKey(account, reason, { wallBackoffMs, at });
  at.say(
    `jig dispatch run: ${account.name}: its usage windows were not read (${code}: ${reason}); the launch goes ahead`,
  );
  return ok(undefined);
}

/** Hold `account` for its refused key, as a refused credential is held. */
function holdKey(
  account: UsageAccount,
  reason: string,
  options: { wallBackoffMs: number; at: GateAt; readAt?: string },
): GateOutcome {
  const { at } = options;
  const recorded = holdForCredential(
    account,
    reason,
    options.wallBackoffMs,
    at.root,
  );
  const when =
    options.readAt === undefined ? "" : ` (read at ${options.readAt})`;
  at.say(
    `jig dispatch run: ${account.name}: ${reason}${when}; the account is held${recorded ? "" : UNRECORDED}`,
  );
  return heldRefusal("unauthorized", reason, recorded);
}

/** Decide on a reading kept from the last `USAGE_TTL_MS` as on the read itself: its windows, a refused key held again, any other failure letting the launch go ahead. */
function decideKept(
  account: UsageAccount,
  kept: UsageReading,
  wallBackoffMs: number,
  at: GateAt,
): GateOutcome {
  if (kept.failure?.code === "unauthorized")
    return holdKey(account, kept.failure.reason, {
      wallBackoffMs,
      at,
      readAt: kept.failure.at,
    });
  return kept.failure === null && kept.windows !== null
    ? parkSpent(account, kept.windows, at.nowMs, at)
    : ok(undefined);
}

function sayToLog(line: string): void {
  console.error(line);
}

/**
 * Before a launch on `account` starts, in its wrapper: read its usage windows
 * with `credential`, the key the wrapper resolved and holds in memory, or
 * decide on the reading kept from the last `USAGE_TTL_MS`. `rate-limited`
 * when a window is spent (the account is parked until the reset),
 * `unauthorized` when the key is refused (the account is held); any other
 * failure lets the launch go ahead.
 */
export async function usageGate(
  account: UsageAccount,
  credential: string,
  options: UsageGateOptions,
): Promise<GateOutcome> {
  const baseUrl = account.provider?.baseUrl ?? null;
  if (baseUrl === null || !readsWindows(account)) return ok(undefined);
  const at: GateAt = {
    nowMs: options.nowMs ?? currentMs(),
    root: options.root ?? stateRoot(),
    say: options.say ?? sayToLog,
  };
  const kept = readUsageReading(account, at.root);
  if (
    fresh(kept, at.nowMs) &&
    (kept.failure?.code !== "unauthorized" ||
      providerSignInNeeded(account, at.root))
  )
    return decideKept(account, kept, options.wallBackoffMs, at);
  const read = await readUsage({
    baseUrl,
    identity: account.identity,
    credential,
    timeoutMs: USAGE_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
    governor: options.governor,
  });
  return read.ok
    ? settleRead(account, kept, read.value, {
        wallBackoffMs: options.wallBackoffMs,
        at,
      })
    : settleFailure(account, kept, read.failure, options.wallBackoffMs, at);
}

/** The kept reading of `account` as the dashboard's line carries it; `null` for an account whose windows are not read, or were never asked for. */
export function lineUsage(
  account: UsageAccount,
  root = stateRoot(),
  nowMs = currentMs(),
): LineUsage | null {
  if (account.provider === undefined) {
    const usage = subscriptionLineUsage(account, nowMs);
    // A subscription reading carries when it was observed but no lifetime of
    // its own: it stops being current on the same interval a launch waits
    // before asking again, so an old reading is never shown as this one.
    if (usage === null || usage.expiresAt !== undefined) return usage;
    const readAtMs = usage.readAt === null ? Number.NaN : parseMs(usage.readAt);
    return Number.isFinite(readAtMs)
      ? { ...usage, expiresAt: isoFromMs(readAtMs + USAGE_TTL_MS) }
      : usage;
  }
  const reading = readUsageReading(account, root);
  if (reading === null) return null;
  const windows = reading.windows;
  const readAtMs =
    reading.readAt === null ? Number.NaN : parseMs(reading.readAt);
  return {
    readAt: reading.readAt,
    ...(Number.isFinite(readAtMs)
      ? { expiresAt: isoFromMs(readAtMs + USAGE_TTL_MS) }
      : {}),
    windows:
      windows === null
        ? []
        : USAGE_WINDOWS.map((name) => {
            const durationSec = USAGE_WINDOW_DURATION_SEC[name];
            return displayUsageWindow(
              {
                name,
                ...windows[name],
                ...(durationSec === undefined ? {} : { durationSec }),
              },
              nowMs,
            );
          }),
    failure: reading.failure,
  };
}

/** A reading in one line, for `jig budget`; `null` when there is none. */
export function usageSummary(
  reading: UsageReading | null,
  nowMs = currentMs(),
): string | null {
  if (reading === null) return null;
  const windows = reading.windows;
  const read =
    windows === null || reading.readAt === null
      ? "usage windows never read"
      : `usage read ${reading.readAt}: ${USAGE_WINDOWS.map((name) => {
          const window = windows[name];
          if (parseMs(window.resetsAt) <= nowMs)
            return `${name} reset (awaiting next read)`;
          const spent = windowCapped(window) ? "spent, " : "";
          return `${name} ${window.percent}% (${spent}resets ${window.resetsAt})`;
        }).join(", ")}`;
  const failure =
    reading.failure === null
      ? ""
      : `; last read failed at ${reading.failure.at} (${reading.failure.code}: ${reading.failure.reason})`;
  return `${read}${failure}`;
}

/** An account's usage windows as last read, for a plan whose windows are read; nothing otherwise. */
export function usagePart(
  account: MachineAccount,
  nowMs: number,
  root?: string,
): { usage: LineUsage } | Record<never, never> {
  try {
    const usage = lineUsage(account, root, nowMs);
    return usage === null ? {} : { usage };
  } catch (error) {
    swallow(error, `the usage windows of ${account.name} were not read`);
    return {};
  }
}
