/**
 * The drive ledger, as the driver uses it: seeding this clone's state from
 * the pull request, refusing to drive beside another clone's live driver,
 * taking a drive over from another clone by an append-only claim, standing
 * down when another clone's claim beats this driver's own. Its last word,
 * when the driver stops, is `ledger-settlement.ts`'s, and the heartbeat's
 * renewal between whole writes `ledger-beat.ts`'s.
 *
 * Across clones no process can be stopped and no lock is shared, so the
 * ledger arbitrates. Its driver heartbeat is the time of its last write or
 * beat; one older than the lease window its ledger's beat gives it
 * (`../ledger-window.ts`), or a driver this host shows gone, is what admits
 * a takeover from another clone. A driver that does not continue its own
 * clone's ledger (a takeover, a pull request with no ledger yet, another
 * clone's stopped one, or its own ledger with another clone's claim in force
 * past the position it records) posts a claim naming the ledger generation
 * it read, a claim of the shared forge-claims module
 * (`shared/records/forge-claims.ts`), which reads it back and decides it by
 * that module's one rule: of the claims on one generation the earliest
 * comment id wins and every later claimant stands down, at once when it sees
 * the earlier claim and at its next check when a lagging read hid it. A
 * read-back that never lists the driver's own claim refuses the drive, as an
 * unreadable one does. A claim whose owner never wrote the ledger past its
 * generation lapses after that window too, and a retry from the same clone
 * drives by that clone's earlier claim. Every driver
 * reads the claims at each beat, each round boundary and before each pass, and exits
 * `TAKEN_OVER` when one in force from another clone is newer than its own
 * position. The arbitration holds only once every driver of a pull request
 * runs a version that reads the ledger: an older driver neither reads a
 * claim nor writes a heartbeat.
 *
 * Nothing that identifies an account is posted: no account hash in the
 * ledger or a claim, and email-shaped text and account identifiers redacted
 * from the narrative, the parked reasons and the held answers (`ledger.ts`).
 *
 * `$DRIVE_PR_LEDGER=off` runs a drive without the ledger, as a dry run does.
 * A forge that cannot be read at arm refuses the drive: whether another
 * clone drives the pull request is unknown.
 */
