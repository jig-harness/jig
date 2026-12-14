/**
 * Admission by account: which subscription account a launch bills, within
 * each account's cap.
 *
 * An account's slots held are its launch records that hold their stage
 * (pending, alive, unknown), a takeover and the record it replaces counted
 * as one while both hold, and the live drivers on the host that no such
 * record accounts for (`host-drivers.ts`): one a pickup armed, or one
 * started by hand, which bills the account all the same. The active worker
 * leases under the host's `workers/leases/` are counted too, read without
 * being reaped (`shared/worker-leases.ts`), and an account may keep slots
 * free for them (`accounts[].reserve_for_workers`): dispatch admits a new
 * launch only while fewer slots than `max_per_account - reserve_for_workers`
 * are held, and never while dispatch's own count and the worker leases
 * together reach `max_per_account`. Leases that cannot be read close the
 * account to new launches rather than admit past its capacity. A new launch
 * needs a free slot, a positive readable
 * weight and no wall. Equal-weight eligible accounts take turns after the
 * most recent launch in that repository and stage. Unequal weights divide
 * launches using weighted-turn.ts. Launch records carry both forms of progress
 * between ticks; pruning saves each equal-weight cursor before removing its
 * record. A takeover uses the replaced record's account and slot,
 * while its weight remains positive and readable and no wall holds; one that
 * needs a fresh slot waits on the dispatch ceiling and the worker leases.
 * With no account available the action waits, naming every account's slots
 * and weights.
 *
 * An account the machine file narrows to some stages (`accounts[].stages`,
 * `account-stages.ts`) is passed over for an action of any other stage, and
 * one narrowed to some complexity tiers (`accounts[].tiers`,
 * `account-tiers.ts`) for a pickup of any other tier, before any of that is
 * weighed; an action whose stage or pickup tier no listed account serves
 * waits saying so, and a pickup's replay keeps its recorded tier. A takeover whose replaced record's account does not
 * serve its stage is admitted as a new launch of that stage, on a free slot
 * of its own (`admission.ts`): it shares the replaced record's slot only on
 * the same account. A repair re-drive also passes over accounts that escalate
 * repairs (`account-escalation.ts`).
 *
 * The account's vendor chooses the agent a session runs in, so an account
 * is admitted only for a vendor the drive documents a pass command for
 * (`pass-command.ts`); an account of any other vendor is accepted by the
 * machine file, reported, and never admitted. A vendor whose pass has no
 * turn cap of its own (Codex) is admitted for a drive's or follow-up's pass
 * only while its deadline (its `pass_timeout`, else the launch's) is positive,
 * since nothing else would bound it. A Codex account is admitted for any
 * launch only on a host that set `drive.codex_bypass`: a pass needs that
 * bypass to push and write its worktree's git directory, a pickup's session
 * goes on to arm such a pass, and the dispatcher starts them unattended.
 * The tick reads that setting once, with `drive.codex_pass_args` (the extra
 * words a Codex pass gets, a value that does not read admitting no Codex
 * account), and a launch record keeps what was judged, so its wrapper never
 * reads either again.
 *
 * Before a launch the tick resolves, with the drive's own resolver, the
 * identity the wrapper's environment yields for the admitted account
 * (`passEnvironment`), and compares it with the account's `identity`; a
 * mismatch, or an identity that does not resolve, starts nothing. A provider
 * account's environment declares its derived identity, which the resolver
 * reads before any credential, so its check needs no secret.
 *
 * A launch for a repository is admitted only on an account whose provider
 * the repository's allow list admits (`provider-allow.ts`); an account it
 * refuses is passed over, as one of another stage is, and with none left
 * the launch waits naming `provider-not-allowed`. A provider account whose
 * harness has no route to its provider, or any provider account while
 * `PROVIDER_ADMISSION_HOLD` names a reason, is never admitted
 * (`provider-account.ts`): it is reported as configured and not admitted.
 * A provider account using its harness's default route is held if the
 * account directory can route it outside the provider's allowed hosts.
 * A pay-per-token provider account takes a launch only while its day's
 * spend leaves room for the launch's reservation (`provider-spend.ts`),
 * checked after its wall and before its slots.
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AccountWeights } from "./local-weights.ts";
import {
  launchStage,
  savedRotationAccount,
  type RotationCursors,
} from "./account-cursor.ts";
import { weightedTurn } from "./weighted-turn.ts";
import {
  isMapping,
  sourceOf,
  userConfigPath,
  valueAt,
} from "../../shared/config-layers.ts";
import { layeredConfig } from "../../shared/consumer.ts";
import { Defect, errnoCode, swallow } from "../../shared/errors.ts";
import {
  defaultWorkerStateRoot,
  inspectWorkerLeaseFile,
  workerLeasesDirectory,
} from "../../shared/worker-leases.ts";
import { run } from "../../shared/proc.ts";
import {
  credentialVariables,
  directoryVariables,
  withAccountDirectory,
  type HarnessName,
  harnessNamed,
  harnessOrDefault,
  isSessionMarker,
} from "../../shared/agent-harness/index.ts";
import {
  isPassVendor,
  onlyDeadlineBounds,
} from "../../skills/drive-pr/scripts/lib/pass-command.ts";
import {
  codexPassArgsProblem,
  codexProfileRoutingArgProblem,
} from "../../skills/drive-pr/scripts/lib/codex-pass-args.ts";
import {
  holds,
  type LaunchRecord,
  type ReadRecord,
  unrecordedWalls,
} from "./launches.ts";
import { accountOf } from "./account-of.ts";
import { type HostDriver, unrecordedDrivers } from "./host-drivers.ts";
import {
  processEnvironment,
  type ProcessSettings,
} from "./runtime/process-environment.ts";
import type { MachineAccount } from "./machine-config.ts";
import type { ServedStage } from "./account-stages.ts";
import {
  launchEligibilityRefusal,
  type Tier,
  tierRefusal,
  unservedReason,
} from "./account-tiers.ts";
import {
  evaluateReserve,
  formatWallBlock,
  hasReserve,
  isSharedAccount,
} from "./account-reserve.ts";
import { readSubscriptionUsage } from "./codex-usage.ts";
import { outsideQuotaWall } from "./outside-quota.ts";
import { accountWall, latestOf, type Wall } from "./walls.ts";
import {
  interactiveProviderRefusal,
  providerAllowedHosts,
  providerHold,
} from "./provider-account.ts";
import { isInteractive } from "./launch-kind.ts";
import {
  capNote,
  capRefusal,
  type SpendReading,
  spendOf,
} from "./provider-spend.ts";
import {
  type AllowList,
  PROVIDER_NOT_ALLOWED,
  providerRefusal,
} from "./provider-allow.ts";
import {
  type ProviderLaunch,
  withoutRouting,
  withoutVariables,
  withProviderVariables,
} from "./provider-environment.ts";

type Env = Record<string, string | undefined>;

/**
 * The environment a pass billed to `account` runs in: `base` with every
 * registered harness's credential variables (the ones the drive's resolver
 * reads before a configuration directory), directory variable and session
 * markers (`CLAUDECODE`, `CODEX_…`), the routing namespace
 * (`provider-environment.ts`: every vendor-prefixed endpoint, token and
 * switch, and Jig's own provider-launch variables) and `withheld`, the
 * credential command's variables of the configuration the caller read
 * (`credential_env`), removed whatever their letter case, and the account's
 * configuration directory set, so the drive's resolver and quota adapters
 * read that account and no other, the harness reaches its vendor's own
 * endpoint, and the session detects its own agent rather than the
 * wrapper's.
 */
