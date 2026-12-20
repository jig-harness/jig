/** Adapt the host's lock and launch records to the validation forecast. */
import { dirname, resolve } from "node:path";
import { lockPlace } from "../../shared/resource-lock-waits.ts";
import {
  MAX_TIMEOUT_SECONDS,
  slotSettings,
} from "../../shared/resource-lock.ts";
import type { HostLoad } from "../../shared/host-load.ts";
import { readResourceLockSamples } from "../../shared/resource-lock-samples.ts";
import { parseMs } from "../../shared/time.ts";
import type { LineLoadGauge } from "./dashboard-contract.ts";
import { holds, type ReadRecord } from "./launches.ts";
import type { LoadReading } from "./load-read.ts";
import { DEFAULT_PICKUP_DEADLINE_MS } from "./section.ts";
import { arrivalQueue, type TimedRuns } from "./validation-arrivals.ts";
import { lockSlots } from "./validation-slots.ts";
import {
  forecastValidation,
  measurementsFor,
  measureValidation,
  OWN_RUN_TIME,
  runMsFor,
  validationDemand,
  type ValidationDemand,
  type ValidationForecast,
  type ValidationKind,
  type ValidationMeasurements,
  type ValidationPass,
} from "./validation-capacity.ts";

export interface ValidationLoad {
  measured: ValidationMeasurements;
  /** Why the lock's slot count was not read, so runs at once is the peak the samples saw. */
  slotsUnread?: string;
  demand: ValidationDemand | { unread: string };
  /** How long a launched pass's test stage waits for the lock. */
  waitLimitMs: number;
  /** Where `waitLimitMs` came from, for the reason a person reads. */
  waitSource: string;
  /** Set when the launch's `LOCK_TIMEOUT` is one the lock refuses: validation fails at once. */
  waitInvalid?: string;
  /** Set when the lock's slot settings are ones it refuses: validation fails at once. */
  slotsInvalid?: string;
  driveDeadlineMs: number;
  admittedRuns: number;
  /** Runs admitted this tick, keyed by repository so each keeps its own run time. */
  admittedRunsByRepository?: Map<string, number>;
}

/**
 * How long a pass's test stage waits for the lock when `LOCK_TIMEOUT` is
 * unset: an hour, the wait the test stage gives a heavy run (Jig's own
 * `scripts/test.ts`, the launcher's and gc's heavy runs). The lock's own
 * minute (`DEFAULT_TIMEOUT_SECONDS`) is the wait of a bare lock call, which
 * no pass's validation uses.
 */
export const PASS_LOCK_WAIT_SECONDS = 3600;

/**
 * The wait a launched pass's validation has. `env` is the
 * environment a pass is launched with, so it holds `LOCK_TIMEOUT` only where
 * `process.env_keep` retains it. Its test stage waits that value; unset or
 * empty, it waits its own hour, and the source says which default stands in.
 * A value the lock refuses is reported, never replaced by the hour.
 */
export function passLockWait(
  env: Record<string, string | undefined>,
): Pick<ValidationLoad, "waitLimitMs" | "waitSource" | "waitInvalid"> {
  const timeout = env.LOCK_TIMEOUT ?? "";
  const seconds = Number(timeout);
  if (/^[0-9]+$/.test(timeout) && seconds <= MAX_TIMEOUT_SECONDS)
    return { waitLimitMs: seconds * 1000, waitSource: "LOCK_TIMEOUT" };
  if (timeout !== "")
    return {
      waitLimitMs: 0,
      waitSource: "LOCK_TIMEOUT not usable",
      waitInvalid: `LOCK_TIMEOUT=${timeout} is not a whole number of seconds from 0 to ${MAX_TIMEOUT_SECONDS}, so a launched pass's validation is refused by the lock`,
    };
  const why = "LOCK_TIMEOUT unset";
  return {
    waitLimitMs: PASS_LOCK_WAIT_SECONDS * 1000,
    waitSource: `default: the test stage's hour, ${why}`,
  };
}

