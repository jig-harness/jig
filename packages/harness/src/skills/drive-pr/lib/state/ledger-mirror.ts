import { ledgerDriverRecord } from "./ledger-render-context.ts";
/**
 * The drive ledger, written from the drive state on the path that
 * regenerates the handoff file: `drive-state.ts handoff` (which the driver
 * runs at every round boundary, after a takeover and when it stops) and
 * `drive-state.ts park` each mirror the state they just wrote to the pull
 * request. `drive-state.ts seed-ledger` is the opposite direction: it lays a
 * newer ledger over this clone's state.
 *
 * Only a driver writes the ledger. `drive.ts` publishes who it is in
 * `$DRIVE_PR_LEDGER_DRIVER` (its working tree, clone, forge
 * login and claim floor) once it holds its locks, and every child inherits
 * it; a session that is not a drive's child has no such variable and leaves
 * the ledger alone.
 */
import { withLedgerWriteLock } from "./ledger-write-lock.ts";
import { LockAcquireTimeoutError } from "./lock.ts";
import { personStopFor } from "./person-stop.ts";
import { duringShutdown } from "../../../../../../../plugin/shared/cleanup.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { failureText } from "../../../../../../../plugin/shared/failure-text.ts";
import { LEDGER_BEAT_SECONDS } from "../../../../../../../plugin/shared/liveness.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { fenceOnForgeLimit } from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import {
  fail,
  printCliErr,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { inspectLock, prLockName } from "../driver/locks.ts";
import { type ForgeLimit, reportLimit, reportedLimit } from "../forge-limit.ts";
import {
  handoffPath,
  installNarrative,
  narrativeOf,
  renderHandoff,
} from "./handoff.ts";
import {
  type ClaimComment,
  type Ledger,
  type LedgerSnapshot,
  effectiveClaims,
  ledgerFromState,
  ledgerOfStoppedDriver,
  newerClaim,
  parseLedger,
  retainedReason,
  seedFromLedger,
} from "./ledger.ts";
import { writeLedger } from "./ledger-forge.ts";
import { type DriveState, freshState } from "./schema.ts";
import type { StateStore } from "./store.ts";

export const LEDGER_DRIVER_ENV = "DRIVE_PR_LEDGER_DRIVER";

/** What a driver publishes about itself for the ledger's writers. */
import { CONVERGED_CI_PHASE } from "./ledger-values.ts";

export interface LedgerDriverEnv {
  actor: string;
  clone: string;
  login: string | null;
  /**
   * This driver's own claim id, or the position its clone's ledger records
   * when it continues that ledger; `null` only for a writer that never read
   * the comments.
   */
  floor: number | null;
  /** This driver's own takeover claim, when it took the drive over by one. */
  claim: ClaimComment | null;
  /** Set on the driver's last write: the exit it stops with, `null` unknown. */
  stopped?: number | null;
  /** The driver's lock acquisition time. */
  started?: string;
  /**
   * Set by a stop recovery from outside the driver (`lib/ledger-stop.ts`):
   * every snapshot the write is built from must still name this driver as
   * running (`ledgerOfStoppedDriver`), so it never overwrites a successor.
   */
  recovering?: boolean;
  /** Recovery carries an exit saved for this acquisition after its CI watch. */
  pending?: boolean;
  watchingConvergedCi?: boolean;
  /** This driver renews its heartbeat on a timer (`../driver/ledger-beat.ts`), so its running ledger declares that beat. */
  beats?: boolean;
  /** Set on the last write of a driver that ended while it kept its locks: why. Its ledger stays `running` and says so. */
  retained?: string;
}