export function passEnvironment(
  base: Env,
  account: { vendor: HarnessName; configDir: string },
  withheld: readonly string[],
  phase: "bootstrap" | "stage" = "stage",
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base))
    if (value !== undefined) env[key] = value;
  // Whatever the letter case: a mixed-case spelling reaches the pass as surely as the exact one.
  withoutVariables(
    env,
    [
      ...credentialVariables(),
      ...directoryVariables(),
      "CLAUDECODE",
      ...withheld,
    ],
    ["CODEX_"],
  );
  withoutRouting(env);
  for (const name of Object.keys(env))
    if (isSessionMarker(name)) delete env[name];
  const scoped = withAccountDirectory(
    env,
    harnessOrDefault(account.vendor),
    account.configDir,
    base,
    phase,
  );
  // The harness may restore host anchors (`GH_CONFIG_DIR`…) from `base`; a name the credential command supplies never reaches the pass.
  withoutVariables(scoped, [...withheld], []);
  return scoped;
}

/**
 * The environment a pass billed to a provider account runs in: the one a
 * subscription account's pass starts from (`passEnvironment`), with every
 * other provider key removed and the account's own route added
 * (`withProviderVariables`): its credential, where one is given, its base
 * URL and its identity.
 */
export function providerPassEnvironment(
  base: Env,
  account: { vendor: HarnessName; configDir: string },
  launch: ProviderLaunch,
  credential: string | null,
  withheld: readonly string[],
  headless = true,
  endpointOverride?: string,
): Record<string, string> {
  return withProviderVariables(
    passEnvironment(base, account, withheld),
    launch,
    credential,
    headless,
    endpointOverride,
  );
}

/** What a provider account's launch adds to its environment; `undefined` for a subscription account. */
export function providerLaunchOf(
  account: Pick<MachineAccount, "identity" | "provider">,
): ProviderLaunch | undefined {
  const p = account.provider;
  if (p === undefined) return undefined;
  const hosts = providerAllowedHosts(p);
  return {
    harness: p.harness,
    provider: p.provider,
    baseUrl: p.baseUrl,
    identity: account.identity,
    ...(p.protocol === undefined ? {} : { protocol: p.protocol }),
    ...(hosts.length === 0 ? {} : { allowedHosts: hosts }),
    ...(p.model === undefined ? {} : { model: p.model }),
    ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}),
  };
}
/** Whether this host opted in to Codex's bypass, with the extra words a Codex pass gets, and why not when it did not. */
export type CodexOptIn =
  | { on: true; passArgs?: readonly string[] }
  | { on: false; why: string };

