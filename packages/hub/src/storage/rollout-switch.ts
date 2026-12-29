// Scope: what an enrolled host does in a rollout: report the packages its
// process measured, and take the one permission for a reserved switch. What the
// next process reports settles the switch, so a lost reply or a crash leaves
// nothing to guess (design/hub-rolling-upgrades.md).
import {
  hostAt,
  packagesOf,
  standsAt,
  testedAt,
  type Transition,
  type TransitionEdge,
  type TransitionStep,
} from "@jig/protocol/rolling-upgrade";
import type {
  HostStanding,
  InstalledPackages,
  SwitchReply,
} from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Queries,
  readQuery,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { readEnrollment } from "./enrollment-records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson } from "./records.ts";
import { refused, revokedAmong, type RolloutTrust } from "./rollout-files.ts";
import { openWork, readFleet } from "./rollout-fleet.ts";
import { isDispatcherWithdrawn } from "./rollout-gate.ts";
import {
  announcedPause,
  holdsHost,
  lastReported,
  pendingHandover,
  readInventory,
  readState,
  readSwitches,
  readTransition,
  recordAudit,
  type RolloutState,
  runningSet,
  settleSwitch,
  type Switch,
  writeState,
} from "./rollout-rows.ts";
import {
  type AskedAt,
  capacityProblem,
  edgeTo,
  type Running,
  standstill,
  underWay,
} from "./rollout.ts";

/** How long an installation may take once it is permitted. */
const PERMISSION_MS = 15 * 60_000;

interface Reporting {
  readonly hostId: string;
  readonly boot: string;
  readonly installed: InstalledPackages;
  /** Dispatcher packages that this Hub's configuration names. */
  readonly compatible: ReadonlySet<string>;
}

/** Whether the dispatcher itself may speak to this Hub at all, as version 1 of
 * the hello asks. A transition adds the packages of its steps. */
function knownDispatcher(
  { installed, compatible }: Pick<Reporting, "installed" | "compatible">,
  transition: Transition | undefined,
): boolean {
  const { dispatcher } = installed;
  return (
    compatible.has(dispatcher) ||
    Boolean(
      transition?.steps.some((step) =>
        [...step.hosts, ...(step.otherHosts ?? [])].some(
          (host) => host.dispatcher === dispatcher,
        ),
      ),
    )
  );
}

type Settled = "switched" | "unchanged" | "unpermitted" | undefined;

/** What this report says about the switch that holds the host. */
function outcomeOf(
  held: Switch,
  steps: readonly TransitionStep[],
  boot: string,
  nowMs: number,
): Settled {
  // Packages change with the process, never under it.
  if (steps.some(({ step }) => step === held.toStep))
    return held.status === "permitted" && held.boot !== boot
      ? "switched"
      : "unpermitted";
  // Until the permission ends, the installation may still be on its way.
  return held.boot !== boot &&
    held.expiresAtMs <= nowMs &&
    steps.some(({ step }) => step === held.fromStep)
    ? "unchanged"
    : undefined;
}

/** The packages of a host as the Hub checked them, for its signed reply. */
const selectionOf = (
  { transitionId, sourceManifestDigest, targetManifestDigest }: Transition,
  { platform: _platform, ...packages }: InstalledPackages,
): HostStanding["selection"] => ({
  transitionId,
  sourceManifestDigest,
  targetManifestDigest,
  packages,
});

/** Keep what this process runs. Whether that is news. */
function keepInventory(
  tx: Queries,
  { hostId, boot, installed }: Reporting,
  nowMs: number,
): boolean {
  const body = canonicalJson(installed);
  const known = readInventory(tx, { hostId, boot });
  if (known && canonicalJson(known.installed) === body) return false;
  tx.run(sql`INSERT INTO rollout_inventory(p,host_id,boot,packages,reported_ms)
    VALUES ('directory',${hostId},${boot},${body},${nowMs})
    ON CONFLICT(p,host_id) DO UPDATE SET boot=excluded.boot,packages=excluded.packages,
      reported_ms=excluded.reported_ms`);
  return true;
}

/** Whether a host that nobody reserved runs other packages than it last said. A
 * permission that the operator gave up may have been used before that. */
function changedAlone(
  tx: Queries,
  { hostId, installed }: Reporting,
  { generation }: RolloutState,
  before: InstalledPackages | undefined,
  steps: readonly TransitionStep[],
): boolean {
  const packages = ({ platform: _, ...rest }: InstalledPackages) =>
    canonicalJson(rest);
  return (
    before !== undefined &&
    packages(before) !== packages(installed) &&
    !readSwitches(tx, { generation }).some(
      (given) =>
        given.hostId === hostId &&
        given.permissionId !== null &&
        given.status === "released" &&
        steps.some(({ step }) => step === given.toStep),
    )
  );
}

