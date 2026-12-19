/**
 * An OpenCode Go account's usage windows as the last read found them, kept
 * under the dispatch state's `usage-windows/` (named by a hash of the
 * account's identity, holding no key) and read back by `jig budget`, the
 * dashboard and the launch gate. The read itself and the gate that parks or
 * holds an account run in the dispatcher's launch wrapper
 * (`dispatch/lib/usage-windows.ts`); what a reading holds and how it is
 * kept and summarized belong to the machine-file reader.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isMapping } from "../config-layers.ts";
import { swallow } from "../errors.ts";
import { FAILURE_CLASSES, type FailureClass } from "../outbound/failure.ts";
import {
  parseUsage,
  USAGE_PROVIDER,
  USAGE_WINDOWS,
  type UsageWindows,
  windowCapped,
} from "../outbound/opencode-go-usage.ts";
import { currentMs, parseMs } from "../time.ts";
import type { MachineAccount } from "./config.ts";
import { stateRoot } from "./state-root.ts";

/**
 * How long a reading is used before the endpoint is asked again. The rolling
 * window is five hours, so a reading five minutes old is within 2% of it, and
 * a pass that spends a window inside that time meets the provider's 429,
 * which parks the account as before.
 */
export const USAGE_TTL_MS = 5 * 60_000;

/** The account a reading belongs to. */
export type UsageAccount = Pick<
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
export function readsWindows(account: UsageAccount): boolean {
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

export function keepUsageReading(reading: UsageReading, root: string): void {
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