function launchedAtOf({ record, state }: ReadRecord): string {
  return state.kind !== "pending"
    ? (state.process?.claimedAt ?? record.createdAt)
    : record.createdAt;
}

function passOf(read: ReadRecord): ValidationPass | null {
  const { record, state } = read;
  const { action } = record;
  if (action === "followup" || action === "steward" || action === "epic-accept")
    return null;
  if (!holds(state) && state.kind !== "ended") return null;
  return {
    kind: action === "pickup" ? action : "drive",
    workspace: record.workspace ? resolve(record.workspace.path) : null,
    repo: record.repo,
    launchedAtMs: parseMs(launchedAtOf(read)),
    ...(state.kind === "ended" ? { endedAtMs: parseMs(state.exit.at) } : {}),
  };
}

/** Find the closest launch workspace containing the lock command's working directory. */
function workspaceOf(
  cwd: string | null,
  workspaces: ReadonlySet<string>,
): string | null {
  if (cwd === null) return null;
  let path = resolve(cwd);
  for (;;) {
    if (workspaces.has(path)) return path;
    const parent = dirname(path);
    if (parent === path) return null;
    path = parent;
  }
}

/** The launch records as the validation passes the measurements read. */
export function validationPassesOf(
  records: readonly ReadRecord[],
): ValidationPass[] {
  return records.flatMap((record) => passOf(record) ?? []);
}

/**
 * The slots the lock admits now, from the host's reading and the lock's
 * holders the load average shows, or why they cannot be read. A reading
 * that does not say which holders it shows takes none out of the load.
 */
function slotsOf(
  host: HostLoad | undefined,
  lock: LoadReading["lock"],
  env: Record<string, string | undefined>,
): { slots: number } | { unread: string } {
  if (host === undefined) return { unread: "no host reading" };
  if ("unread" in lock) return { unread: lock.unread };
  const slots = lockSlots(host, lock.settled ?? 0, env);
  return slots.ok ? { slots: slots.value } : { unread: slots.failure.reason };
}

export function readValidationLoad(
  records: readonly ReadRecord[],
  lock: LoadReading["lock"],
  nowMs: number,
  driveDeadlineMs: number,
  env: Record<string, string | undefined> = process.env,
  host?: HostLoad,
): ValidationLoad {
  const { name } = lockPlace(env);
  const passes = validationPassesOf(records);
  const workspaces = new Set(
    passes.flatMap(({ workspace }) => workspace ?? []),
  );
  const samples = readResourceLockSamples(name, nowMs, env).map(
    ({ workspace, requestedAt, waitMs, holdMs }) => ({
      workspace: workspaceOf(workspace, workspaces),
      requestedAtMs: parseMs(requestedAt),
      waitMs,
      holdMs,
    }),
  );
  const slots = slotsOf(host, lock, env);
  let ceiling: number | null = null;
  let slotsInvalid: string | undefined;
  try {
    ceiling = slotSettings(env).slots;
  } catch (error) {
    slotsInvalid = `${error instanceof Error ? error.message : String(error)}, so a launched pass's validation is refused by the lock`;
  }
  const measured = measureValidation(
    samples,
    passes,
    "slots" in slots ? slots.slots : null,
    ceiling,
  );
  return {
    measured,
    ...(slotsInvalid === undefined ? {} : { slotsInvalid }),
    ...("unread" in slots ? { slotsUnread: slots.unread } : {}),
    demand:
      "unread" in lock
        ? lock
        : validationDemand(
            measured,
            lock.runs?.map(({ workspace }) => ({
              workspace: workspaceOf(workspace, workspaces),
            })) ??
              Array.from({ length: lock.holders + lock.waiters }, () => ({
                workspace: null,
              })),
            passes.filter(({ endedAtMs }) => endedAtMs === undefined),
            samples,
            nowMs,
          ),
    ...passLockWait(env),
    driveDeadlineMs,
    admittedRuns: 0,
  };
}

