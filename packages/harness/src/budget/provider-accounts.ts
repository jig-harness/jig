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
import type { MachineAccount } from "../shared/machine-file/config.ts";
import {
  dayStages,
  type StageDay,
} from "../shared/outbound/provider-budget.ts";
import {
  capDay,
  dollarsText,
  microsOf,
  nextDayStartMs,
} from "../shared/outbound/provider-money.ts";
import { isoFromMs } from "../../../../plugin/shared/time.ts";
import { stateRoot } from "../shared/machine-file/state-root.ts";
import {
  readUsageReading,
  type UsageReading,
  usageSummary,
} from "../shared/machine-file/usage-windows.ts";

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

function stagesOf(rows: readonly StageDay[]): StageSpend[] {
  const by = new Map<string, StageSpend>();
  for (const row of rows) {
    const known = by.get(row.stage) ?? {
      stage: row.stage,
      passes: 0,
      micros: 0,
    };
    known.passes += row.passes;
    known.micros += row.usedMicros;
    by.set(row.stage, known);
  }
  return [...by.values()].sort(
    (a, b) => b.micros - a.micros || a.stage.localeCompare(b.stage),
  );
}

/** The total of one field over `rows`. */
function total(
  rows: readonly StageDay[],
  field: "passes" | "usedMicros" | "costMicros" | "overCeiling",
): number {
  return rows.reduce((sum, row) => sum + row[field], 0);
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
  const ceiling = cap?.perRun == null ? null : microsOf(cap.perRun);
  const rows = dayStages(account.identity, day, ceiling, path);
  const ended = rows.filter((r) => r.source !== "reserved");
  const passesFrom = (source: StageDay["source"]) =>
    total(
      rows.filter((r) => r.source === source),
      "passes",
    );
  return {
    account: account.name,
    provider: account.provider.provider,
    billing: account.provider.billing,
    day,
    zone,
    capMicros: cap === null ? null : microsOf(cap.daily),
    usedMicros: total(rows, "usedMicros"),
    spentMicros: total(ended, "costMicros"),
    passes: total(ended, "passes"),
    unknown: passesFrom("unknown"),
    estimated: passesFrom("priced"),
    running: passesFrom("reserved"),
    overCeiling: total(ended, "overCeiling"),
    stages: stagesOf(rows),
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
