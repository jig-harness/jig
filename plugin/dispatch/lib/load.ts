/**
 * The host's load factor. Each tick reads its host's gauges once, when the
 * act phase builds its apply state under the act lock (`load-read.ts`), so
 * two ticks never spend the same headroom; each gauge's fill is measured
 * against its line (`load-config.ts`), `1` at the line, and the load factor
 * is the fullest gauge's fill, shown with the gauge that binds: "82% ·
 * memory binds". A gauge the host cannot read is left out and says why.
 *
 * A launch is admitted only while every gauge stays under its line with the
 * launch counted: the memory gauge counts the launch's kind's reservation
 * (its measured 90th percentile, else its default, `load-samples.ts`) and
 * every reservation this tick has already admitted; the gauges that cannot
 * express a reservation must be under their line. The test lock's waiters
 * hold only pickups and drive passes. A new pickup also keeps room for a
 * drive or follow-up after it: the memory left above the floor must fit the
 * larger of their reservations, an account slot must stay free, and every
 * other gauge must stay under its line.
 *
 * Account slots and walls are admitted as before (`accounts.ts`); their
 * gauge only reports how full they are, beside the others, its held count
 * adding the worker leases beyond an account's `reserve_for_workers`. With
 * `load.enforce: false`, the default, a launch a gauge refuses still starts
 * and is reported as one the load factor would hold, except a launch whose
 * caller names gauges that hold it whatever enforcement says: the relaunch
 * of a pickup whose push the host's test lock held past its wait
 * (`pickup-lock-wait.ts`) waits on the validation and test-lock gauges
 * (`VALIDATION_GAUGES`), since started while they have no room it would
 * only queue at the lock and run out again. A gauge that does not read
 * holds nothing, so a host whose load cannot be read admits it.
 */
import type { NotAdmitted } from "./accounts.ts";
import type { ServedStage } from "../../shared/machine-file/stages.ts";
import type {
  LineLoad,
  LineLoadGauge,
  LineLoadHold,
  LoadGauge,
  LoadKind,
} from "./dashboard-contract.ts";
import { LOAD_KINDS, type LoadSettings } from "./load-config.ts";
import type { LoadReading } from "./load-read.ts";
import { MEASURED_AFTER, percentile90 } from "./load-samples.ts";
import { runsPerPassFor } from "./validation-capacity.ts";
import {
  type ValidationLoad,
  validationGauge,
  validationRefusal,
} from "./validation-load.ts";

const GIB = 1024 ** 3;
const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;
const pct = (share: number) => `${Math.round(share * 100)}%`;

/** The account slots the gauge reads: those held, and those of accounts that can take a launch. */
export interface AccountsReading {
  held: number;
  capacity: number;
}

/** What the load factor carries through a tick's act phase. */
export interface LoadState {
  settings: LoadSettings;
  reading: LoadReading;
  accounts: AccountsReading;
  reservations: LineLoad["reservations"];
  /** Memory reserved by earlier launches beyond the usage this tick measured. */
  outstandingBytes: number;
  /** The memory reserved by the launches this tick admitted so far. */
  spentBytes: number;
  /** The account slots this tick's admitted launches took. */
  spentSlots: number;
  holds: LineLoadHold[];
  validation?: ValidationLoad;
  driveRoomGauge?: LineLoadGauge;
}

/** Each kind's reservation from its samples, newest first: the 90th percentile once it has `MEASURED_AFTER`, else its default. */
function reservationsOf(
  settings: LoadSettings,
  samples: ReadonlyMap<LoadKind, number[]>,
): LineLoad["reservations"] {
  return LOAD_KINDS.map((kind) => {
    const own = samples.get(kind) ?? [];
    const measured = own.length >= MEASURED_AFTER;
    return {
      kind,
      bytes: measured
        ? (percentile90(own) ?? settings.reservations[kind])
        : settings.reservations[kind],
      samples: own.length,
      measured,
    };
  });
}