/**
 * Runs admitted this tick whose repository measures its own run time, bounded
 * by `limit`. Each group's whole requests come out of the running total, so
 * fractional estimates round once across repositories, not once in each.
 */
function admittedTimed(
  state: ValidationLoad,
  limit = state.admittedRuns,
): TimedRuns[] {
  const byRepo = state.admittedRunsByRepository;
  if (byRepo === undefined || limit <= 0) return [];
  const timed: TimedRuns[] = [];
  let remaining = limit;
  let total = 0;
  let requested = 0;
  for (const [repo, runs] of byRepo) {
    if (runs <= 0 || remaining <= 0) continue;
    const taken = Math.min(runs, remaining);
    remaining -= taken;
    const runMs = runMsFor(state.measured, repo);
    if (runMs === state.measured.runMs) continue;
    total += taken;
    // The tolerance keeps a floating-point sum just above a whole number.
    const whole = Math.ceil(total - 1e-9) - requested;
    requested += whole;
    if (whole > 0) timed.push({ runs: whole, runMs });
  }
  return timed;
}

function withAdmittedTimed(
  state: ValidationLoad,
  demand: ValidationDemand,
  admittedRuns: number,
): ValidationDemand {
  const timed = admittedTimed(state, admittedRuns);
  if (timed.length === 0) return demand;
  return {
    ...demand,
    unestimated: [...(demand.unestimated ?? []), ...timed],
  };
}

function forecast(
  state: ValidationLoad,
  kind: ValidationKind,
  deadlineMs: number,
  admittedRuns: number,
  demand?: ValidationDemand,
  waitLimitMs = state.waitLimitMs,
): ValidationForecast | null {
  if ("unread" in state.demand) return null;
  const effective =
    demand ?? withAdmittedTimed(state, state.demand, admittedRuns);
  return forecastValidation(
    state.measured,
    kind,
    effective,
    waitLimitMs,
    deadlineMs || Infinity,
    admittedRuns,
  );
}

/** Where runs at once came from, when not only from the samples. */
function concurrencySource(state: ValidationLoad): string {
  const { concurrency, lockSlots: slots } = state.measured;
  if (slots !== undefined)
    return slots === concurrency
      ? ` (the lock's load check admits ${slots})`
      : ` (the most seen together; the lock's load check admits ${slots})`;
  return state.slotsUnread === undefined
    ? ""
    : ` (the most seen together; the lock's slot count unread: ${state.slotsUnread})`;
}

/** The candidate's own run time, when its repository's differs from every repository's. */
function ownRunTime(measured: ValidationMeasurements): string {
  const own = measured.candidateRunMs;
  return own === undefined || own === measured.runMs
    ? ""
    : `, its repository's runs ${Math.round(own / 60_000)} min`;
}

/** The repositories this forecast charges the host-wide run time for want of their own. */
function unmeasuredRepositoriesOf(state: ValidationLoad): string[] {
  const { measured, demand } = state;
  const admitted = [...(state.admittedRunsByRepository ?? [])]
    .filter(([, runs]) => runs > 0)
    .map(([repo]) => repo);
  const named = [
    ...(measured.candidateRepo === undefined ? [] : [measured.candidateRepo]),
    ...("unread" in demand ? [] : (demand.unmeasuredRepositories ?? [])),
    ...admitted,
  ];
  return [...new Set(named)].filter(
    (repo) => !measured.runMsPerRepository?.has(repo),
  );
}

function samplesNote(measured: ValidationMeasurements, repo: string): string {
  const seen = measured.runSamplesPerRepository?.get(repo) ?? 0;
  return seen === 0
    ? `${repo} has no attributed lock samples`
    : `${repo} has ${seen}/${OWN_RUN_TIME} attributed lock samples`;
}