/** The launch record's part of the host's opt-in: the bypass, and the extra words a Codex pass carries when there are any. */
export function codexLaunchFields(
  optIn: CodexOptIn,
): Pick<LaunchRecord, "codexBypass" | "codexPassArgs"> {
  const words = optIn.on ? (optIn.passArgs ?? []) : [];
  return words.length === 0
    ? { codexBypass: optIn.on }
    : { codexBypass: optIn.on, codexPassArgs: [...words] };
}

/** The opt-in of a host that set `drive.codex_bypass`, with its `drive.codex_pass_args`. */
function optedIn(config: ReturnType<typeof layeredConfig>): CodexOptIn {
  const words = valueAt(config.values, "drive.codex_pass_args");
  if (words === undefined || words === null) return { on: true };
  const problem = codexPassArgsProblem(words);
  return problem === undefined
    ? { on: true, passArgs: words as string[] }
    : {
        on: false,
        why: `drive.codex_pass_args ${problem}: ${sourceOf(config, "drive.codex_pass_args")}`,
      };
}

/**
 * This host's opt-in: `drive.codex_bypass` and `drive.codex_pass_args` in its
 * user file or the tick's environment, read without any repository's file. A
 * value that cannot be read is no opt-in, and says why.
 */
export function hostCodexOptIn(env: Env = process.env): CodexOptIn {
  try {
    const config = layeredConfig(process.cwd(), env, null);
    const value = valueAt(config.values, "drive.codex_bypass");
    if (value === true) return optedIn(config);
    return value === undefined || value === null || value === false
      ? {
          on: false,
          why: `this host has not opted in to Codex's bypass (drive.codex_bypass: true in ${userConfigPath(env)}), and without it an unattended Codex session cannot push or write its git directory and has nobody to approve`,
        }
      : {
          on: false,
          why: `drive.codex_bypass must be true or false: ${sourceOf(config, "drive.codex_bypass")}`,
        };
  } catch (error) {
    return {
      on: false,
      why: `drive.codex_bypass could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** What a launch starts, on a host's opt-in: a headless pass (a drive's, a follow-up's, a pickup's) under its deadline (seconds, `0` for none), for `stage` where it is named. */
export type LaunchKind = { codex: CodexOptIn } & {
  kind: "pass";
  deadlineSec: number;
  stage?: ServedStage;
  /** The pickup's derived complexity tier (`account-tiers.ts`); ignored for non-pickup stages. */
  tier?: Tier;
  /** Whether the launch is an interactive session a person attaches to, which no provider account runs. */
  interactive?: boolean;
  /** A repair re-drive that passes over accounts that escalate repairs, as a non-escalating one could take it (`account-escalation.ts`). */
  passOverEscalating?: boolean;
  /** The allow list of the repository the launch works on; absent where no repository is named (a report). */
  allowed?: AllowList;
};

/** Why `account` is never admitted for `launch` from its vendor, whatever its slots; `null` when it may be. A drive's or follow-up's pass is bound by the account's `pass_timeout` first. */
function vendorRefusal(
  { vendor, passTimeoutSec }: Pick<MachineAccount, "vendor" | "passTimeoutSec">,
  launch: LaunchKind,
): string | null {
  if (!isPassVendor(vendor))
    return `the drive documents no pass command for its vendor ${vendor}, so it is accepted and not admitted`;
  if (
    harnessNamed(vendor)?.capabilities.bypassOptIn === true &&
    !launch.codex.on
  )
    return `${launch.codex.why}: not admitted`;
  const drive = launch.stage !== "pickup" && launch.stage !== "steward";
  const bound = (drive ? passTimeoutSec : undefined) ?? launch.deadlineSec;
  if (launch.kind === "pass" && bound === 0 && onlyDeadlineBounds(vendor))
    return `a ${vendor} pass has no turn cap of its own and the pass deadline (DRIVE_PR_PASS_TIMEOUT) is 0${drive ? " and the account sets no pass_timeout" : ""}, so nothing would bound it: not admitted for a drive's pass`;
  return null;
}

/** Why the host's Codex pass args cannot run on a redirect-guarded Codex compatible profile; `null` when compatible. */
function codexProfileArgsRefusal(
  account: Pick<MachineAccount, "provider">,
  codex: CodexOptIn,
): string | null {
  if (
    account.provider?.protocol !== "openai-responses" ||
    !codex.on ||
    codex.passArgs === undefined
  )
    return null;
  const problem = codexProfileRoutingArgProblem(codex.passArgs);
  return problem === undefined
    ? null
    : `configured, not admitted: drive.codex_pass_args ${problem}`;
}

/**
 * Why `account` is never admitted for `launch`, whatever its slots: the
 * provider accounts' hold, its vendor, or the repository's allow list;
 * `null` when it may be.
 */
export function accountRefusal(
  account: MachineAccount,
  launch: LaunchKind,
): string | null {
  return (
    providerHold(account) ??
    codexProfileArgsRefusal(account, launch.codex) ??
    interactiveProviderRefusal(account, launch.interactive === true) ??
    vendorRefusal(account, launch) ??
    (launch.allowed === undefined
      ? null
      : providerRefusal(account, launch.allowed))
  );
}

/** The vendor of an account a launch was admitted on, which admission only allows for a vendor with a documented pass command. */
export function admittedVendor(account: MachineAccount): HarnessName {
  const vendor = account.vendor;
  if (!isPassVendor(vendor))
    throw new Defect(
      `${account.name} was admitted with the vendor ${vendor}, which has no documented pass command`,
    );
  return vendor;
}

/** An account the machine file lists that a drive's pass is never admitted on, and why. */
export interface NotAdmitted {
  account: string;
  vendor: string;
  reason: string;
}

/** The accounts a pass of `stage` (a drive's, when none) under the deadline `deadlineSec`, on this host's opt-in, is never admitted on. */
export function notAdmitted(
  accounts: MachineAccount[],
  deadlineSec: number,
  codex: CodexOptIn,
  stage?: ServedStage | undefined,
): NotAdmitted[] {
  return accounts.flatMap((account) => {
    const reason = accountRefusal(account, {
      kind: "pass",
      deadlineSec,
      codex,
      ...(stage === undefined ? {} : { stage }),
    });
    return reason === null
      ? []
      : [{ account: account.name, vendor: account.vendor, reason }];
  });
}

/** One account's slots as a tick sees them. */
export interface Slots {
  account: MachineAccount;
  held: number;
  weight: { configured: number | null; reason: string };
  wall: Wall | null;
  /** A launch ended on this account's wall and the wall was never recorded: no launch is admitted until a person clears that record. */
  wallUnrecorded: boolean;
  /** A pay-per-token provider account's day against its spend cap; `null` or absent for any other account. */
  spend?: SpendReading | null;
  /** Active worker slot leases on the account, counted for admission; absent when none are active or the table read none. */
  workerHeld?: number;
  /** Why the host's active worker slot leases could not be read; the account admits no new launch until they read. */
  workerLeasesUnread?: string;
}

/** The slots an account keeps free for `jig worker` (`accounts[].reserve_for_workers`). */
export function reservedForWorkers(
  account: Pick<MachineAccount, "reserveForWorkers">,
): number {
  return account.reserveForWorkers ?? 0;
}

/** The slots dispatch may fill on an account: `max_per_account` less the slots it keeps free for workers. */
export function dispatchCap(
  account: Pick<MachineAccount, "maxPerAccount" | "reserveForWorkers">,
): number {
  return Math.max(0, account.maxPerAccount - reservedForWorkers(account));
}

/** The active worker slot leases the table counted on an account. */
export function workerSlotsHeld(slots: Pick<Slots, "workerHeld">): number {
  return slots.workerHeld ?? 0;
}

/**
 * Count the active worker leases in `stateDir`'s leases directory, per
 * account, without reaping or writing anything. No directory is none; one
 * that cannot be read, or a lease that cannot be read, is `unreadable`, and
 * the account admits no new launch until it reads.
 */
function workerSlotsOn(stateDir: string): {
  byAccount: Map<string, number>;
  unreadable?: string;
} {
  const byAccount = new Map<string, number>();
  const dir = workerLeasesDirectory(stateDir);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { byAccount };
    const msg = error instanceof Error ? error.message : String(error);
    swallow(error, "the worker leases directory could not be read");
    return {
      byAccount,
      unreadable: `worker leases directory could not be read: ${msg}`,
    };
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const inspected = inspectWorkerLeaseFile(join(dir, name));
    if (inspected.kind === "unreadable") {
      swallow(new Error(inspected.reason), inspected.reason);
      return { byAccount: new Map(), unreadable: inspected.reason };
    }
    if (inspected.kind === "empty" || inspected.kind === "dead") continue;
    const account = inspected.lease.account;
    byAccount.set(account, (byAccount.get(account) ?? 0) + 1);
  }
  return { byAccount };
}

/** The slots of the account a record bills; `undefined` when the machine file lists none. */
export function slotsOf(
  table: Slots[],
  record: { account: string; vendor: string; configDir: string },
): Slots | undefined {
  const name = accountOf(
    table.map((s) => s.account),
    record,
  );
  return table.find((s) => s.account.name === name);
}

/**
 * Whether `record` is a takeover that shares the slot of the record it
 * replaces: that record still holds, on the same account. A takeover
 * admitted on another account holds a slot of its own there.
 */
export function sharesSlot(
  accounts: MachineAccount[],
  holding: ReadonlyMap<string, LaunchRecord>,
  record: LaunchRecord,
): boolean {
  const replaced =
    record.replaces === null ? undefined : holding.get(record.replaces);
  return (
    replaced !== undefined &&
    accountOf(accounts, replaced) === accountOf(accounts, record)
  );
}

/** The records that hold their slot, by id. */
export function holdingRecords(
  records: readonly ReadRecord[],
): Map<string, LaunchRecord> {
  return new Map(
    records.filter((r) => holds(r.state)).map((r) => [r.record.id, r.record]),
  );
}

/** The slots a set of records and the live drivers none of them accounts for hold, per listed account name. */
function heldByAccount(
  accounts: MachineAccount[],
  records: ReadRecord[],
  drivers: readonly HostDriver[],
): Map<string, number> {
  const holding = holdingRecords(records);
  const held = new Map<string, number>();
  for (const record of holding.values()) {
    if (sharesSlot(accounts, holding, record)) continue;
    const name = accountOf(accounts, record);
    if (name === null) continue;
    held.set(name, (held.get(name) ?? 0) + 1);
  }
  for (const { account, driver } of unrecordedDrivers(
    accounts,
    records,
    drivers,
  ))
    if (
      [...holding.values()].some(
        (record) =>
          accountOf(accounts, record) === account &&
          record.replacesHostDriver?.clone === driver.clone &&
          record.replacesHostDriver.pr === driver.pr &&
          record.replacesHostDriver.since === driver.since,
      )
    )
      continue;
    else if (account !== null) held.set(account, (held.get(account) ?? 0) + 1);
  return held;
}

/** The accounts whose launches ended on a wall that was never recorded. */
function unrecordedAccounts(
  accounts: MachineAccount[],
  records: ReadRecord[],
  root?: string,
): Set<string | null> {
  const ended = new Set(
    unrecordedWalls(
      records.map((r) => r.record.id),
      root,
    ),
  );
  return new Set(
    records
      .filter(
        (r) =>
          ended.has(r.record.id) ||
          (r.state.kind === "unknown" && r.state.wallUnrecorded === true),
      )
      .map((r) => accountOf(accounts, r.record)),
  );
}

/** Default backoff used when evaluating reserve/outside-consumer walls without an explicit machine wallBackoffMs. */
const DEFAULT_WALL_BACKOFF_MS = 60 * 60_000;

/** Effective wall on `account`: explicit walls, outside-consumer quota-failure reports, and reserve/unread holds. */
export function effectiveAccountWall(
  account: MachineAccount,
  nowMs: number,
  root: string | undefined,
  wallBackoffMs: number,
  prune = true,
): Wall | null {
  const walls: Wall[] = [];
  const explicit = accountWall(account, nowMs, root, prune);
  if (explicit !== null) walls.push(explicit);
  const outside = outsideQuotaWall(account, nowMs, wallBackoffMs, root, prune);
  if (outside !== null) walls.push(outside);
  if (isSharedAccount(account) || hasReserve(account)) {
    const reading = readSubscriptionUsage(account);
    const reserved = evaluateReserve(account, reading, nowMs, wallBackoffMs);
    if (reserved.wall !== null) walls.push(reserved.wall);
  }
  return latestOf(walls);
}

/**
 * Each account's slots as a tick sees them, with the active worker leases
 * counted beside them. `workerRoot` names the workers' state directory whose
 * `leases/` are read: `null` reads none and an explicit path reads there.
 * Absent, it reads the host's own only when `root` names no store either
 * (the default dispatch store); a caller that named another store (a
 * fixture) reads no leases unless it names their root.
 */
export function slotTable(
  accounts: MachineAccount[],
  records: ReadRecord[],
  nowMs: number,
  root?: string,
  weights?: AccountWeights,
  drivers: readonly HostDriver[] = [],
  wallBackoffMs = DEFAULT_WALL_BACKOFF_MS,
  workerRoot?: string | null,
): Slots[] {
  const held = heldByAccount(accounts, records, drivers);
  const unrecorded = unrecordedAccounts(accounts, records, root);
  const workers =
    workerRoot === null || (workerRoot === undefined && root !== undefined)
      ? { byAccount: new Map<string, number>() }
      : workerSlotsOn(workerRoot ?? defaultWorkerStateRoot());
  return accounts.map((account) => {
    const workerHeld = workers.byAccount.get(account.name) ?? 0;
    return {
      account,
      held: held.get(account.name) ?? 0,
      weight:
        weights === undefined
          ? {
              configured: 100,
              reason: "default 100; no local weights snapshot",
            }
          : (weights.get(account.name) ?? {
              configured: null,
              reason: "account weight was not read",
            }),
      wall: effectiveAccountWall(account, nowMs, root, wallBackoffMs),
      wallUnrecorded: unrecorded.has(account.name),
      spend: spendOf(account, nowMs),
      ...(workerHeld === 0 ? {} : { workerHeld }),
      ...(workers.unreadable === undefined
        ? {}
        : { workerLeasesUnread: workers.unreadable }),
    };
  });
}

/**
 * Read every account's wall again, and the exits that ended on a wall that
 * was not recorded, as a wrapper may have written either since the table was
 * built. A closure once seen stays.
 */
export function refreshWalls(
  table: Slots[],
  records: ReadRecord[],
  nowMs: number,
  root?: string,
  wallBackoffMs = DEFAULT_WALL_BACKOFF_MS,
): void {
  const unrecorded = unrecordedAccounts(
    table.map((s) => s.account),
    records,
    root,
  );
  for (const slots of table) {
    slots.wall = effectiveAccountWall(
      slots.account,
      nowMs,
      root,
      wallBackoffMs,
    );
    slots.spend = spendOf(slots.account, nowMs);
    if (unrecorded.has(slots.account.name)) slots.wallUnrecorded = true;
  }
}

/** The weight available to a new launch after capacity, vendor and usage constraints. */
export function effectiveAccountWeight(
  slots: Slots,
  refusal: string | null = null,
): number {
  return refusal !== null ||
    slots.wall !== null ||
    slots.wallUnrecorded ||
    capRefusal(slots.spend) !== null ||
    slots.workerLeasesUnread !== undefined ||
    slots.held >= dispatchCap(slots.account) ||
    slots.held + workerSlotsHeld(slots) >= slots.account.maxPerAccount
    ? 0
    : (slots.weight.configured ?? 0);
}

/** Every account's slots, in one line for a report, an account `launch` is never admitted on named so. */
function describeSlots(table: Slots[], launch: LaunchKind): string {
  if (table.length === 0) return "the machine file lists no accounts";
  return table
    .map((s) => {
      const passed = launchEligibilityRefusal(s.account, launch);
      if (passed !== null) return `${s.account.name} (${passed})`;
      const refused = accountRefusal(s.account, launch);
      const weight = `${s.account.name} weight ${s.weight.configured ?? "unreadable"} (effective ${effectiveAccountWeight(s, refused)})`;
      if (refused !== null) return `${weight} (${refused})`;
      const capped = capRefusal(s.spend);
      const cap = dispatchCap(s.account);
      const reserved = reservedForWorkers(s.account);
      const worker = workerSlotsHeld(s);
      const capacity = `${s.held}/${cap}${cap === s.account.maxPerAccount ? "" : ` of ${s.account.maxPerAccount}`}${reserved === 0 ? "" : ` (${reserved} reserved for workers)`}${worker === 0 ? "" : ` (${worker} held by workers)`}`;
      return `${weight}, ${capacity}${s.account.maxPerAccountSource === undefined ? "" : ` (max_per_account from ${s.account.maxPerAccountSource})`}${s.wall === null ? "" : ` (${formatWallBlock(s.wall)})`}${s.wallUnrecorded ? " (wall not recorded)" : ""}${capped === null ? capNote(s.spend) : ` (${capped})`}${s.workerLeasesUnread === undefined ? "" : ` (worker leases unreadable: ${s.workerLeasesUnread})`}`;
    })
    .join(", ");
}

/** Why the account's launch weight closes admission; shared by new launches and pending replays. */
function accountWeightBlock(slots: Slots): string | null {
  return slots.weight.configured === null || slots.weight.configured === 0
    ? `weight ${slots.weight.configured ?? "unreadable"}: ${slots.weight.reason}`
    : null;
}

/** A zero cap closes even a slot already reserved by this account. */
function zeroCapBlock(slots: Slots): string | null {
  if (slots.account.maxPerAccount !== 0) return null;
  const source = slots.account.maxPerAccountSource;
  return `${slots.account.name}: max_per_account is 0${source === undefined ? "" : ` (from ${source})`}`;
}

/** Whether an account still satisfies the local conditions on its reserved launch. */
export function replaySlotBlock(
  slots: Slots,
  record: Pick<LaunchRecord, "vendor" | "configDir"> &
    Partial<Pick<LaunchRecord, "action" | "headless" | "tier">>,
  codex: CodexOptIn,
  allowed?: AllowList,
): string | null {
  if (
    slots.account.vendor !== record.vendor ||
    slots.account.configDir !== record.configDir
  )
    return `${slots.account.name} no longer has the vendor and directory the launch was recorded with`;
  const narrowed =
    record.action === "pickup"
      ? tierRefusal(slots.account, record.tier ?? "complex")
      : null;
  if (narrowed !== null) return `${slots.account.name}: ${narrowed}`;
  const refused =
    providerHold(slots.account) ??
    codexProfileArgsRefusal(slots.account, codex) ??
    interactiveProviderRefusal(
      slots.account,
      record.action !== undefined &&
        isInteractive({ ...record, action: record.action }),
    ) ??
    (allowed === undefined ? null : providerRefusal(slots.account, allowed));
  if (refused !== null) return `${slots.account.name}: ${refused}`;
  const weightBlock = accountWeightBlock(slots);
  if (weightBlock !== null) return `${slots.account.name}: ${weightBlock}`;
  const zeroCap = zeroCapBlock(slots);
  if (zeroCap !== null) return zeroCap;
  if (
    harnessNamed(record.vendor)?.capabilities.bypassOptIn === true &&
    !codex.on
  )
    return `${slots.account.name}: ${codex.why}`;
  if (slots.wallUnrecorded)
    return `${slots.account.name} ended on a wall that was not recorded`;
  if (slots.wall !== null)
    return `${slots.account.name} is ${formatWallBlock(slots.wall)}`;
  return null;
}

/** Why an account cannot take `launch` now; `null` when it can. */
function closed(slots: Slots, launch: LaunchKind): string | null {
  const passed = launchEligibilityRefusal(slots.account, launch);
  if (passed !== null) return passed;
  const refused = accountRefusal(slots.account, launch);
  if (refused !== null) return refused;
  const weightBlock = accountWeightBlock(slots);
  if (weightBlock !== null) return weightBlock;
  if (slots.wallUnrecorded)
    return "its wall was not recorded; it stays closed until that launch record is cleared";
  if (slots.wall !== null) return formatWallBlock(slots.wall);
  const capped = capRefusal(slots.spend);
  if (capped !== null) return capped;
  const zeroCap = zeroCapBlock(slots);
  if (zeroCap !== null) return zeroCap;
  if (slots.workerLeasesUnread !== undefined)
    return `worker leases could not be read, so no slot can be told free (${slots.workerLeasesUnread})`;
  return slots.held >= dispatchCap(slots.account) ||
    slots.held + workerSlotsHeld(slots) >= slots.account.maxPerAccount
    ? "full"
    : null;
}

/** A slot can clear this wait only if it is the reason an eligible account is closed. */
export function hasFullAccount(
  table: readonly Slots[],
  launch: LaunchKind,
  excluded: ReadonlySet<string>,
): boolean {
  return table.some(
    (slots) =>
      !excluded.has(slots.account.name) && closed(slots, launch) === "full",
  );
}

export type Admission = { admitted: Slots } | { waits: string };

/** A new launch follows weighted shares or rotates within its repository and stage. */
export function admitRearm(
  table: Slots[],
  last: string | null,
  launch: LaunchKind,
  excluded: ReadonlySet<string> = new Set(),
  records: readonly ReadRecord[] = [],
  rotationCursors?: RotationCursors,
): Admission {
  const eligible = table.filter(
    (s) => !excluded.has(s.account.name) && closed(s, launch) === null,
  );
  if (
    eligible.length > 0 &&
    eligible.some((s) => s.weight.configured !== eligible[0]?.weight.configured)
  )
    return {
      admitted: weightedTurn(
        eligible,
        (s) => s.weight.configured ?? 0,
        records,
      ),
    };
  const cursor =
    launch.allowed === undefined
      ? last
      : lastAccount(
          records,
          launch.allowed.repo,
          launch.stage,
          rotationCursors,
        );
  const start = table.findIndex((s) => s.account.name === cursor) + 1;
  for (let i = 0; i < table.length; i++) {
    const slots = table[(start + i) % table.length] as Slots;
    if (!excluded.has(slots.account.name) && closed(slots, launch) === null)
      return { admitted: slots };
  }
  const why =
    unservedReason(table, launch) ??
    unallowed(table, launch, excluded) ??
    slotWait(table, launch, excluded);
  return { waits: `${why}: ${describeSlots(table, launch)}` };
}

/**
 * The wait for a slot. Where the repository's allow list refuses some account
 * that serves the stage, the wait names that, so a free account the list
 * refuses is not read as the reason nothing is free.
 */
function slotWait(
  table: readonly Slots[],
  launch: LaunchKind,
  excluded: ReadonlySet<string>,
): string {
  const allowed = launch.allowed;
  const refusedByList =
    allowed !== undefined &&
    table.some(
      (s) =>
        !excluded.has(s.account.name) &&
        launchEligibilityRefusal(s.account, launch) === null &&
        providerRefusal(s.account, allowed) !== null,
    );
  if (refusedByList)
    return "no account the provider allow list admits has a free slot";
  const capped = table.some(
    (s) =>
      !excluded.has(s.account.name) &&
      launchEligibilityRefusal(s.account, launch) === null &&
      capRefusal(s.spend) !== null,
  );
  return capped
    ? "no account has a free slot within its spend cap"
    : "no account has a free slot";
}

/**
 * The repository's refusal, when its allow list is what leaves `launch`
 * without an account: every account that serves the stage and is not
 * passed over either way is one its list refuses.
 */
function unallowed(
  table: readonly Slots[],
  launch: LaunchKind,
  excluded: ReadonlySet<string>,
): string | null {
  const allowed = launch.allowed;
  if (allowed === undefined) return null;
  const candidates = table.filter(
    (s) =>
      !excluded.has(s.account.name) &&
      launchEligibilityRefusal(s.account, launch) === null,
  );
  if (
    candidates.length === 0 ||
    candidates.some((s) => providerRefusal(s.account, allowed) === null)
  )
    return null;
  const refusals = candidates
    .map((s) => `${s.account.name}: ${providerRefusal(s.account, allowed)}`)
    .join("; ");
  return `${PROVIDER_NOT_ALLOWED}: ${allowed.repo}'s provider allow list admits none of the accounts that serve this launch (${refusals})`;
}

/** Why the account whose slot a takeover takes is closed to it: an unrecorded wall, a wall, or its spend cap; `null` when it is open. */
function takenSlotBlock(slots: Slots): string | null {
  if (slots.wallUnrecorded)
    return `${slots.account.name}, whose slot it takes, ended on a wall that was not recorded`;
  if (slots.wall !== null)
    return `${slots.account.name}, whose slot it takes, is ${formatWallBlock(slots.wall)}`;
  const capped = capRefusal(slots.spend);
  return capped === null ? null : `${slots.account.name}: ${capped}`;
}

/** A takeover uses the replaced record's account and slot only with a positive readable weight, no wall and an admitted vendor. */
export function admitTakeover(
  table: Slots[],
  replaced: ReadRecord,
  deadlineSec: number,
  codex: CodexOptIn,
  allowed?: AllowList,
): Admission {
  const slots = slotsOf(table, replaced.record);
  if (slots === undefined)
    return {
      waits: `the record it replaces bills ${replaced.record.account}, which the machine file no longer lists`,
    };
  const launch: LaunchKind = {
    kind: "pass",
    deadlineSec,
    codex,
    ...(allowed === undefined ? {} : { allowed }),
  };
  const refused = accountRefusal(slots.account, launch);
  const weightBlock = accountWeightBlock(slots);
  if (weightBlock !== null)
    return { waits: `${slots.account.name}: ${weightBlock}` };
  if (refused !== null) return { waits: `${slots.account.name}: ${refused}` };
  const closedSlot = takenSlotBlock(slots);
  if (closedSlot !== null) return { waits: closedSlot };
  // A record that no longer holds its slot gave it back: the takeover needs a free one.
  const zeroCap = zeroCapBlock(slots);
  if (zeroCap !== null) return { waits: zeroCap };
  // A takeover that keeps its replaced record's slot needs no free one.
  if (!holds(replaced.state)) {
    if (slots.workerLeasesUnread !== undefined)
      return {
        waits: `${slots.account.name}: worker leases could not be read, so no slot can be told free (${slots.workerLeasesUnread})`,
      };
    if (
      slots.held >= dispatchCap(slots.account) ||
      slots.held + workerSlotsHeld(slots) >= slots.account.maxPerAccount
    )
      return {
        waits: `no free slot on ${describeSlots([slots], launch)}`,
      };
  }
  return { admitted: slots };
}

/** Admit a takeover into the slot of the live, unrecorded driver it replaces. */
export function admitHostDriverTakeover(
  table: Slots[],
  account: string,
  deadlineSec: number,
  codex: CodexOptIn,
  stage: ServedStage,
  allowed?: AllowList,
): Admission {
  const slots = table.find((entry) => entry.account.name === account);
  if (slots === undefined)
    return {
      waits: `the live driver's account ${account} is no longer in the machine file`,
    };
  const launch: LaunchKind = {
    kind: "pass",
    deadlineSec,
    codex,
    stage,
    ...(allowed === undefined ? {} : { allowed }),
  };
  const refusal =
    launchEligibilityRefusal(slots.account, launch) ??
    accountRefusal(slots.account, launch) ??
    accountWeightBlock(slots);
  if (refusal !== null) return { waits: `${slots.account.name}: ${refusal}` };
  const closedSlot = takenSlotBlock(slots);
  if (closedSlot !== null) return { waits: closedSlot };
  const zeroCap = zeroCapBlock(slots);
  if (zeroCap !== null) return { waits: zeroCap };
  return { admitted: slots };
}

/** The most recent launch's account, optionally within a repository and stage, including cursors saved by pruning. */
export function lastAccount(
  records: readonly ReadRecord[],
  repo?: string,
  stage?: ServedStage,
  rotationCursors?: RotationCursors,
): string | null {
  let latest: ReadRecord | null = null;
  for (const r of records) {
    const record = r.record;
    if (repo !== undefined && record.repo !== repo) continue;
    if (stage !== undefined && launchStage(record) !== stage) continue;
    if (latest === null || r.record.createdAt >= latest.record.createdAt)
      latest = r;
  }
  return (
    savedRotationAccount(rotationCursors, repo, stage, latest) ??
    latest?.record.account ??
    null
  );
}

const RUN_TS = resolve(import.meta.dir, "../run.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");

export type IdentityCheck = { ok: true } | { ok: false; reason: string };

/**
 * Resolve, with the drive's own resolver, the identity a pass billed to
 * `account` would run under, and compare it with the account's `identity`.
 * The resolver runs in a child given the bootstrap environment with the
 * account's identity and configuration directory. `withheld` names the
 * credential command's variables (`credential_env`) of the tick's configuration.
 */
export async function checkIdentity(
  account: MachineAccount,
  timeoutSec: number,
  settings: ProcessSettings | undefined,
  withheld: readonly string[],
): Promise<IdentityCheck> {
  const vendor = account.vendor;
  if (!isPassVendor(vendor))
    return {
      ok: false,
      reason: `the drive documents no pass command for the vendor ${vendor}`,
    };
  const selected = { vendor, configDir: account.configDir };
  const provider = providerLaunchOf(account);
  const environment =
    settings === undefined
      ? passEnvironment(process.env, selected, withheld, "bootstrap")
      : processEnvironment(
          process.env,
          settings,
          selected,
          undefined,
          provider,
        );
  const done = await run(
    [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      RUN_TS,
      "identity",
      vendor,
    ],
    {
      timeoutSec,
      env:
        provider === undefined
          ? environment
          : withProviderVariables(environment, provider, null),
    },
  );
  if (done.code !== 0)
    return {
      ok: false,
      reason: `the identity resolver failed (exit ${done.code}): ${done.stderr.trim().slice(0, 200)}`,
    };
  let found: unknown;
  try {
    found = JSON.parse(done.stdout);
  } catch {
    found = null;
  }
  if (!isMapping(found))
    return { ok: false, reason: "the identity resolver printed no answer" };
  if (typeof found.account !== "string")
    return {
      ok: false,
      reason: `${account.configDir} resolves to no identity (${String(found.reason ?? "no reason given")})`,
    };
  return found.account.toLowerCase() === account.identity.toLowerCase()
    ? { ok: true }
    : {
        ok: false,
        reason: `${account.configDir} resolves to ${found.account}, not ${account.identity}`,
      };
}