const halted = (state: RolloutState, hostId: string): RolloutState => ({
  ...state,
  state: "halted",
  because: `${hostId} changed its packages without a permission`,
});

function settleReported(
  tx: Queries,
  opId: string,
  { hostId, installed }: Reporting,
  { state }: Running,
  held: Switch,
  outcome: NonNullable<Settled>,
  nowMs: number,
) {
  const status = outcome === "unchanged" ? "unchanged" : "switched";
  settleSwitch(tx, held, status, nowMs);
  if (outcome === "unpermitted") writeState(tx, halted(state, hostId));
  const { reservationId, toStep } = held;
  recordAudit(tx, opId, nowMs, {
    action: "settle",
    actor: hostId,
    result: outcome,
    evidence: { reservationId, toStep, installed },
  });
}

/** Where a host stands in the rollout under way, for its signed reply. */
function standingOf(
  { state, transition }: Running,
  installed: InstalledPackages,
  held: Switch | undefined,
): HostStanding {
  const set = runningSet(installed, state.hubDigest);
  return {
    generation: state.generation,
    step: standsAt(transition, set).at(-1)?.step ?? null,
    selection: testedAt(transition, set).length
      ? selectionOf(transition, installed)
      : null,
    reservation: held
      ? {
          reservationId: held.reservationId,
          fromStep: held.fromStep,
          toStep: held.toStep,
          expiresAtMs: held.expiresAtMs,
        }
      : null,
  };
}

/** What a report means for the rollout under way: it settles the switch that
 * holds the host, or shows that the host changed its packages by itself. */
function settleRollout(
  tx: Queries,
  opId: string,
  input: Reporting,
  running: Running,
  before: InstalledPackages | undefined,
  nowMs: number,
) {
  const { hostId, boot, installed } = input;
  const { state, transition } = running;
  const steps = standsAt(transition, runningSet(installed, state.hubDigest));
  const held = readSwitches(tx, "open").find((s) => s.hostId === hostId);
  if (held) {
    const outcome = outcomeOf(held, steps, boot, nowMs);
    if (outcome) settleReported(tx, opId, input, running, held, outcome, nowMs);
    const open = !outcome && holdsHost(held, nowMs) ? held : undefined;
    return { news: outcome !== undefined, open };
  }
  const alone = changedAlone(tx, input, state, before, steps);
  if (alone) {
    writeState(tx, halted(state, hostId));
    recordAudit(tx, opId, nowMs, {
      action: "settle",
      actor: hostId,
      result: "unpermitted",
      evidence: { installed },
    });
  }
  return { news: alone, open: undefined };
}

function report(tx: Queries, opId: string, input: Reporting, nowMs: number) {
  const { hostId, boot, installed } = input;
  const running = underWay(tx);
  const rollout = "code" in running ? undefined : running;
  if (!knownDispatcher(input, rollout?.transition))
    return { ok: false, code: "combination-refused" } as const;
  // A late report of a process that was replaced says nothing about this one.
  if (readEnrollment(tx, hostId)?.boot !== boot)
    return { ok: false, code: "incarnation-fenced" } as const;
  const state = readState(tx);
  const before = lastReported(tx, hostId);
  // Before the first signed file nothing is recorded, so the release before
  // this one can still take the database back.
  const isNew = state ? keepInventory(tx, input, nowMs) : false;
  if (!rollout) {
    const generation = state?.generation ?? 0;
    const standing: HostStanding = {
      generation,
      step: null,
      selection: null,
      reservation: null,
    };
    return { ...(isNew ? changed : unchanged), standing };
  }
  const { news, open } = settleRollout(tx, opId, input, rollout, before, nowMs);
  return {
    ...(isNew || news ? changed : unchanged),
    standing: standingOf(rollout, installed, open),
  };
}

type SwitchPermission = Omit<SwitchReply["payload"], "serverTimeMs">;

interface Asking {
  readonly hostId: string;
  readonly boot: string;
  readonly reservationId: string;
  readonly generation: number;
  readonly permissionId: string;
  readonly trust: RolloutTrust;
}