/** Note repositories falling back to the host-wide measured run time. */
function unmeasuredNote(state: ValidationLoad): string {
  const { measured } = state;
  if (measured.defaults.includes("run time")) return "";
  const details = unmeasuredRepositoriesOf(state).map((repo) =>
    samplesNote(measured, repo),
  );
  if (details.length === 0) return "";
  const hostMin = Math.round(measured.runMs / 60_000);
  return details.length === 1
    ? `; ${details[0]}, using host-wide ${hostMin} min`
    : `; unmeasured repositories using host-wide ${hostMin} min: ${details.join(", ")}`;
}

function describe(state: ValidationLoad, result: ValidationForecast): string {
  const { concurrency, runMs } = state.measured;
  const ownRunMs = state.measured.candidateRunMs ?? runMs;
  const ahead = Number(result.ahead.toFixed(2));
  const minutes = (ms: number) => Math.round(ms / 60_000);
  const waited = minutes((result.required * runMs) / concurrency);
  const defaults = state.measured.defaults;
  const note = defaults.length > 0 ? ` (defaults: ${defaults.join(", ")})` : "";
  const unmeasured = unmeasuredNote(state);
  const span =
    result.waitWindowMs < 60_000
      ? `${Math.round(result.waitWindowMs / 1000)} s`
      : `${minutes(result.waitWindowMs)} min`;
  const cut =
    result.waitWindowMs < state.waitLimitMs
      ? ", limited by the pass deadline"
      : "";
  const window = `${span} wait window (${state.waitSource}${cut})`;
  // A window shorter than one of the pass's runs is likely misconfigured. Say
  // so with its figures, so it reads as that rather than as a busy host. How
  // soon a slot frees depends on the holders' run times, so claim nothing
  // about it.
  const short =
    result.waitWindowMs < ownRunMs
      ? `; the wait window is shorter than one run of this pass (${Number(result.ownRuns.toFixed(2))} runs per pass)`
      : "";
  // The runs credited as served say why a pass is admitted with work in
  // flight; the runs ahead, why one waits.
  const served =
    result.served > 0
      ? ` (${result.served} in flight served before it reaches the lock)`
      : "";
  const later =
    result.later > 0
      ? `, and ${result.later} arriving after its first run ahead of a later one`
      : "";
  return `${ahead} runs ahead${served}${later}, about ${waited} min at ${concurrency} concurrent runs${concurrencySource(state)} of ${minutes(runMs)} min${ownRunTime(state.measured)}, capacity ${Number(result.capacity.toFixed(2))} in a ${window}${short}${unmeasured}${note}`;
}

/**
 * A relaunch told to push at once reaches the lock without the pickup's usual
 * delay, so its own kind is forecast arriving immediately.
 */
function arrivingAt(
  measured: ValidationMeasurements,
  kind: ValidationKind,
  immediate: boolean,
): ValidationMeasurements {
  if (!immediate) return measured;
  return {
    ...measured,
    kinds: {
      ...measured.kinds,
      [kind]: { ...measured.kinds[kind], timeToValidationMs: 0 },
    },
  };
}

/**
 * How many of a pickup's sequential runs the lock has released by the time a
 * drive launched after it asks for the lock, from the arrival queue itself.
 * A concurrency that is not whole cannot be simulated; no run is credited.
 */