/**
 * The account slots of the accounts a pass of `serving` (every stage when
 * none) can be admitted on: those listed, not walled, not narrowed away
 * from every stage named, not refused, with a positive dispatch cap
 * (`max_per_account` less `reserve_for_workers`) and worker leases that
 * read. Its capacity is each open account's dispatch cap, the slots
 * dispatch may fill, and its held count adds the worker leases beyond an
 * account's reserve, which take the slots dispatch may otherwise fill: a
 * lease inside the reserve takes a slot kept for workers, not one of
 * dispatch's.
 */
export function accountsReading(
  table: ReadonlyArray<{
    account: {
      name: string;
      maxPerAccount: number;
      reserveForWorkers?: number | undefined;
      stages?: readonly ServedStage[] | undefined;
    };
    held: number;
    workerHeld?: number | undefined;
    wall: unknown;
    wallUnrecorded: boolean;
    weight?: { configured: number | null };
    workerLeasesUnread?: string | undefined;
  }>,
  refused: readonly NotAdmitted[],
  serving?: readonly ServedStage[] | undefined,
): AccountsReading {
  const open = table.filter(
    (s) =>
      s.account.maxPerAccount - (s.account.reserveForWorkers ?? 0) > 0 &&
      s.workerLeasesUnread === undefined &&
      s.wall === null &&
      !s.wallUnrecorded &&
      (s.weight === undefined || (s.weight.configured ?? 0) > 0) &&
      (serving === undefined ||
        s.account.stages === undefined ||
        s.account.stages.some((stage) => serving.includes(stage))) &&
      !refused.some((r) => r.account === s.account.name),
  );
  return {
    held: open.reduce(
      (n, s) =>
        n +
        s.held +
        Math.max(0, (s.workerHeld ?? 0) - (s.account.reserveForWorkers ?? 0)),
      0,
    ),
    capacity: open.reduce(
      (n, s) =>
        n + (s.account.maxPerAccount - (s.account.reserveForWorkers ?? 0)),
      0,
    ),
  };
}

export function loadState(
  settings: LoadSettings,
  reading: LoadReading,
  accounts: AccountsReading,
  samples: ReadonlyMap<LoadKind, number[]>,
  outstandingBytes = 0,
): LoadState {
  return {
    settings,
    reading,
    accounts,
    reservations: reservationsOf(settings, samples),
    outstandingBytes,
    spentBytes: 0,
    spentSlots: 0,
    holds: [],
  };
}

/** A kind's reservation in bytes. */
function reservation(state: LoadState, kind: LoadKind): number {
  return (
    state.reservations.find((r) => r.kind === kind)?.bytes ??
    state.settings.reservations[kind]
  );
}

/** The memory gauge's floor and what is used above it, `extra` bytes counted; `null` when memory does not read. */
function memory(
  state: LoadState,
  extra = 0,
): { floor: number; usable: number; used: number; available: number } | null {
  const available = state.reading.host.availableBytes;
  const total = state.reading.totalBytes;
  if (available === null || !(total > 0)) return null;
  const floor = total * state.settings.memoryFree;
  const reserved = state.outstandingBytes + state.spentBytes;
  return {
    floor,
    usable: total - floor,
    used: total - available + reserved + extra,
    available: available - reserved,
  };
}

/** A "free space above a floor" fill: 1 when the free amount reaches the floor. */
function aboveFloor(free: number, total: number, floor: number): number {
  return (total - free) / Math.max(total - floor, 1);
}

/** A gauge's reading, or one the host gave none of. */
function gauge(
  name: LoadGauge,
  line: string,
  read: { fill: number; reads: string } | { unread: string },
): LineLoadGauge {
  return "unread" in read
    ? { gauge: name, fill: null, reads: read.unread, line }
    : { gauge: name, fill: read.fill, reads: read.reads, line };
}