import { hostname } from "node:os";
import { outboundFailure } from "../../../../../../../plugin/shared/outbound/failure.ts";
import {
  fencedForgeLimit,
  noteForgeAnswer,
} from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import {
  ExitError,
  fail,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { writeDriverRecord } from "../ledger-stop.ts";
import { beatWindowMs } from "../ledger-window.ts";
import { resolveStateDir } from "../state/store.ts";
import { STALL_THRESHOLD_MIN_DEFAULT, stallThresholdMs } from "../doctor.ts";
import { helperTimeoutSeconds } from "../../../../../../../plugin/shared/drive/proc.ts";
import { resolveActor } from "../state/actor.ts";
import { readBack } from "../../../../shared/records/forge-claims.ts";
import {
  type ClaimComment,
  type Ledger,
  type LedgerSnapshot,
  TAKEOVER_CLAIM,
  claimComment,
  claimFloor,
  claimRule,
  effectiveClaims,
  heldFromLedger,
  newerClaim,
  takeoverKey,
} from "../state/ledger.ts";
import {
  postClaim,
  readLedgerSnapshot,
  resolveLogin,
} from "../state/ledger-forge.ts";
import {
  HANDOFF_REPORT_LIMIT,
  HANDOFF_TELLS_REFUSED,
  LEDGER_DRIVER_ENV,
  type LedgerDriverEnv,
  cloneId,
  ledgerDriverFromEnv,
  handoffLimit,
} from "../state/ledger-mirror.ts";
import { DRIVE_HELD_ELSEWHERE_EXIT } from "../state/lease.ts";
import type { DriveState } from "../state/schema.ts";
import { runDriveState } from "../state/client.ts";
import { type DriveLabelWrite, labelDrive } from "./state-labels.ts";
import type { Ownership } from "./converged-ci.ts";
import { refuseDamaged, refuseUnwitnessedClone } from "./ledger-admission.ts";
import { driverPresence } from "./host-presence.ts";
import { afterHandoff } from "./ledger-handoff.ts";

import { readDriveState } from "./rearm.ts";
import { SINGLE_INSTANCE_LOCK_EXIT, TAKEN_OVER_EXIT } from "./settings.ts";
import type { TakeoverPlan } from "./takeover.ts";
import { standDownOnNewerClaim } from "./takeover-check.ts";
import {
  currentIso,
  currentMs,
  isoFromMs,
  parseMs,
} from "../../../../../../../plugin/shared/time.ts";
import { LEDGER_BEAT_SECONDS } from "../../../../../../../plugin/shared/liveness.ts";

/** Who this driver is, as the ledger names it. */
export interface LedgerIdentity {
  actor: string;
  clone: string;
  login: string | null;
  /** This driver's lock acquisition time. */
  started: string;
}

/**
 * Who this driver is for the ledger; `null` when the drive runs without it
 * (a dry run, or `$DRIVE_PR_LEDGER=off`).
 */
export async function ledgerIdentity(
  dryRun: boolean,
  stateDir: string,
  started: string,
): Promise<LedgerIdentity | null> {
  if (dryRun || (process.env.DRIVE_PR_LEDGER ?? "") === "off") return null;
  return {
    actor: await resolveActor(),
    clone: cloneId(stateDir),
    login: await resolveLogin(),
    started,
  };
}

function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

/** The canonical ledger when it is one this version reads. */
function readableLedger(snapshot: LedgerSnapshot): Ledger | null {
  const parsed = snapshot.canonical?.parsed;
  return parsed?.kind === "ledger" ? parsed.ledger : null;
}

/** A ledger naming a running driver in another clone. */
function otherCloneDriving(l: Ledger | null, id: LedgerIdentity): boolean {
  return (
    l !== null && l.driver.clone !== id.clone && l.driver.state === "running"
  );
}

function report(snapshot: LedgerSnapshot): void {
  for (const c of snapshot.untrusted)
    console.error(
      `ledger: ignoring comment ${c.id} by ${c.login || "an unknown author"} (association ${c.association || "none"}): it carries a drive marker, but its author is neither this drive's login nor a verified repository writer.`,
    );
  for (const c of snapshot.malformed)
    console.error(
      `ledger: ignoring comment ${c.id}: it opens with the ledger marker but holds no ledger this drive can read; it is left as it is.`,
    );
}

/**
 * What the drive ledger says of `--take-over` when no driver of this clone
 * holds the drive's lock: a takeover of another clone's driver, admitted;
 * this clone's own driver still named `running`, in this working tree or
 * another (it released its locks as it ended, without writing its stop);
 * or no running driver at all.
 */
export type LedgerTakeover =
  | { kind: "cross-clone"; plan: TakeoverPlan }
  | { kind: "this-tree" | "other-tree"; actor: string }
  | { kind: "none" };

/**
 * The ledger's half of `--take-over`, decided before any lock is taken when
 * no driver of this clone holds the drive (`LedgerTakeover`).
 */
export async function ledgerTakeover(
  pr: string,
  id: LedgerIdentity,
): Promise<LedgerTakeover> {
  const snapshot = await readLedgerSnapshot(pr, id.login);
  if (typeof snapshot === "string")
    return fail(
      1,
      `drive.ts --take-over: PR #${pr}'s drive ledger: ${snapshot}; refusing to take over blind.`,
    );
  const ledger = readLedger(pr, snapshot);
  refuseUnwitnessedClone(pr, ledger, id.clone);
  if (ledger === null || ledger.driver.state !== "running")
    return { kind: "none" };
  if (!otherCloneDriving(ledger, id))
    return {
      kind: ledger.driver.actor === id.actor ? "this-tree" : "other-tree",
      actor: ledger.driver.actor,
    };
  const standing = await otherDriver(pr, ledger);
  if (!standing.over)
    return fail(
      SINGLE_INSTANCE_LOCK_EXIT,
      `drive.ts --take-over: refusing to take over PR #${pr}: the drive ledger names a driver in another clone (${ledger.driver.actor}) ${standing.why}.`,
      `Do not drive beside a driver that is making progress. It may also have died: if it writes nothing more, a takeover is admitted ${standing.from}.`,
    );
  console.error(
    `drive.ts --take-over: PR #${pr}'s ledger names a driver in another clone (${ledger.driver.actor}) ${standing.why}; claiming the drive.`,
  );
  return {
    kind: "cross-clone",
    plan: {
      verdict: standing.gone ? "DEAD" : "STALE",
      fromActor: ledger.driver.actor,
      fromAccount: null,
      holderStarted: null,
      held: heldFromLedger(ledger.held).held,
      crossClone: true,
    },
  };
}

/** Whether another clone's running driver counts as over, and the words a refusal or a takeover gives. */
type OtherDriver = {
  /** Its run ended, or its heartbeat is past its lease window: a takeover is admitted. */
  over: boolean;
  /** This host shows its run ended, so its ledger reads as stopped. */
  gone: boolean;
  why: string;
  /** When a takeover is admitted if it writes nothing more. */
  from: string;
};

/**
 * Whether the running driver `ledger` names in another clone is over: this
 * host shows its run ended, or its heartbeat is past the window its ledger's
 * beat gives it (`../ledger-window.ts`). A driver this host shows alive has
 * the long window: its beats are not landing, and it is not dead.
 */
async function otherDriver(pr: string, ledger: Ledger): Promise<OtherDriver> {
  const { driver } = ledger;
  const now = currentMs();
  const age = now - parseMs(driver.heartbeat);
  const beat = `whose heartbeat is ${minutes(age)} minute(s) old`;
  const presence = await driverPresence(Number(pr), ledger);
  if (presence.gone)
    return {
      over: true,
      gone: true,
      why: `${beat}, and this host shows its run ended: ${presence.why}`,
      from: "now",
    };
  const window =
    presence.alive === true || presence.retained === true
      ? stallThresholdMs()
      : beatWindowMs(driver.beatSeconds);
  const from = `from ${isoFromMs(parseMs(driver.heartbeat) + window)}`;
  const over = age > window;
  return {
    over,
    gone: false,
    why: `${beat}, ${over ? "past" : "within"} its ${minutes(window)}-minute lease window (${presence.why})`,
    from: over ? "now" : from,
  };
}

/**
 * Post this clone's claim and read the claims back through the forge-claims
 * module: the claim when it is the earliest on its generation, `null` when a
 * rival's came first. A read-back that fails, or that never lists the claim,
 * refuses the takeover: it cannot tell a won claim from a lost one.
 */
export async function claimDrive(
  pr: string,
  id: LedgerIdentity,
  generation: number,
): Promise<ClaimComment | null> {
  const claim = {
    actor: id.actor,
    clone: id.clone,
    generation,
    at: currentIso(),
    beatSeconds: LEDGER_BEAT_SECONDS,
  };
  const own = await postClaim(pr, claim);
  if (typeof own === "string")
    return fail(
      1,
      `drive.ts: could not post the drive claim on PR #${pr} (${own}); not starting the drive.`,
    );
  const back = await readBack(
    { repo: "{owner}/{repo}", number: Number(pr) },
    TAKEOVER_CLAIM,
    {
      id: own.id,
      key: takeoverKey(generation),
      generation,
      createdAt: own.createdAt,
      payload: { beatSeconds: claim.beatSeconds },
    },
    { self: id.login, rule: claimRule() },
  );
  const won = back.ok ? back.value.winner : null;
  if (won === null)
    return fail(
      1,
      `drive.ts: posted claim ${own.id} on PR #${pr}, but ${back.ok ? back.value.reason : back.failure.reason}, so whether an earlier claim beat it is unknown; not starting the drive.`,
      "The claim stays on the pull request, and a re-arm from this clone drives by it once the comments read.",
    );
  const winner = claimComment(won);
  if (winner.claim.clone !== id.clone) {
    console.error(
      `drive.ts: standing down. Claim ${winner.id} from another clone (${winner.claim.actor}) was posted before this one (${own.id}) on the same ledger generation ${generation}, so that clone drives PR #${pr}.`,
    );
    return null;
  }
  // An earlier claim of this clone's own that never reached a ledger write
  // (a refused or failed arm) is this clone's still: the retry drives by it.
  console.error(
    `ledger: claimed PR #${pr}'s drive (comment ${winner.id}, ledger generation ${generation}).`,
  );
  return winner;
}

/**
 * Seed this clone's state from a ledger newer than it. A refusal from the
 * state store keeps its exit (`13` when another working tree holds the PR,
 * `11` for a session lease); any other failure is `1`.
 */
async function seed(pr: string, ledger: Ledger, body: string): Promise<void> {
  const local = await readDriveState(pr);
  if ((local?.ledgerGeneration ?? 0) >= ledger.generation) return;
  const res = await runDriveState(["seed-ledger", pr], {
    stdin: body,
    stderr: "inherit",
    timeoutSec: helperTimeoutSeconds(),
  });
  if (res.code === 0) {
    console.error(`ledger: ${res.stdout.trim()}.`);
    return;
  }
  console.error(
    `ledger: could not seed this clone's state from the ledger (drive-state.ts seed-ledger exited ${res.code}).`,
  );
  const passed = [DRIVE_HELD_ELSEWHERE_EXIT, SINGLE_INSTANCE_LOCK_EXIT];
  throw new ExitError(passed.includes(res.code) ? res.code : 1);
}

/**
 * Once this driver holds its locks and before it picks the drive up: report
 * ignored markers, refuse a ledger version this code does not read, refuse
 * to drive beside another clone's running driver, claim a cross-clone
 * takeover, seed this clone's state from a newer ledger, and publish this
 * driver for the ledger's writers. Returns the state to pick the drive up
 * from (`state`, or the seeded one); a refusal throws its exit.
 */
export async function armLedger(
  pr: string,
  id: LedgerIdentity | null,
  plan: TakeoverPlan | null,
  state: DriveState,
  takeOverCommand: string,
): Promise<DriveState> {
  if (id === null) return state;
  const crossClone = plan?.crossClone === true;
  const snapshot = await readLedgerSnapshot(pr, id.login);
  // Unread, the ledger cannot say whether another clone drives: no driver
  // is admitted on that silence.
  if (typeof snapshot === "string")
    return fail(
      1,
      `drive.ts: PR #${pr}'s drive ledger: ${snapshot}; not starting the drive, since whether another clone drives it is unknown.`,
      "Re-arm once the pull request's comments read, or set DRIVE_PR_LEDGER=off to drive without the ledger.",
    );
  const ledger = readLedger(pr, snapshot);
  refuseDamaged(pr, ledger, snapshot);
  refuseUnwitnessedClone(pr, ledger, id.clone);
  const refusal = await refuseBesideAnotherClone(
    pr,
    ledger,
    id,
    crossClone ? null : takeOverCommand,
  );
  if (refusal !== null) throw new ExitError(refusal);
  // This clone's own ledger is guarded by this clone's locks, and continues
  // from the position it records. Any other start (no ledger yet, another
  // clone's stopped one, a takeover, or another clone's claim past that
  // position, posted while this clone was away) is arbitrated by a claim, so
  // two clones arming together do not both drive.
  const continued =
    crossClone || ledger === null || ledger.driver.clone !== id.clone
      ? null
      : continuation(snapshot, ledger, id);
  let floor: number;
  let own: ClaimComment | null;
  if (continued === null) {
    own = await claimDrive(pr, id, ledger?.generation ?? 0);
    if (own === null) throw new ExitError(TAKEN_OVER_EXIT);
    floor = own.id;
  } else ({ floor, own } = continued);
  if (ledger !== null && snapshot.canonical !== null)
    state = await seeded(pr, ledger, snapshot.canonical.comment.body);
  publish(id, floor, own);
  // What a stop by signal leaves for `drives.ts` to recover from.
  const worktree = process.env.DRIVE_PR_WORKTREE ?? "";
  if (worktree !== "")
    writeDriverRecord(await resolveStateDir(), pr, {
      worktree,
      started: id.started,
      pid: process.pid,
      host: hostname(),
    });
  return state;
}

/**
 * The state to pick the drive up from once `ledger` is seeded; a state that
 * cannot be read back refuses, as one unread under the locks does.
 */
async function seeded(
  pr: string,
  ledger: Ledger,
  body: string,
): Promise<DriveState> {
  await seed(pr, ledger, body);
  return (
    (await readDriveState(pr)) ??
    fail(
      1,
      `drive.ts: cannot read PR #${pr}'s drive state after seeding it from the ledger; refusing to pick the drive up without it`,
    )
  );
}

/**
 * The position this clone's own ledger continues from: the one it records,
 * with the claim that position names when it is this clone's own. `null`
 * when another clone's claim in force is past it, or the ledger records no
 * position to measure one against: that start is arbitrated by a claim.
 */
function continuation(
  snapshot: LedgerSnapshot,
  ledger: Ledger,
  id: LedgerIdentity,
): { floor: number; own: ClaimComment | null } | null {
  const position = ledger.driver.position;
  if (position === undefined)
    return effectiveClaims(snapshot.claims).some(
      (c) => c.claim.clone !== id.clone,
    )
      ? null
      : { floor: claimFloor(snapshot.claims), own: null };
  const own =
    snapshot.claims.find(
      (c) => c.id === position && c.claim.clone === id.clone,
    ) ?? null;
  const rival = newerClaim(snapshot.claims, position, id.clone, own);
  if (rival === null) return { floor: position, own };
  console.error(
    `ledger: another clone's claim (comment ${rival.id}, ${rival.claim.actor}) is past this clone's recorded position ${position}; arbitrating the drive by a claim.`,
  );
  return null;
}

/** Report what is ignored, and refuse a version this code does not read. */
function readLedger(pr: string, snapshot: LedgerSnapshot): Ledger | null {
  report(snapshot);
  const parsed = snapshot.canonical?.parsed;
  if (parsed?.kind === "unknown-version")
    return fail(
      1,
      `drive.ts: PR #${pr}'s drive ledger (comment ${snapshot.canonical?.comment.id}) is ledgerVersion ${String(parsed.version)}, which this version of drive-pr does not read. Update the plugin and re-arm.`,
    );
  return readableLedger(snapshot);
}

/**
 * The exit for a drive beside another clone's running driver: a plain arm
 * (`takeOverCommand` set, printed once a takeover is admitted) refused with
 * `13`, a takeover whose holder has written again since its admission
 * refused with `11`; `null` drives on. A plain arm goes on past a driver this
 * host shows gone, as past a stopped ledger: the claim that follows arbitrates
 * it.
 */
async function refuseBesideAnotherClone(
  pr: string,
  ledger: Ledger | null,
  id: LedgerIdentity,
  takeOverCommand: string | null,
): Promise<number | null> {
  if (ledger === null || !otherCloneDriving(ledger, id)) {
    if (takeOverCommand !== null) return null;
    return fail(
      SINGLE_INSTANCE_LOCK_EXIT,
      `drive.ts --take-over: PR #${pr}'s ledger no longer names a running driver in another clone; re-arm without --take-over.`,
    );
  }
  const other = await otherDriver(pr, ledger);
  const named = `(${ledger.driver.actor}) ${other.why}`;
  if (takeOverCommand !== null) {
    if (other.gone) {
      console.error(
        `drive.ts: PR #${pr}'s drive ledger still names a running driver in another clone ${named}; it reads as stopped, so this drive claims it.`,
      );
      return null;
    }
    console.error(
      `drive.ts: PR #${pr} is driven from another clone: its drive ledger names a running driver ${named}.`,
    );
    console.error(
      other.over
        ? `It counts as dead, so a takeover is admitted:\n  ${takeOverCommand}`
        : `Do not drive beside it. It may also have died: if it writes nothing more, a takeover is admitted ${other.from}.`,
    );
    return DRIVE_HELD_ELSEWHERE_EXIT;
  }
  if (!other.over)
    return fail(
      SINGLE_INSTANCE_LOCK_EXIT,
      `drive.ts --take-over: PR #${pr}'s ledger was written again by the other clone's driver ${named}; not taking over.`,
    );
  return null;
}

function publish(
  id: Pick<LedgerDriverEnv, "actor" | "clone" | "login" | "started">,
  floor: number | null,
  claim: ClaimComment | null,
): void {
  const env: LedgerDriverEnv = { ...id, floor, claim, beats: true };
  process.env[LEDGER_DRIVER_ENV] = JSON.stringify(env);
}

/**
 * Write the ledger now (after a takeover, through a wait), through the
 * handoff command: its exit, `0` with no driver to write for. With
 * `tellsRefused`, a write the guards refused exits `LEDGER_REFUSED_EXIT`
 * rather than `0`.
 */
export async function mirrorNow(
  pr: string,
  tellsRefused = false,
  watchingConvergedCi = false,
): Promise<number> {
  const driver = ledgerDriverFromEnv();
  if (driver === null) return 0;
  const res = await runDriveState(["handoff", pr], {
    stderr: "inherit",
    timeoutSec: helperTimeoutSeconds(),
    ...(tellsRefused
      ? {
          env: {
            ...process.env,
            [HANDOFF_TELLS_REFUSED]: "1",
            ...(watchingConvergedCi
              ? {
                  [HANDOFF_REPORT_LIMIT]: "1",
                  [LEDGER_DRIVER_ENV]: JSON.stringify({
                    ...driver,
                    watchingConvergedCi,
                  }),
                }
              : {}),
          },
        }
      : {}),
  });
  const limit = watchingConvergedCi ? handoffLimit(res.stdout) : null;
  if (limit !== null)
    noteForgeAnswer(
      outboundFailure("rate-limited", limit.reason, { until: limit.until }),
    );
  return res.code;
}

/** How soon a renewal whose write did not land is tried again. */
const LEDGER_RETRY_MS = 5 * 60_000;

/**
 * The longest a waiting driver goes between writes of its whole ledger: a
 * quarter of the long window (`STALL_THRESHOLD_MIN_DEFAULT`), which a reader
 * of a release that knows no beat still applies. The heartbeat alone is
 * renewed far more often, by the beat (`ledger-beat.ts`).
 */
export const LEDGER_RENEW_MS = (STALL_THRESHOLD_MIN_DEFAULT * 60_000) / 4;

/**
 * The heartbeat renewal for one wait (a quota sleep, a mailbox pause): its
 * first call writes the ledger, since the wait may begin with a heartbeat
 * already aged by a long pass, and later calls write once `LEDGER_RENEW_MS`
 * has passed since the last, or `LEDGER_RETRY_MS` after a write that did not
 * land. `handoff` exits `0` on a write its guards refused too, so each write,
 * landed or not, is followed by the claims: `TAKEN_OVER_EXIT` when another
 * clone's newer claim beats this driver, which the wait returns; otherwise
 * `null`.
 */
export function ledgerRenewal(
  pr: string,
  onWatchRenewal?: (written: boolean) => void,
): () => Promise<number | null> {
  let dueAt = Number.NEGATIVE_INFINITY;
  return async () => {
    if (performance.now() < dueAt || fencedForgeLimit() !== null) return null;
    const code = await mirrorNow(pr, true, onWatchRenewal !== undefined);
    if (fencedForgeLimit() !== null) return null;
    // A write the guards refused is not a failed one: the ledger is another's, and the claims below say whether to stand down.
    const landed = afterHandoff(code) !== "unwritten";
    if (afterHandoff(code) === "label") {
      if (onWatchRenewal === undefined)
        await labelOwnDrive(pr, { armed: true });
      else onWatchRenewal(true);
    } else if (landed) {
      onWatchRenewal?.(false);
    }
    dueAt = performance.now() + (landed ? LEDGER_RENEW_MS : LEDGER_RETRY_MS);
    if (!landed) {
      console.error(
        `ledger: PR #${pr}'s heartbeat write did not land (drive-state.ts handoff exited ${code}); trying again in ${minutes(LEDGER_RETRY_MS)} minute(s).`,
      );
    }
    return await standDownOnNewerClaim(pr);
  };
}

/** How an initial running-ledger publication ended. */
export type StartupPublication =
  | "no-ledger"
  | "landed"
  | "refused"
  | "unwritten";

/**
 * Publish before a long first status probe, so an operator can stop this
 * acquisition; once the running ledger is out, the pull request's state
 * label follows it before the first round, best effort. A drive with no
 * ledger publishes and labels nothing.
 */
export async function publishStartup(pr: string): Promise<StartupPublication> {
  if (ledgerDriverFromEnv() === null) return "no-ledger";
  const publication = await mirrorNow(pr, true);
  const next = afterHandoff(publication);
  if (next === "label") {
    await labelOwnDrive(pr, { armed: true });
    return "landed";
  }
  // A write the guards refused leaves a ledger that is not this driver's.
  if (next === "refused") return "refused";
  console.error(
    `ledger: initial running-ledger publication failed (exit ${publication}); stop requests remain refused until this acquisition publishes, and round-boundary writes retry it.`,
  );
  return "unwritten";
}

/**
 * Whether this acquisition still drives the pull request: no takeover claim
 * newer than its own is on it. A clone that takes the drive over claims it
 * before it writes the ledger or a label, so a driver that read no such
 * claim just before its label write is not overwriting a successor's.
 * `lost` for a driver that no longer writes the ledger (taken over) or that
 * a newer claim displaced; `unreadable` for a listing that does not read.
 */
export async function ledgerOwnership(pr: string): Promise<Ownership> {
  if (fencedForgeLimit() !== null) return "unreadable";
  const driver = ledgerDriverFromEnv();
  if (driver === null) return "lost";
  // No position among the claims, so none can be newer.
  if (driver.floor === null) return "ours";
  const snapshot = await readLedgerSnapshot(pr, driver.login);
  if (typeof snapshot === "string") {
    console.error(`ledger: PR #${pr}'s ownership did not read: ${snapshot}.`);
    return "unreadable";
  }
  return newerClaim(
    snapshot.claims,
    driver.floor,
    driver.clone,
    driver.claim,
  ) === null
    ? "ours"
    : "lost";
}

/** Whether a write may go ahead: only a proven ownership allows one. */
export async function ledgerIsOurs(pr: string): Promise<boolean> {
  return (await ledgerOwnership(pr)) === "ours";
}

/** The state label for a ledger this driver just wrote, written only while that ledger is still its own. */
async function labelOwnDrive(
  pr: string,
  moment: Parameters<typeof labelDrive>[1],
): Promise<DriveLabelWrite | null> {
  // A drive with no ledger labels nothing.
  if (ledgerDriverFromEnv() === null) return null;
  return await labelDrive(pr, moment, undefined, () => ledgerIsOurs(pr));
}

/** Write the running ledger now and, once it landed, the state label that follows it; what `handoff` exited with. */
export async function publishRunning(pr: string): Promise<number> {
  const code = await mirrorNow(pr, true);
  if (afterHandoff(code) === "label") await labelOwnDrive(pr, { armed: true });
  return code;
}
