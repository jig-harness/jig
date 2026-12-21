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
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson } from "./records.ts";
import { refused, revokedAmong, type RolloutTrust } from "./rollout-files.ts";
import { openWork } from "./rollout-fleet.ts";
import {
  holdsHost,
  readHandover,
  readInventory,
  readState,
  readSwitches,
  readTransition,
  recordAudit,
  runningSet,
  settleSwitch,
  type Switch,
  writeState,
} from "./rollout-rows.ts";
import { edgeTo, type Running, standstill, underWay } from "./rollout.ts";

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
  held: Switch | undefined,
  steps: readonly TransitionStep[],
  boot: string,
  nowMs: number,
): Settled {
  if (!held) return undefined;
  if (steps.some(({ step }) => step === held.toStep))
    return held.status === "permitted" ? "switched" : "unpermitted";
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
  if (outcome === "unpermitted")
    writeState(tx, {
      ...state,
      state: "halted",
      because: `${hostId} changed its packages without a permission`,
    });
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

function report(tx: Queries, opId: string, input: Reporting, nowMs: number) {
  const { hostId, boot, installed } = input;
  const running = underWay(tx);
  const rollout = "code" in running ? undefined : running;
  if (!knownDispatcher(input, rollout?.transition))
    return { ok: false, code: "combination-refused" } as const;
  const state = readState(tx);
  // Before the first signed file nothing is recorded, so the release before
  // this one can still take the database back.
  const news = state ? keepInventory(tx, input, nowMs) : false;
  if (!rollout) {
    const generation = state?.generation ?? 0;
    const standing: HostStanding = {
      generation,
      step: null,
      selection: null,
      reservation: null,
    };
    return { ...(news ? changed : unchanged), standing };
  }
  const set = runningSet(installed, rollout.state.hubDigest);
  const held = readSwitches(tx, "open").find((s) => s.hostId === hostId);
  const steps = standsAt(rollout.transition, set);
  const outcome = outcomeOf(held, steps, boot, nowMs);
  if (held && outcome)
    settleReported(tx, opId, input, rollout, held, outcome, nowMs);
  const open = held && !outcome && holdsHost(held, nowMs) ? held : undefined;
  return {
    ...(news || outcome ? changed : unchanged),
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

/** Permit one switch. The same process may ask again after a lost reply and is
 * told the same; nobody else can use the permission, and it ends. */
function permit(tx: Queries, opId: string, input: Asking, nowMs: number) {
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
  if (readHandover(tx))
    return { ...refused("a Hub handover is prepared"), retry: true };
  const revoked = revokedAmong(tx, packagesOf(packages));
  if (revoked) return refused(revoked);
  const open = edge.requiresDrain ? openWork(tx, hostId) : 0;
  if (open)
    return {
      ...refused(`${open} attempts or effects of this host are still open`),
      retry: true,
    };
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
  const expiresAtMs = Math.min(nowMs + PERMISSION_MS, transition.expiresAtMs);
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

    /** Keep what a host's present process runs, and settle its switch by it. */
    reportPackages: (input: Reporting) =>
      mutate("directory", ["work"], (tx, opId) =>
        report(tx, opId, input, clock()),
      ),

    permitSwitch: (input: Asking) =>
      mutate("directory", ["work"], (tx, opId) =>
        permit(tx, opId, input, clock()),
      ),
  };
}