function memoryGauge(state: LoadState): LineLoadGauge {
  const { settings, reading } = state;
  const mem = memory(state);
  const unread =
    reading.platform === "darwin"
      ? "memory not read on macOS, which reports no reclaimable memory"
      : "memory not read";
  return gauge(
    "memory",
    `${pct(settings.memoryFree)} of memory kept free`,
    mem === null
      ? { unread }
      : {
          fill: mem.used / mem.usable,
          reads: `${gib(mem.available)} available of ${gib(reading.totalBytes)}`,
        },
  );
}

function processorsGauge({ settings, reading }: LoadState): LineLoadGauge {
  const { load1, cores } = reading.host;
  const where =
    reading.platform === "win32"
      ? "Windows, which has no load average"
      : reading.platform;
  return gauge(
    "processors",
    `${settings.loadPerCore} per core`,
    load1 === null
      ? { unread: `processors not read on ${where}` }
      : {
          fill: load1 / cores / settings.loadPerCore,
          reads: `load ${load1.toFixed(1)} on ${cores} cores`,
        },
  );
}

function lockGauge({ settings, reading }: LoadState): LineLoadGauge {
  const lock = reading.lock;
  return gauge(
    "test-lock",
    `${settings.lockWaiters} waiting`,
    "unread" in lock
      ? lock
      : {
          fill: lock.waiters / settings.lockWaiters,
          reads: `${lock.holders} holding, ${lock.waiters} waiting`,
        },
  );
}

function diskGauge({ settings, reading }: LoadState): LineLoadGauge {
  const disk = reading.disk;
  return gauge(
    "disk",
    `${gib(settings.diskFreeBytes)} free`,
    "unread" in disk
      ? disk
      : {
          fill: aboveFloor(
            disk.freeBytes,
            disk.totalBytes,
            settings.diskFreeBytes,
          ),
          reads: `${gib(disk.freeBytes)} free${disk.incomplete === undefined ? "" : `; ${disk.incomplete}`}`,
        },
  );
}

function forgeGauge({ settings, reading }: LoadState): LineLoadGauge {
  const forge = reading.forge;
  const line = `${pct(settings.forgeFloor)} of the budget kept`;
  if ("unread" in forge) return gauge("forge", line, forge);
  if (!(forge.limit > 0))
    return gauge("forge", line, { unread: "the forge's budget has no limit" });
  return gauge("forge", line, {
    fill: aboveFloor(
      forge.remaining,
      forge.limit,
      forge.limit * settings.forgeFloor,
    ),
    reads: `${forge.remaining} of ${forge.limit} left`,
  });
}

function accountsGauge(state: LoadState): LineLoadGauge {
  const { capacity } = state.accounts;
  const held = state.accounts.held + state.spentSlots;
  return gauge("accounts", "no free slot", {
    fill: capacity === 0 ? 1 : held / capacity,
    reads: `${held} of ${capacity} slots held`,
  });
}

/** Each gauge as the tick read it, with the launches it admitted counted. */
function gauges(state: LoadState, reporting = false): LineLoadGauge[] {
  return [
    memoryGauge(state),
    processorsGauge(state),
    lockGauge(state),
    ...(!reporting || state.validation === undefined
      ? []
      : [
          state.driveRoomGauge ??
            validationGauge(state.validation, state.settings.validation),
        ]),
    diskGauge(state),
    forgeGauge(state),
    accountsGauge(state),
  ];
}

/** The fullest gauge and its fill; `null` when none reads. */
function factorOf(
  all: readonly LineLoadGauge[],
): { factor: number; binds: LoadGauge } | null {
  let top: { factor: number; binds: LoadGauge } | null = null;
  for (const g of all)
    if (g.fill !== null && (top === null || g.fill > top.factor))
      top = { factor: g.fill, binds: g.gauge };
  return top;
}

/** "82% · memory binds", or that no gauge read. */
export function factorText(load: Pick<LineLoad, "factor" | "binds">): string {
  return load.factor === null || load.binds === null
    ? "no gauge read"
    : `${Math.round(load.factor * 100)}% · ${load.binds} binds`;
}