function optionalIs<T>(
  value: unknown,
  predicate: (candidate: unknown) => candidate is T,
): boolean {
  return value === undefined || predicate(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

export function ledgerDriverFromEnv(
  env: Record<string, string | undefined> = process.env,
): LedgerDriverEnv | null {
  const raw = env[LEDGER_DRIVER_ENV] ?? "";
  if (raw === "") return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (
      isRecord(v) &&
      typeof v.actor === "string" &&
      typeof v.clone === "string" &&
      isNullableString(v.login) &&
      isNullableNumber(v.floor) &&
      (v.claim === null || isRecord(v.claim)) &&
      optionalIs(v.stopped, isNullableNumber) &&
      optionalIs(
        v.started,
        (value): value is string => typeof value === "string",
      ) &&
      optionalIs(
        v.recovering,
        (value): value is boolean => typeof value === "boolean",
      ) &&
      optionalIs(
        v.pending,
        (value): value is boolean => typeof value === "boolean",
      ) &&
      optionalIs(
        v.watchingConvergedCi,
        (value): value is boolean => typeof value === "boolean",
      ) &&
      optionalIs(
        v.beats,
        (value): value is boolean => typeof value === "boolean",
      ) &&
      optionalIs(
        v.retained,
        (value): value is string => typeof value === "string",
      )
    )
      return v as unknown as LedgerDriverEnv;
  } catch {
    // An unreadable variable is no driver: the ledger is left alone.
  }
  return null;
}

/** Why the acquisition made at `started` is not shown to hold PR `pr`'s drive lock, `''` when it holds it; `unread` when the lock itself could not be read. */
function prLockLost(
  stateDir: string,
  pr: string,
  started: string,
): { why: string; unread: boolean } {
  try {
    return inspectLock(stateDir, prLockName(pr))?.diag?.started === started
      ? { why: "", unread: false }
      : {
          why: `the driver this process writes for (acquired ${started}) no longer holds PR #${pr}'s lock`,
          unread: false,
        };
  } catch (err) {
    return {
      why: `PR #${pr}'s drive lock could not be read (${failureText(err)})`,
      unread: true,
    };
  }
}

/** Why `driver` may not write over `snapshot`; `''` when it may. */
function writeRefused(
  snapshot: LedgerSnapshot,
  driver: LedgerDriverEnv,
  allowStopped: boolean,
): string {
  if (driver.recovering === true) {
    const found = ledgerOfStoppedDriver(
      snapshot,
      {
        actor: driver.actor,
        clone: driver.clone,
        started: driver.started ?? "",
      },
      allowStopped || driver.pending === true,
    );
    if ("why" in found)
      return `the ledger is not the stopped driver's: ${found.why}`;
  }
  // With no position yet nothing is newer than this driver: the round
  // boundary sets the position before this driver writes again.
  const claim = newerClaim(
    snapshot.claims,
    driver.floor ?? Number.POSITIVE_INFINITY,
    driver.clone,
    driver.claim,
  );
  return claim === null
    ? ""
    : `a newer takeover claim (comment ${claim.id}) from another clone is on the pull request`;
}

/**
 * `drive-state.ts handoff`'s exit when a driver's ledger write was attempted
 * and did not land (the forge failed, the body did not fit, another writer
 * replaced it): the handoff file is written, the ledger is not. A write the
 * guards refuse (no driver, a lost acquisition, a newer claim, a ledger that
 * is not the stopped driver's) is not this: there is nothing left to write.
 */
export const LEDGER_NOT_WRITTEN_EXIT = 75;

/** What `mirrorLedger` did. */
export type MirrorOutcome = "written" | "refused" | "failed";

/**
 * `drive-state.ts handoff`'s exit when its guards refused the ledger write,
 * for a caller that set `HANDOFF_TELLS_REFUSED` to `1`: it must not act as
 * if the ledger were its own (the drive's state label follows only a ledger
 * it wrote). Any other caller sees `0` for a refusal, as for a write.
 */
export const LEDGER_REFUSED_EXIT = 76;
export const HANDOFF_TELLS_REFUSED = "DRIVE_PR_HANDOFF_TELLS_REFUSED";
export const HANDOFF_REPORT_LIMIT = "DRIVE_PR_HANDOFF_REPORT_LIMIT";
const LIMIT_RECEIPT = "jig handoff rate limit ";

/** The refusal the handoff subprocess reported on its last output line. */
export function handoffLimit(stdout: string): ForgeLimit | null {
  const receipt = stdout.trimEnd();
  if (!receipt.startsWith(LIMIT_RECEIPT)) return null;
  try {
    const value: unknown = JSON.parse(receipt.slice(LIMIT_RECEIPT.length));
    return isRecord(value) ? reportedLimit(value) : null;
  } catch (error) {
    swallow(error, "the handoff's rate-limit receipt was malformed");
    return null;
  }
}

/** `handoff`'s exit for what the ledger write did. */
export function handoffExit(
  outcome: MirrorOutcome,
  env: Record<string, string | undefined> = process.env,
): number {
  if (outcome === "failed") return LEDGER_NOT_WRITTEN_EXIT;
  return outcome === "refused" && env[HANDOFF_TELLS_REFUSED] === "1"
    ? LEDGER_REFUSED_EXIT
    : 0;
}

/** Rewrite the handoff file and publish the driver's ledger, with a receipt when asked. */
export async function handoff(
  pr: string,
  store: StateStore,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  // To its end even once shutdown begins: cut off, it would hold the state
  // lock the driver's stop is recorded under.
  await duringShutdown(() =>
    store.locked(async () => {
      const out = await renderHandoff(pr, store.read().state);
      if (env[HANDOFF_REPORT_LIMIT] !== "1") writeCliStdout(`${out}\n`);
    }),
  );
  return handoffExit(await mirrorLedger(pr, store, env), env);
}

/**
 * Why the driver this process writes for may not write as it now; an empty
 * reason when it may. A child that outlived its driver keeps the driver's variable: only
 * the acquisition it names, still holding the PR's lock, writes as that
 * driver. A stop recovery writes for a driver that is gone, under its own
 * guard.
 */
function acquisitionLost(
  stateDir: string,
  pr: string,
  driver: LedgerDriverEnv,
): { why: string; unread: boolean } {
  return driver.recovering === true || driver.started === undefined
    ? { why: "", unread: false }
    : prLockLost(stateDir, pr, driver.started);
}

/** Why a driver's running ledger may not replace its own stopped one, `''` when it does not: a write queued behind the stop would undo it. */
function endedRun(snapshot: LedgerSnapshot, driver: LedgerDriverEnv): string {
  return driver.stopped === undefined &&
    driver.started !== undefined &&
    ownLedger(snapshot, driver)?.driver.state === "stopped"
    ? "the ledger says this driver stopped"
    : "";
}

/**
 * Why a build from `snapshot` may not be written, `''` when it may: the
 * acquisition, checked again on every build, then this run's own stop, the
 * claims and the stop guard. Reports the untrusted markers the snapshot ignored.
 */
function buildRefused(
  snapshot: LedgerSnapshot,
  driver: LedgerDriverEnv,
  stateDir: string,
  pr: string,
): string {
  if (snapshot.untrusted.length > 0)
    printCliErr(
      `ledger: ignored ${snapshot.untrusted.length} comment(s) carrying a drive marker from an untrusted author (ids ${snapshot.untrusted.map((c) => c.id).join(", ")}).`,
    );
  return (
    acquisitionLost(stateDir, pr, driver).why ||
    endedRun(snapshot, driver) ||
    writeRefused(
      snapshot,
      driver,
      personStopFor(stateDir, pr, driver.started).personStop !== undefined,
    )
  );
}

/**
 * Mirror this clone's state into the ledger, when a driver is running.
 * Best-effort: a forge failure is reported, never turned into a failure of
 * the state change that already landed. A newer takeover claim from another
 * clone stops the write, so a driver that has been taken over never
 * overwrites its successor's ledger; the acquisition is checked again on
 * every build, so a driver that lost its lock during the reads never writes.
 */
export async function mirrorLedger(
  pr: string,
  store: StateStore,
  env: Record<string, string | undefined> = process.env,
): Promise<MirrorOutcome> {
  if (ledgerDriverFromEnv(env) === null) return "refused";
  const mirror = async (): Promise<MirrorOutcome> => {
    try {
      return await withLedgerWriteLock(store.stateDir, pr, () =>
        mirrorUnlocked(pr, store, env),
      );
    } catch (error) {
      // Another local ledger write, a beat among them, outlasted the wait,
      // which said so: the state change it follows has landed all the same.
      if (error instanceof LockAcquireTimeoutError) return "failed";
      throw error;
    }
  };
  if (env[HANDOFF_REPORT_LIMIT] !== "1") return mirror();
  const { value, limit } = await fenceOnForgeLimit(mirror);
  if (limit !== null)
    writeCliStdout(
      `${LIMIT_RECEIPT}${JSON.stringify({ rateLimit: reportLimit(limit) })}\n`,
    );
  return value;
}

/** What one beat did to the ledger. `displaced`: another clone's newer claim took the drive over; `unpublished`: the ledger does not name this acquisition yet; `lost`: this acquisition no longer writes it; `failed`: it may, and the beat did not land. */
export interface HeartbeatRefresh {
  kind: "written" | "displaced" | "unpublished" | "lost" | "failed";
  why: string;
}

/** The ledger on the pull request when this very run of `driver` wrote it. */
function ownLedger(
  snapshot: LedgerSnapshot,
  driver: LedgerDriverEnv,
): Ledger | null {
  const parsed = snapshot.canonical?.parsed;
  if (parsed?.kind !== "ledger") return null;
  const { clone, actor, started } = parsed.ledger.driver;
  return clone === driver.clone &&
    actor === driver.actor &&
    started === driver.started
    ? parsed.ledger
    : null;
}

/**
 * `driver` as its ledger already describes it: a driver that ended and kept
 * its locks stays so through every later write for that run. Its surviving
 * pass still writes (a park, a handoff) with the variable it was started with,
 * which would otherwise declare the beat of a driver that beats no more.
 */
function asRetained(
  snapshot: LedgerSnapshot,
  driver: LedgerDriverEnv,
): LedgerDriverEnv {
  if (driver.stopped !== undefined || driver.retained !== undefined)
    return driver;
  const ledger = ownLedger(snapshot, driver);
  const retained = ledger === null ? null : retainedReason(ledger.driver);
  return retained === null ? driver : { ...driver, retained };
}

/**
 * Renew only the heartbeat of the running ledger this driver wrote, under the
 * lock every local ledger write takes. The rest of the ledger is the one on
 * the pull request: a beat in the middle of a pass publishes none of the
 * state that pass is still writing, and advances no generation.
 */
export async function refreshHeartbeat(
  pr: string,
  stateDir: string,
  driver: LedgerDriverEnv,
): Promise<HeartbeatRefresh> {
  let refused: HeartbeatRefresh | null = null;
  const refuse = (
    kind: Exclude<HeartbeatRefresh["kind"], "written">,
    why: string,
  ): string => {
    refused = { kind, why };
    return why;
  };
  const result = await withLedgerWriteLock(stateDir, pr, () =>
    writeLedger(pr, driver.login, (snapshot) => {
      refused = null;
      const lost = acquisitionLost(stateDir, pr, driver);
      if (lost.why !== "")
        return refuse(lost.unread ? "failed" : "lost", lost.why);
      const newer = writeRefused(snapshot, driver, false);
      if (newer !== "") return refuse("displaced", newer);
      const ledger = ownLedger(snapshot, driver);
      if (ledger === null)
        return refuse(
          "unpublished",
          "the ledger does not name this driver yet",
        );
      if (ledger.driver.state !== "running")
        return refuse("lost", "the ledger says this driver stopped");
      if (retainedReason(ledger.driver) !== null)
        return refuse("lost", "the ledger says this driver kept its locks");
      return {
        ...ledger,
        driver: {
          ...ledger.driver,
          ...personStopFor(stateDir, pr, driver.started),
          heartbeat: currentIso(),
          beatSeconds: LEDGER_BEAT_SECONDS,
        },
      };
    }),
  );
  if (refused !== null) return refused;
  return result.kind === "written"
    ? { kind: "written", why: "" }
    : { kind: "failed", why: result.reason };
}

async function mirrorUnlocked(
  pr: string,
  store: StateStore,
  env: Record<string, string | undefined> = process.env,
): Promise<MirrorOutcome> {
  const driver = ledgerDriverFromEnv(env);
  if (driver === null) return "refused";
  const lost = acquisitionLost(store.stateDir, pr, driver);
  if (lost.why !== "") {
    printCliErr(`ledger: not written — ${lost.why}.`);
    return "refused";
  }
  const handoff = await handoffPath(pr);
  const result = await writeLedger(pr, driver.login, (snapshot) => {
    const refused = buildRefused(snapshot, driver, store.stateDir, pr);
    if (refused !== "") return refused;
    // Read on every attempt, the notes with the state: a write rebuilt after
    // another writer moved the ledger carries what that writer published,
    // not an older read.
    const { state } = store.read();
    const narrative = narrativeOf(handoff);
    const watching =
      driver.watchingConvergedCi === true && driver.stopped === undefined;
    const existingVersion =
      snapshot.canonical?.parsed?.kind === "ledger"
        ? snapshot.canonical.parsed.ledger.ledgerVersion
        : undefined;
    const ledger = ledgerFromState(
      watching ? { ...state, phase: CONVERGED_CI_PHASE } : state,
      {
        generation:
          Math.max(snapshot.maxGeneration, state.ledgerGeneration ?? 0) + 1,
        driver: ledgerDriverRecord(
          asRetained(snapshot, driver),
          store.stateDir,
          pr,
        ),
        narrative,
        claims: effectiveClaims(
          driver.claim === null ||
            snapshot.claims.some((c) => c.id === driver.claim?.id)
            ? snapshot.claims
            : [...snapshot.claims, driver.claim],
        ).map((c) => ({
          id: c.id,
          clone: c.claim.clone,
          generation: c.claim.generation,
        })),
      },
    );
    // Preserve an existing reader-compatible version. Rendering applies the
    // version choice (`writtenVersion`), which raises it only for an operator
    // stop (v2) or a managed recipient (v4), whichever path writes the ledger.
    return existingVersion === undefined
      ? ledger
      : { ...ledger, ledgerVersion: existingVersion };
  });
  if (result.kind !== "written") {
    printCliErr(`ledger: not written — ${result.reason}.`);
    return result.kind === "skipped" ? "refused" : "failed";
  }
  const notes = [
    result.cut.length > 0 ? `cut: ${result.cut.join(", ")}` : "",
    result.deleted.length > 0
      ? `deleted this login's duplicate(s) ${result.deleted.join(", ")}`
      : "",
  ].filter((n) => n !== "");
  printCliErr(
    `ledger: generation ${result.generation} written to comment ${result.id}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}.`,
  );
  await store.update((s) =>
    (s.ledgerGeneration ?? 0) >= result.generation
      ? s
      : { ...s, ledgerGeneration: result.generation },
  );
  return "written";
}

/**
 * Install the ledger's narrative under the handoff file's marker, returning
 * why it could not be, or null. The file is regenerated first, which writes
 * the marker whatever the file held; a failure to render or install stops the
 * seed before its generation advances.
 */
async function installLedgerNotes(
  store: StateStore,
  s: DriveState,
  ledger: Ledger,
): Promise<string | null> {
  try {
    await store.renderHandoff(s, { rethrow: true });
    return (await installNarrative(String(ledger.pr), ledger.narrative))
      ? null
      : "the handoff file has no narrative marker";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * `drive-state.ts seed-ledger <PR>`: the ledger comment's body on standard
 * input, laid over this clone's state when it is newer than the generation
 * the state was last written or seeded at. Prints what it did.
 */
export async function seedLedgerCommand(
  store: StateStore,
  body: string,
): Promise<number> {
  const parsed = parseLedger(body);
  if (parsed === null || parsed.kind === "malformed")
    return fail(
      2,
      `seed-ledger: standard input is not a drive ledger${parsed === null ? "" : ` (${parsed.reason})`}`,
    );
  if (parsed.kind === "unknown-version")
    return fail(
      2,
      `seed-ledger: ledgerVersion ${String(parsed.version)} is not a version this drive reads`,
    );
  const ledger = parsed.ledger;
  // One hold of the state lock covers the generation check, the notes and
  // the state, so concurrent seeds land in generation order. The last
  // driver's notes travel with its state, or the next write here would
  // replace them on the pull request with this clone's older ones; they are
  // installed before the generation advances, so a seed that stops between
  // the two is retried in full rather than read as current.
  const result = await store.locked(async () => {
    const { state: s } = store.read();
    if ((s.ledgerGeneration ?? 0) >= ledger.generation)
      return {
        outcome: `current: this clone's state is at generation ${s.ledgerGeneration ?? 0}`,
      };
    const seeded = seedFromLedger(s, ledger);
    if ("error" in seeded) return { invalid: seeded.error };
    const notesFailure = await installLedgerNotes(store, s, ledger);
    if (notesFailure !== null)
      return {
        invalid: `the last driver's notes could not be installed (${notesFailure}); nothing was seeded`,
      };
    store.write(seeded.state);
    await store.renderHandoff(seeded.state);
    return {
      outcome: `seeded from generation ${ledger.generation}: round ${ledger.round}, ${seeded.state.parked.length} parked, ${seeded.state.held.length} held${seeded.dropped.length > 0 ? `; held without an outcome, triaged afresh: ${seeded.dropped.join(", ")}` : ""}`,
    };
  });
  if ("invalid" in result) return fail(1, `seed-ledger: ${result.invalid}`);
  writeCliStdout(`${result.outcome}\n`);
  return 0;
}

export { cloneId, hostLabel } from "./clone-id.ts";

/**
 * `drive-state.ts reset`'s removal of the state, keeping the ledger
 * generation the state had reached: without it, the next arm would read the
 * ledger as newer than the fresh state and seed back everything the reset
 * forgot. The ledger's next write then carries the reset state. A state too
 * damaged to read a generation from is removed outright.
 */
export function removeStateKeepingLedgerGeneration(
  store: StateStore,
  pr: number,
): void {
  let generation = 0;
  try {
    const raw: unknown = JSON.parse(store.stored() ?? "null");
    if (isRecord(raw) && typeof raw.ledgerGeneration === "number")
      generation = raw.ledgerGeneration;
  } catch (err) {
    swallow(err, "the state being reset holds no ledger generation");
  }
  store.remove();
  if (Number.isInteger(generation) && generation > 0)
    store.write({ ...freshState(pr), ledgerGeneration: generation });
}