function completedBeforeDrive(
  state: ValidationLoad & { demand: ValidationDemand },
  ownRuns: number,
): number {
  const { measured, demand } = state;
  if (!Number.isInteger(measured.concurrency)) return 0;
  const arrivals = demand.arrivals ?? [];
  const unestimated = [...(demand.unestimated ?? []), ...admittedTimed(state)];
  const runsOf = (timed: readonly { runs: number }[]) =>
    timed.reduce((sum, { runs }) => sum + runs, 0);
  const arriveMs = measured.kinds.pickup.timeToValidationMs;
  const releasedByMs = arriveMs + measured.kinds.drive.timeToValidationMs;
  const ownRunMs = measured.candidateRunMs ?? measured.runMs;
  let completed = 0;
  for (let runs = 1; runs <= Math.ceil(ownRuns); runs++) {
    const { lastStartMs } = arrivalQueue({
      concurrency: measured.concurrency,
      runMs: measured.runMs,
      ...(measured.candidateRunMs === undefined
        ? {}
        : { candidateRunMs: measured.candidateRunMs }),
      atLock: demand.atLock,
      ...(demand.atLockRunMs === undefined
        ? {}
        : { atLockRunMs: demand.atLockRunMs }),
      arrivals,
      unknownRuns: Math.max(
        0,
        demand.toArrive +
          state.admittedRuns -
          runsOf(arrivals) -
          runsOf(unestimated),
      ),
      unestimated,
      arriveMs,
      candidateRuns: runs,
    });
    if (lastStartMs + ownRunMs > releasedByMs) break;
    completed = runs;
  }
  return Math.min(completed, ownRuns);
}

/**
 * The demand a drive launched after this pickup meets: everything ahead of
 * the pickup, the runs this tick admitted, and the pickup's runs still on the
 * lock when the drive asks for it.
 */
function driveReserve(
  state: ValidationLoad & { demand: ValidationDemand },
  ownRuns: number,
): ValidationDemand {
  // An immediately admitted pickup still occupies its slot when a drive
  // arrives next. Reserve every run this pickup commits, not only runs that
  // wait before their own acquisition.
  // The pickup's runs are served by the same queue every other forecast
  // reads: predecessors at the lock, estimated and unestimated arrivals and
  // this tick's admitted runs all occupy slots ahead of it, each for its own
  // run time and in whole requests. A run counts as finished before the
  // drive asks for the lock when the simulated queue releases it by then.
  const pickupCompletedBeforeDrive = completedBeforeDrive(state, ownRuns);
  const stillRunning = Math.max(0, ownRuns - pickupCompletedBeforeDrive);
  // Only work at the lock, and passes in flight with an arrival estimate,
  // may consume service before the drive arrives. Admitted passes still have
  // to reach validation, even when their eventual runs are being reserved
  // for this downstream drive, so they and the pickup's own runs are counted
  // ahead of it, the pickup's at its repository's run time.
  const { candidateRunMs, runMs } = state.measured;
  const timed = [
    ...admittedTimed(state),
    ...(candidateRunMs === undefined ||
    candidateRunMs === runMs ||
    stillRunning <= 0
      ? []
      : [{ runs: stillRunning, runMs: candidateRunMs }]),
  ];
  return {
    ...state.demand,
    toArrive: state.demand.toArrive + state.admittedRuns + stillRunning,
    ...(timed.length > 0
      ? { unestimated: [...(state.demand.unestimated ?? []), ...timed] }
      : {}),
  };
}

interface ValidationRefusal {
  detail: string;
  driveRoomGauge?: LineLoadGauge;
}

/**
 * Why a pass waits and, for drive-room holds, the forecast that held it. A
 * drive pass runs under `driveDeadlineMs` when the launch named its own (an
 * account's `pass_timeout`), else the tick's global pass deadline.
 */