type Refusal = {
  gauge: LoadGauge;
  detail: string;
  driveRoomGauge?: LineLoadGauge;
};

function validationRefusalOf(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  pickupDeadlineMs: number,
  immediate: boolean,
  driveDeadlineMs?: number | undefined,
): Refusal | null {
  if (state.validation === undefined || (kind !== "pickup" && kind !== "drive"))
    return null;
  const refused = validationRefusal(
    state.validation,
    state.settings.validation,
    kind,
    pickupDeadlineMs,
    repo,
    immediate,
    driveDeadlineMs,
  );
  return refused === null ? null : { gauge: "validation", ...refused };
}

function recordHold(
  state: LoadState,
  repo: string,
  target: string,
  kind: LoadKind,
  refusal: Refusal,
  held: boolean,
): void {
  const { gauge, detail, driveRoomGauge } = refusal;
  state.holds.push({ repo, target, kind, gauge, detail, held });
  if (
    held &&
    driveRoomGauge !== undefined &&
    (driveRoomGauge.fill ?? 0) > (state.driveRoomGauge?.fill ?? 0)
  )
    state.driveRoomGauge = driveRoomGauge;
}

/** The gauges that hold a lock-wait relaunch whatever `load.enforce` says: the host's validation capacity and its test lock's waiters. */
export const VALIDATION_GAUGES: readonly LoadGauge[] = [
  "validation",
  "test-lock",
];

/** Why the memory gauge refuses a launch of `kind`: its reservation, and for a pickup the reserve it keeps, past the floor. */
function memoryRefusal(state: LoadState, kind: LoadKind): Refusal | null {
  const own = reservation(state, kind);
  const reserve =
    kind === "pickup"
      ? Math.max(reservation(state, "drive"), reservation(state, "followup"))
      : 0;
  const mem = memory(state, own + reserve);
  if (mem === null || mem.used <= mem.usable) return null;
  const keeps =
    reserve > 0 ? ` and keeps ${gib(reserve)} for a drive or follow-up` : "";
  return {
    gauge: "memory",
    detail: `memory binds: ${gib(Math.max(0, mem.available - mem.floor))} is left above the ${gib(mem.floor)} kept free, and the ${kind} reserves ${gib(own)}${keeps}`,
  };
}

/** Whether this gauge is decided before the remaining shared gauges. */
function isSeparateGauge(g: LineLoadGauge): boolean {
  return g.fill === null || g.gauge === "memory" || g.gauge === "validation";
}

/** Whether the account reservation refuses this launch. */
function accountRefusal(
  state: LoadState,
  kind: LoadKind,
  g: LineLoadGauge,
): Refusal | null {
  if (kind !== "pickup") return null;
  // Account admission decides every launch; a pickup alone must also leave a slot free.
  const { held, capacity } = state.accounts;
  return held + state.spentSlots + 1 >= capacity
    ? {
        gauge: "accounts",
        detail: `accounts bind: the pickup would take the last free slot (${g.reads}), which a drive or follow-up keeps`,
      }
    : null;
}

/** Why a full shared gauge refuses a launch of `kind`; `null` when it does not. */
function sharedGaugeRefusal(kind: LoadKind, g: LineLoadGauge): Refusal | null {
  if (g.fill === null) return null;
  const lockExempt =
    g.gauge === "test-lock" && kind !== "pickup" && kind !== "drive";
  return !lockExempt && g.fill >= 1
    ? {
        gauge: g.gauge,
        detail: `${g.gauge} binds: ${g.reads}, at its line of ${g.line}`,
      }
    : null;
}

/** Why one of the other gauges refuses a launch of `kind`; `null` when it does not. */
function gaugeRefusal(
  state: LoadState,
  kind: LoadKind,
  g: LineLoadGauge,
): Refusal | null {
  if (isSeparateGauge(g)) return null;
  return g.gauge === "accounts"
    ? accountRefusal(state, kind, g)
    : sharedGaugeRefusal(kind, g);
}