/** What a host still waits for. It asks again, because this ends by itself. */
function waitsFor(
  tx: Queries,
  { state, transition }: Running,
  { hostId, reservationId, permissionId }: Switch,
  { requiresDrain }: TransitionEdge,
  askedAt: AskedAt,
  nowMs: number,
): string | undefined {
  if (pendingHandover(tx, nowMs)) return "a Hub handover is prepared";
  const open = requiresDrain ? openWork(tx, hostId, nowMs).length : 0;
  if (open)
    return `${open} attempts, effects or merges of this host are still open`;
  if (permissionId !== null) return undefined;
  // Hosts can have gone since the reservation, so who is left counts again.
  const fleet = readFleet(tx, state, transition, askedAt, nowMs);
  return capacityProblem(
    fleet,
    fleet.filter(({ enrollment }) => enrollment.hostId === hostId),
    state,
    announcedPause(tx, reservationId),
    nowMs,
  );
}

/** Permit one switch. The same process may ask again after a lost reply and is
 * told the same; nobody else can use the permission, and it ends. */
function permit(
  tx: Queries,
  opId: string,
  input: Asking,
  askedAt: AskedAt,
  nowMs: number,
) {
  const { hostId, boot, reservationId, generation } = input;
  const running = underWay(tx);
  if ("code" in running) return running;
  const { state, transition } = running;
  if (generation !== state.generation)
    return refused(`the rollout is at generation ${state.generation}`);
  const still = standstill(tx, running, input.trust, nowMs);
  if (still) return still;
  const held = readSwitches(tx, "open").find(
    (s) => s.hostId === hostId && s.reservationId === reservationId,
  );
  if (!held || held.expiresAtMs <= nowMs || held.boot !== boot)
    return refused("this process holds no such reservation");
  const inventory = readInventory(tx, { hostId, boot });
  const set = inventory && runningSet(inventory.installed, state.hubDigest);
  const steps = set ? standsAt(transition, set) : [];
  const edge = edgeTo(transition, steps, held.toStep);
  const target = transition.steps.find(({ step }) => step === held.toStep);
  const packages = set && target && hostAt(target, set);
  if (!edge || !packages || target.hub !== state.hubDigest)
    return refused(`${held.toStep} does not follow from what this host runs`);
  const revoked = revokedAmong(tx, packagesOf(packages));
  if (revoked) return refused(revoked);
  const waits = waitsFor(tx, running, held, edge, askedAt, nowMs);
  if (waits) return { ...refused(waits), retry: true };
  const permission = (
    permissionId: string,
    expiresAtMs: number,
  ): SwitchPermission => ({
    reservationId,
    fromStep: held.fromStep,
    toStep: held.toStep,
    expiresAtMs,
    permissionId,
    generation,
    targetManifestDigest: transition.targetManifestDigest,
    packages,
  });
  if (held.permissionId !== null)
    return {
      ...unchanged,
      permission: permission(held.permissionId, held.expiresAtMs),
    };
  // Nothing may be installed on an approval or a check that has ended.
  const expiresAtMs = Math.min(
    nowMs + PERMISSION_MS,
    transition.expiresAtMs,
    state.approvedUntilMs ?? 0,
    state.revocationsDueMs ?? 0,
  );
  tx.run(sql`UPDATE rollout_switch SET status='permitted',permission_id=${input.permissionId},
    expires_ms=${expiresAtMs} WHERE p='directory' AND reservation_id=${reservationId} AND host_id=${hostId}`);
  recordAudit(tx, opId, nowMs, {
    action: "permit",
    actor: hostId,
    result: "permitted",
    evidence: { reservationId, toStep: held.toStep, expiresAtMs },
  });
  return {
    ...changed,
    permission: permission(input.permissionId, expiresAtMs),
  };
}

export function rolloutHostOperations(
  mutate: RecoveryMutation,
  read: Queries,
  askedAt: AskedAt,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  return {
    /** Whether a hello from this dispatcher can be answered at all. */
    knowsDispatcher: (input: Pick<Reporting, "installed" | "compatible">) =>
      readQuery(() =>
        knownDispatcher(
          input,
          readTransition(read, readState(read)?.transitionId ?? null),
        ),
      ),

    /** Whether a signed revocation keeps this dispatcher from coming back. */
    withdrawsDispatcher: (digest: string) =>
      readQuery(() => isDispatcherWithdrawn(read, digest)),

    /** Keep what a host's present process runs, and settle its switch by it. */
    reportPackages: (input: Reporting) =>
      mutate("directory", ["work"], (tx, opId) =>
        report(tx, opId, input, clock()),
      ),

    permitSwitch: (input: Asking) =>
      mutate("directory", ["work"], (tx, opId) =>
        permit(tx, opId, input, askedAt, clock()),
      ),
  };
}
