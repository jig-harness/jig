// Scope: the watch over what can run out while the Hub runs: the disk with its
// database, and the accounts its hosts report. Every ten minutes it stores a
// reading of each and logs the warnings that start or end. A stop ends the loop
// between two passes.
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import { createTimeTrust, type HubClock } from "../core/clock.ts";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import { faultKind } from "../intake/defect.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type {
  DiskSpace,
  RunOutLeads,
  RunOutWarning,
} from "../storage/run-out.ts";
import { ConfigurationError } from "./fields.ts";

const HOUR_MS = 3_600_000;
const PASS_MS = 600_000;
/** Readings are kept and compared by time, so a pass waits until the clock has
 * moved evenly for a while, as the first one does. */
const TIME_TRUST = { acceptedSkewMs: 5_000, settleMs: 60_000 };
const DEFAULT_HOURS = { diskHours: 24, accountHours: 6 };
const MOST_HOURS = 168;

/** How many hours before the earliest time the Hub warns. */
export function readRunOutLeads(value: unknown = {}): RunOutLeads {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ConfigurationError("Invalid runOutWarning");
  const hours: Record<string, unknown> = { ...DEFAULT_HOURS, ...value };
  const { diskHours, accountHours, ...unknown } = hours;
  const lead = (written: unknown) => {
    if (
      typeof written !== "number" ||
      !Number.isInteger(written) ||
      written < 1 ||
      written > MOST_HOURS
    )
      throw new ConfigurationError("Invalid runOutWarning hours");
    return written * HOUR_MS;
  };
  if (Object.keys(unknown).length)
    throw new ConfigurationError("Unknown runOutWarning field");
  return { diskMs: lead(diskHours), accountMs: lead(accountHours) };
}

/** What the file system of the Hub's database has left for this user. */
export async function databaseDisk(databasePath: string): Promise<DiskSpace> {
  const { bavail, blocks, bsize } = await statfs(dirname(databasePath));
  return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
}

export const RUN_OUT_LOG_EVENTS = {
  "hub.run-out": {
    state: { codes: ["open", "ended", "failed"] },
    kind: { codes: ["disk", "account"] },
    account: "identifier",
    hostId: "identifier",
    window: { codes: ["short", "weekly", "monthly"] },
    earliestMs: "finite",
    latestMs: "finite",
    readings: "finite",
    sinceMs: "finite",
    act: { codes: ["free-disk-space", "use-another-account"] },
    fault: "identifier",
  },
} as const satisfies LogEventRegistry;

/** A warning as the log has it: what runs out, when at the earliest and the
 * latest, what that rests on and which act helps. */
export function runOutLogged({
  subject,
  state,
  forecast: { earliestMs, latestMs, readings, sinceMs },
}: RunOutWarning): LogInput {
  return {
    level: state === "open" ? "warn" : "info",
    event: "hub.run-out",
    fields: {
      state,
      kind: subject.kind,
      ...(subject.kind === "account"
        ? {
            account: subject.name.replaceAll(" ", "-"),
            window: subject.window,
            ...(subject.hostId === null ? {} : { hostId: subject.hostId }),
          }
        : {}),
      ...(state === "open"
        ? {
            ...(earliestMs === null ? {} : { earliestMs }),
            ...(latestMs === null ? {} : { latestMs }),
            readings,
            sinceMs,
            act:
              subject.kind === "disk"
                ? "free-disk-space"
                : "use-another-account",
          }
        : {}),
    },
  };
}

export function startRunOutWatch(
  {
    runOutLeads,
    storage: { databasePath },
  }: {
    readonly runOutLeads: RunOutLeads;
    readonly storage: { readonly databasePath: string };
  },
  storage: Pick<RecoveredHubStorage, "recordRunOut">,
  clock: HubClock,
  log: (input: LogInput) => void,
  readDisk = databaseDisk,
): AsyncDisposable {
  const stopping = new AbortController();
  const { signal } = stopping;
  const trust = createTimeTrust(clock, TIME_TRUST);

  const failed = (fault: string) =>
    log({
      level: "error",
      event: "hub.run-out",
      fields: { state: "failed", fault },
    });

  /** A disk that cannot be read has no reading. The accounts still have. */
  async function disk(): Promise<DiskSpace | undefined> {
    try {
      return await readDisk(databasePath);
    } catch (error) {
      failed(faultKind(error));
      return undefined;
    }
  }

  async function pass(): Promise<void> {
    if (!trust.check().ok) return;
    try {
      const space = await disk();
      if (signal.aborted) return;
      const outcome = await storage.recordRunOut(space, runOutLeads);
      if (!outcome.ok) failed(outcome.code);
      else for (const warning of outcome.warnings) log(runOutLogged(warning));
    } catch (error) {
      failed(faultKind(error));
    }
  }

  async function run(): Promise<void> {
    await clock.sleep(TIME_TRUST.settleMs, signal);
    while (!signal.aborted) {
      await observeLoopPass("run-out-watch", pass);
      await clock.sleep(PASS_MS, signal);
    }
  }

  const running = run();
  return {
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