export function validationRefusal(
  load: ValidationLoad,
  line: number,
  kind: ValidationKind,
  pickupDeadlineMs: number,
  repo?: string,
  immediate = false,
  driveDeadlineMs?: number | undefined,
): ValidationRefusal | null {
  // A launch setting the lock refuses fails validation whatever the lock's
  // occupancy, so it is judged before the occupancy reading.
  if (load.waitInvalid !== undefined)
    return { detail: `waits on validation capacity: ${load.waitInvalid}` };
  if (load.slotsInvalid !== undefined)
    return { detail: `waits on validation capacity: ${load.slotsInvalid}` };
  const { demand } = load;
  if ("unread" in demand) return null;
  const state = {
    ...load,
    demand,
    measured: arrivingAt(measurementsFor(load.measured, repo), kind, immediate),
  };
  const deadline =
    kind === "pickup"
      ? pickupDeadlineMs
      : (driveDeadlineMs ?? state.driveDeadlineMs);
  const own = forecast(state, kind, deadline, state.admittedRuns);
  if (own === null) return null;
  if (own.fill === null || own.fill > line)
    return { detail: `waits on validation capacity: ${describe(state, own)}` };
  if (kind === "pickup") {
    const drive = driveRoomHold({ ...state, demand }, own, line);
    if (drive !== null)
      return {
        detail: `waits on validation capacity to keep room for a drive: ${describe(state, drive)}`,
        driveRoomGauge: forecastGauge(
          state,
          line,
          drive,
          "keeps room for a drive",
        ),
      };
  }
  return null;
}

/** Why a launch waits on validation capacity, or null when it fits. */
export function validationHold(
  load: ValidationLoad,
  line: number,
  kind: ValidationKind,
  pickupDeadlineMs: number,
  repo?: string,
  immediate = false,
): string | null {
  return (
    validationRefusal(load, line, kind, pickupDeadlineMs, repo, immediate)
      ?.detail ?? null
  );
}

/** First drive-room forecast that would hold the representative pickup. */
function driveRoomHold(
  state: ValidationLoad & { demand: ValidationDemand },
  own: ValidationForecast,
  line: number,
): ValidationForecast | null {
  // Reserve the pickup and a drive in the pickup's window. The independent
  // drive-window check judges only the work committed before this pickup.
  const reserved = forecast(
    state,
    "drive",
    0,
    0,
    driveReserve(state, own.ownRuns),
    own.waitWindowMs,
  );
  if (reserved !== null && (reserved.fill === null || reserved.fill > line))
    return reserved;
  const drive = forecast(
    state,
    "drive",
    state.driveDeadlineMs,
    state.admittedRuns,
  );
  return drive !== null && (drive.fill === null || drive.fill > line)
    ? drive
    : null;
}

function gaugeReading(
  share: number,
  fill: number | null,
  reads: string,
): LineLoadGauge {
  return {
    gauge: "validation",
    fill,
    reads,
    line: `${Math.round(share * 100)}% of validation capacity`,
  };
}

function forecastGauge(
  state: ValidationLoad,
  share: number,
  result: ValidationForecast,
  window: string,
): LineLoadGauge {
  // A pass deadline can refuse a forecast even when its longest individual
  // wait fits. Show that refusal above the line too.
  const fill =
    result.fill === null
      ? Math.max(
          1.01,
          result.capacity > 0 ? result.required / result.capacity / share : 1,
        )
      : result.fill / share;
  return gaugeReading(
    share,
    Math.min(fill, Number.MAX_SAFE_INTEGER),
    `${describe(state, result)}; ${window}`,
  );
}

/** Forecast a new pickup on the default deadline with this tick's admissions counted. */
export function validationGauge(
  state: ValidationLoad,
  share: number,
): LineLoadGauge {
  const invalid = state.waitInvalid ?? state.slotsInvalid;
  if (invalid !== undefined) return gaugeReading(share, 1, invalid);
  const { demand } = state;
  if ("unread" in demand) return gaugeReading(share, null, demand.unread);
  const own = forecast(
    state,
    "pickup",
    DEFAULT_PICKUP_DEADLINE_MS,
    state.admittedRuns,
  );
  if (own === null) return gaugeReading(share, null, "test lock unread");
  const pickup = forecastGauge(state, share, own, "pickup window");
  const drive = driveRoomHold({ ...state, demand }, own, share);
  if (drive === null) return pickup;
  const room = forecastGauge(state, share, drive, "keeps room for a drive");
  return (room.fill ?? 0) > (pickup.fill ?? 0) ? room : pickup;
}
