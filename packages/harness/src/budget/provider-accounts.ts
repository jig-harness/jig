/**
 * `jig budget`'s provider accounts: each one the machine file lists, with
 * its day's spend against its daily cap (in the cap's time zone), the passes
 * it paid for and its costliest stages, read from the budget record
 * (`shared/outbound/provider-budget.ts`). A pass still running counts at its
 * reservation, and one whose cost is unknown at the reservation it kept plus
 * any cost it did report, as admission counts them. A flat-rate account has no cap: its passes are
 * counted, not priced. An OpenCode Go account adds its usage windows as the
 * last launch's wrapper read them (`shared/machine-file/usage-windows.ts`): each
 * window's percent and reset, and the last read's failure.
 */
import type { MachineAccount } from "../../../../plugin/shared/machine-file/config.ts";
import {
  dayPasses,
  type ProviderPass,
} from "../../../../plugin/shared/outbound/provider-budget.ts";
import {
  capDay,
  dollarsText,
  microsOf,
  nextDayStartMs,
} from "../../../../plugin/shared/outbound/provider-money.ts";
import { isoFromMs } from "../../../../plugin/shared/time.ts";
import { stateRoot } from "../../../../plugin/shared/machine-file/state-root.ts";
import {
  readUsageReading,
  type UsageReading,
  usageSummary,
} from "../../../../plugin/shared/machine-file/usage-windows.ts";

/** One stage's part of an account's day. */
export interface StageSpend {
  stage: string;
  passes: number;
  micros: number;
}

/** One provider account's day, as `jig budget` reports it. */
export interface ProviderAccountSpend {
  account: string;
  provider: string;
  billing: "pay-per-token" | "flat-rate";
  day: string;
  zone: string;
  /** The daily cap; `null` for a flat-rate plan. */
  capMicros: number | null;
  /** Everything the day counts: known costs, running and kept reservations. */
  usedMicros: number;
  /** Of that, the known costs of passes that ended. */
  spentMicros: number;
  /** Passes that ended that day, and of those the ones whose cost is unknown, or was priced from configuration. */
  passes: number;
  unknown: number;
  estimated: number;
  /** Passes still running. */
  running: number;
  /** Ended passes whose known cost passed the per-run ceiling. */
  overCeiling: number;
  /** The costliest stages first. */
  stages: StageSpend[];
  /** When the day ends and the cap refills. */
  resetAt: string;
  /** The usage windows last read, for a plan that has them (OpenCode Go); `null` otherwise, or before any read. */
  usage: UsageReading | null;
}

/** What one row counts on its day: its known cost, else its reservation; an unknown cost counts both its reservation and its reported part. */
function counted(pass: ProviderPass): number {
  if (pass.source === "unknown")
    return pass.reservedMicros + (pass.costMicros ?? 0);
  return pass.source === "reserved" || pass.costMicros === null
    ? pass.reservedMicros
    : pass.costMicros;
}

function stagesOf(passes: readonly ProviderPass[]): StageSpend[] {
  const by = new Map<string, StageSpend>();
  for (const pass of passes) {
    const known = by.get(pass.stage) ?? {
      stage: pass.stage,
      passes: 0,
      micros: 0,
    };
    known.passes += 1;
    known.micros += counted(pass);
    by.set(pass.stage, known);
  }
  return [...by.values()].sort(
    (a, b) => b.micros - a.micros || a.stage.localeCompare(b.stage),
  );
}

/** One account's day at `nowMs`. */
function accountSpend(
  account: MachineAccount & {
    provider: NonNullable<MachineAccount["provider"]>;
  },
  nowMs: number,
  path?: string,
  root = stateRoot(),
): ProviderAccountSpend {
  const cap = account.provider.spendCap;
  const zone = cap?.timezone ?? "UTC";
  const day = capDay(nowMs, zone);
  const passes = dayPasses(account.identity, day, path);
  const ended = passes.filter((p) => p.source !== "reserved");
  const ceiling = cap?.perRun == null ? null : microsOf(cap.perRun);
  return {
    account: account.name,
    provider: account.provider.provider,
    billing: account.provider.billing,
    day,
    zone,
    capMicros: cap === null ? null : microsOf(cap.daily),
    usedMicros: passes.reduce((sum, p) => sum + counted(p), 0),
    spentMicros: ended.reduce((sum, p) => sum + (p.costMicros ?? 0), 0),
    passes: ended.length,
    unknown: ended.filter((p) => p.source === "unknown").length,
    estimated: ended.filter((p) => p.source === "priced").length,
    running: passes.length - ended.length,
    overCeiling:
      ceiling === null
        ? 0
        : ended.filter((p) => (p.costMicros ?? 0) > ceiling).length,
    stages: stagesOf(passes),
    resetAt: isoFromMs(nextDayStartMs(nowMs, zone)),
    usage: readUsageReading(account, root),
  };
}

/** Every provider account `accounts` lists, with its day at `nowMs`. */
export function providerAccountSpend(
  accounts: readonly MachineAccount[],
  nowMs: number,
  path?: string,
  root?: string,
): ProviderAccountSpend[] {
  return accounts.flatMap((account) =>
    account.provider === undefined
      ? []
      : [
          accountSpend(
            { ...account, provider: account.provider },
            nowMs,
            path,
            root,
          ),
        ],
  );
}

/** An account's day in one line. */
export function providerLine(row: ProviderAccountSpend): string {
  const against =
    row.capMicros === null
      ? `flat-rate, ${row.passes} pass${row.passes === 1 ? "" : "es"} (not priced per token)`
      : `${dollarsText(row.usedMicros)} of its ${dollarsText(row.capMicros)} daily cap`;
  const notes = [
    row.capMicros === null || row.passes === 0
      ? null
      : `${row.passes} pass${row.passes === 1 ? "" : "es"}`,
    row.running === 0 ? null : `${row.running} running at its reservation`,
    row.estimated === 0 ? null : `${row.estimated} priced from configuration`,
    row.unknown === 0
      ? null
      : `${row.unknown} cost unknown, counted at its reservation`,
    row.overCeiling === 0
      ? null
      : `${row.overCeiling} past the per-run ceiling`,
  ].filter((note): note is string => note !== null);
  const stages =
    row.capMicros === null || row.stages.length === 0
      ? ""
      : `; costliest stages ${row.stages
          .slice(0, 3)
          .map((s) => `${s.stage} ${dollarsText(s.micros)}`)
          .join(", ")}`;
  const usage = usageSummary(row.usage);
  return `  ${row.account} (${row.provider}) on ${row.day} in ${row.zone}: ${against}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}${stages}; the day ends ${row.resetAt}${usage === null ? "" : `; ${usage}`}`;
}
