// Scope: the watch over what can run out while the Hub runs: the disk with its
// own files, and the accounts its hosts report. Every ten minutes it stores a
// reading of each and logs the warnings that start or end. A stop ends the loop
// between two passes.
import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import { createTimeTrust, type HubClock } from "../core/clock.ts";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import { faultKind } from "../intake/defect.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";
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

/** A disk that does not answer in this time has no reading. */
const DISK_WAIT_MS = 10_000;

/** What the file system with the Hub's own files has left for this user. With
 * a database in PostgreSQL those are the files beside it. */
export async function databaseDisk(databasePath: string): Promise<DiskSpace> {
  const { bavail, blocks, bsize } = await statfs(dirname(databasePath));
  return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
}

export const RUN_OUT_LOG_EVENTS = {
  "hub.run-out": {
    state: { codes: ["open", "ended", "failed"] },
    kind: { codes: ["disk", "account"] },
    /** Tells apart what the other fields may name alike. */
    subject: "identifier",
    provider: "identifier",
    account: "identifier",
    group: "identifier",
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
      subject: createHash("sha256")
        .update(canonicalJson(subject))
        .digest("hex")
        .slice(0, 12),
      ...(subject.kind === "account"
        ? {
            provider: subject.provider,
            ...(subject.group === null ? {} : { group: subject.group }),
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
  storage: Pick<RecoveredHubStorage, "recordRunOut" | "toldOfRunOut">,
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

  let reading: Promise<DiskSpace | undefined> | undefined;
  /** A disk that cannot be read, or does not answer, has no reading. The
   * accounts still have. A read that hangs is not started a second time. */
  async function disk(): Promise<DiskSpace | undefined> {
    reading ??= readDisk(databasePath)
      .catch((error: unknown) => {
        failed(faultKind(error));
        return undefined;
      })
      .finally(() => {
        reading = undefined;
      });
    const waiting = new AbortController();
    const late = clock
      .sleep(DISK_WAIT_MS, AbortSignal.any([signal, waiting.signal]))
      .then((end) => {
        if (end === "elapsed") failed("disk-unanswered");
        return undefined;
      });
    try {
      return await Promise.race([reading, late]);
    } finally {
      waiting.abort();
    }
  }

  async function pass(): Promise<void> {
    if (!trust.check().ok) return;
    try {
      const space = await disk();
      if (signal.aborted) return;
      const outcome = await storage.recordRunOut(space, runOutLeads);
      if (!outcome.ok) return failed(outcome.code);
      if (!outcome.untold.length) return;
      // Told first: a stop in between repeats a line and loses none.
      for (const warning of outcome.untold) log(runOutLogged(warning));
      const told = await storage.toldOfRunOut(outcome.untold);
      if (!told.ok) failed(told.code);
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