/** Why a launch of `kind` does not fit now, naming the gauge; `null` when it fits. */
function refusal(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  pickupDeadlineMs: number,
  immediate = false,
  driveDeadlineMs?: number | undefined,
): Refusal | null {
  const mem = memoryRefusal(state, kind);
  if (mem !== null) return mem;
  const validation = validationRefusalOf(
    state,
    kind,
    repo,
    pickupDeadlineMs,
    immediate,
    driveDeadlineMs,
  );
  if (validation !== null) return validation;
  for (const g of gauges(state)) {
    const refused = gaugeRefusal(state, kind, g);
    if (refused !== null) return refused;
  }
  return null;
}

/** Why one of the `pinned` gauges refuses a launch of `kind`; `null` when none does or none reads. */
function pinnedRefusal(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  pickupDeadlineMs: number,
  pinned: readonly LoadGauge[],
  immediate = false,
  driveDeadlineMs?: number | undefined,
): Refusal | null {
  if (pinned.includes("validation")) {
    const validation = validationRefusalOf(
      state,
      kind,
      repo,
      pickupDeadlineMs,
      immediate,
      driveDeadlineMs,
    );
    if (validation !== null) return validation;
  }
  for (const g of gauges(state))
    if (g.gauge !== "validation" && pinned.includes(g.gauge)) {
      const refused = sharedGaugeRefusal(kind, g);
      if (refused !== null) return refused;
    }
  return null;
}

/** Count (`sign` 1) or take back (`sign` -1) the validation runs a launch of `kind` for `repo` will make. */
function countRuns(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  sign: 1 | -1 = 1,
): void {
  const { validation } = state;
  if (validation === undefined || (kind !== "pickup" && kind !== "drive"))
    return;
  const delta = sign * runsPerPassFor(validation.measured, kind, repo);
  validation.admittedRuns = Math.max(0, validation.admittedRuns + delta);
  let byRepo = validation.admittedRunsByRepository;
  if (byRepo === undefined) {
    byRepo = new Map();
    validation.admittedRunsByRepository = byRepo;
  }
  const next = Math.max(0, (byRepo.get(repo) ?? 0) + delta);
  if (next > 0) byRepo.set(repo, next);
  else byRepo.delete(repo);
}

/**
 * Judge a launch of `kind` for `target`: `null` when it starts, its
 * reservation then counted for the rest of the tick; else the reason it
 * waits. A refused launch is recorded as a hold, and waits only under
 * enforcement; without it, it starts as it would have, uncounted, so the
 * holds the tick reports are the ones enforcement would make. A gauge in
 * `pinned` holds it without enforcement too, and the reason names the
 * host's validation capacity it waits for.
 */
export function judge(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  target: string,
  pickupDeadlineMs = 0,
  pinned: readonly LoadGauge[] = [],
  immediate = false,
  driveDeadlineMs?: number | undefined,
): string | null {
  const pinnedHold = state.settings.enforce
    ? null
    : pinnedRefusal(
        state,
        kind,
        repo,
        pickupDeadlineMs,
        pinned,
        immediate,
        driveDeadlineMs,
      );
  if (pinnedHold !== null) {
    recordHold(state, repo, target, kind, pinnedHold, true);
    return `the host's validation capacity holds it: ${pinnedHold.detail}`;
  }
  const refused = refusal(
    state,
    kind,
    repo,
    pickupDeadlineMs,
    immediate,
    driveDeadlineMs,
  );
  if (refused === null) {
    state.spentBytes += reservation(state, kind);
    state.spentSlots += 1;
    countRuns(state, kind, repo);
    return null;
  }
  const held = state.settings.enforce;
  recordHold(state, repo, target, kind, refused, held);
  // A launch an advisory gauge lets start still runs validation, so it counts against the forecast.
  if (!held) countRuns(state, kind, repo);
  return held ? `the host's load holds it: ${refused.detail}` : null;
}

/**
 * Whether the mandatory gauges hold the replay of a pending launch whose
 * reservations the tick's readings already carry: the reason it waits,
 * recorded as a hold, or `null`. The replay's own validation runs are taken
 * out of the forecast it is judged against, and nothing is reserved, so
 * the replay is not charged twice.
 */
export function holdsReplay(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  target: string,
  pickupDeadlineMs: number,
  pinned: readonly LoadGauge[],
  immediate = false,
  driveDeadlineMs?: number | undefined,
): string | null {
  const { validation } = state;
  const own =
    validation !== undefined && !("unread" in validation.demand)
      ? runsPerPassFor(
          validation.measured,
          kind === "pickup" ? kind : "drive",
          repo,
        )
      : 0;
  const view =
    validation === undefined || "unread" in validation.demand
      ? state
      : {
          ...state,
          validation: {
            ...validation,
            demand: {
              ...validation.demand,
              toArrive: Math.max(0, validation.demand.toArrive - own),
            },
          },
        };
  const held = pinnedRefusal(
    view,
    kind,
    repo,
    pickupDeadlineMs,
    pinned,
    immediate,
    driveDeadlineMs,
  );
  if (held === null) return null;
  recordHold(state, repo, target, kind, held, true);
  return `the host's validation capacity holds it: ${held.detail}`;
}

/**
 * Whether the load holds a launch of `kind` for `target` before anything is
 * read or reserved for it: the reason it waits, recorded as a hold as
 * `judge` records one, or `null`, reserving nothing. Only enforcement holds
 * here; without it `judge` still reports the hold it would make, when the
 * launch is judged.
 */
export function holdsBefore(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  target: string,
  pickupDeadlineMs = 0,
  driveDeadlineMs?: number | undefined,
): string | null {
  if (!state.settings.enforce) return null;
  const refused = refusal(
    state,
    kind,
    repo,
    pickupDeadlineMs,
    false,
    driveDeadlineMs,
  );
  if (refused === null) return null;
  recordHold(state, repo, target, kind, refused, true);
  return `the host's load holds it: ${refused.detail}`;
}

/**
 * Mark the memory and account slots this tick's launches hold now; the
 * returned call puts them back, for a launch that stops right after its
 * admission. Validation runs are not restored: use it only for a kind that
 * counts none, such as the steward.
 */
export function markSpent(state: LoadState): () => void {
  const { spentBytes, spentSlots } = state;
  return () => {
    state.spentBytes = spentBytes;
    state.spentSlots = spentSlots;
  };
}

/**
 * Count (`sign` 1) or give back (`sign` -1) a launch another tick admitted
 * while this one waited outside the act lock (`act-yield.ts`): its memory
 * among the earlier launches' reservations, its account slot and the
 * validation runs it will make.
 */
export function shiftOutstanding(
  state: LoadState,
  kind: LoadKind,
  repo: string,
  sign: 1 | -1,
): void {
  state.outstandingBytes = Math.max(
    0,
    state.outstandingBytes + sign * reservation(state, kind),
  );
  state.accounts.held = Math.max(0, state.accounts.held + sign);
  countRuns(state, kind, repo, sign);
}

/** The gauges with outstanding reservations at the start of the tick, and the holds it recorded. */
export function loadReport(state: LoadState): LineLoad {
  const read = gauges({ ...state, spentBytes: 0, spentSlots: 0 }, true);
  const top = factorOf(read);
  return {
    enforce: state.settings.enforce,
    factor: top?.factor ?? null,
    binds: top?.binds ?? null,
    gauges: read,
    reservations: state.reservations,
    holds: state.holds,
  };
}

/** Projects the most recent apply-time sample when the tick has one. */
export function copyAppliedLoad(
  receipt: { load?: LineLoad },
  state: { load?: LoadState } | null | undefined,
): void {
  if (state?.load !== undefined) receipt.load = loadReport(state.load);
}
