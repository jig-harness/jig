/**
 * What a tick leaves behind for reading, once it has done its work: the
 * outcome log's text copy, and the line the dashboard shows
 * (`line.ts`, `line-store.ts`). Each that cannot be written is said on the
 * receipt and makes the tick's exit `1`; what the tick launched stands, and
 * the next tick writes both again.
 */
import { lineEvidence } from "./line-evidence.ts";
import { accountStartupNeeds } from "./account-startup.ts";
import { narrowing } from "./account-tiers.ts";
import { stageCapPart } from "./account-stage-caps.ts";
import { creditNeeds } from "./provider-park.ts";
import { sharedAccountQuotaNeeds } from "./shared-account-needs.ts";
import { weightReport } from "./account-report.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import {
  type CodexOptIn,
  lastAccount,
  notAdmitted,
  slotTable,
  workerSlotsHeld,
} from "./accounts.ts";
import { readNudges } from "./actions/steer.ts";
import type {
  LineAccount,
  LineDriver,
  LineNeed,
  LineSnapshot,
} from "./dashboard-contract.ts";
import type { DependencyHoldRef } from "./dashboard-relay-contract.ts";
import {
  isRoundObservation,
  type LedgerRoundObservation,
} from "../../skills/drive-pr/scripts/lib/state/ledger-round-evidence.ts";
import {
  answersFrom,
  insertLeaves,
  leaveOf,
  leftNeeds,
  leftQuestions,
  type LeaveEvidence,
  pruneLeaves,
  readSettled,
  settleReceipts,
} from "./need-leaves.ts";
import { recordNeedRows } from "./need-rows.ts";
import {
  driversOf,
  type HostDriver,
  type HostDrivers,
  type UnrecordedDriver,
  unrecordedDrivers,
} from "./host-drivers.ts";
import type { ReadRecord } from "./launches.ts";
import {
  buildLine,
  type HoldSeen,
  type LineInput,
  type RepoLineInput,
  type RepoStored,
} from "./line.ts";
import {
  readLine,
  readLineReceipt,
  withLineLocked,
  writeLine,
} from "./line-store.ts";
import {
  identifiedSlugs,
  mergeLine,
  readBy,
  withLastSlugs,
  withoutUnreadParts,
} from "./line-merge.ts";
import { hostTimeZone } from "./host-time.ts";
import { keepFollowupNeeds } from "./line-followup-kept.ts";
import { keepTrackerPart } from "./line-keyless.ts";
import { keylessRepos, keylessSystems } from "./no-credential.ts";
import { exportLog } from "./log-export.ts";
import { raisedProbes } from "./probe-intervals.ts";
import { accountHarness } from "./machine-accounts.ts";
import type { MachineConfig } from "./machine-config.ts";
import { lineSpendCap } from "./provider-spend.ts";
import { usagePart } from "./usage-windows.ts";
import type { SessionsReport } from "./runtime/port.ts";
import { inTransaction, stateDb } from "./state.ts";
import { insertRow } from "./log.ts";
import { firstSends } from "./notice-records.ts";
import {
  type ParkOutcomes,
  parkOutcomes,
  withUnreadRepos,
  type ParkRepo,
} from "./park-events.ts";
import { failureText } from "./text.ts";
import { tickHealthOf, withTick } from "./tick-health.ts";
import { readStateStorage, stateStorageNeeds } from "./state-storage-need.ts";
import { passTimeoutSeconds } from "../../skills/drive-pr/scripts/lib/driver/settings.ts";
import { receiptJson, type TickReceipt } from "../receipts.ts";
import type { ClaimedItem, DrivenPr, RepoReport, WantedItem } from "./types.ts";
import { type PrLinkText, workLinks } from "./work-links.ts";
import type { IssueKeys } from "../../skills/do-item/scripts/lib/tracker/keys.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";

type VisibilityTracker = Pick<Tracker, "sharesVisibility">;
import { parseMs } from "../../shared/time.ts";
import { withIncidents } from "./line-anomalies.ts";

/** Copy the outcome log's new rows into its month files; false, with the reason on the receipt, when the copy failed. */
export function copyLog(receipt: TickReceipt): boolean {
  try {
    exportLog();
    return true;
  } catch (error) {
    receipt.logCopyFailed = `the outcome log's month files were not brought up to date, and the next tick copies the rows again: ${failureText(error)}`;
    return false;
  }
}

function issuePrioritiesOf(tracked: {
  pickups: WantedItem[];
}): Map<string, string | number | null> {
  const priorities = new Map<string, string | number | null>();
  for (const pickup of tracked.pickups) {
    const priority = pickup.queueIssue?.priority;
    if (typeof priority === "number" && Number.isFinite(priority))
      priorities.set(pickup.key, priority);
  }
  return priorities;
}

function blockingRelations(
  pickup: WantedItem | undefined,
): readonly { type: string; issue: string }[] {
  const relations = (
    pickup?.queueIssue as
      | { relations?: readonly { type: string; issue: string }[] | null }
      | undefined
  )?.relations;
  return (relations ?? []).filter((relation) => relation.type === "blocks");
}

const QUALIFIED_ISSUE = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#/;

/** The repository that owns a related tracker item: a qualified key names it, else the tracker's own repository. */
function holdRepoOf(
  slug: string,
  issueRepository: string | null | undefined,
  issue: string,
): string {
  const qualified = QUALIFIED_ISSUE.exec(issue);
  return qualified !== null
    ? (qualified[1] as string)
    : (issueRepository ?? slug);
}

function holdRefOf(
  slug: string,
  issueRepository: string | null | undefined,
  tracker: VisibilityTracker | null | undefined,
  sourceKey: string,
  relation: { issue: string },
  byKey: ReadonlyMap<string, WantedItem>,
): DependencyHoldRef {
  const target = byKey.get(relation.issue);
  const shared =
    tracker?.sharesVisibility?.(sourceKey, relation.issue) === true;
  return {
    repo: holdRepoOf(slug, issueRepository, relation.issue),
    item: relation.issue,
    title: shared ? (target?.title ?? null) : null,
    url: shared ? (target?.url ?? null) : null,
    source: "tracker-blocks",
  };
}

function holdsForPr(
  slug: string,
  issueRepository: string | null | undefined,
  tracker: VisibilityTracker | null | undefined,
  pr: number,
  links: ReturnType<typeof workLinks>,
  byKey: ReadonlyMap<string, WantedItem>,
): DependencyHoldRef[] {
  const keys = links.itemsOf(pr) ?? [];
  return keys.flatMap((key) =>
    blockingRelations(byKey.get(key)).map((relation) =>
      holdRefOf(slug, issueRepository, tracker, key, relation, byKey),
    ),
  );
}

function dependencyHoldsOf(
  repo: { slug: string } | null,
  forge: { open: ReadonlyArray<{ number: number }> },
  drives: readonly DrivenPr[],
  tracked: {
    pickups: WantedItem[];
    tracker?: VisibilityTracker | null;
    issueRepository?: string | null;
  },
  links: ReturnType<typeof workLinks> | null,
): Map<number, DependencyHoldRef[]> {
  const holds = new Map<number, DependencyHoldRef[]>();
  if (repo === null || links === null) return holds;
  const byKey = new Map(tracked.pickups.map((p) => [p.key, p]));
  const prs = new Set([
    ...forge.open.map((p) => p.number),
    ...drives.map((d) => d.number),
  ]);
  for (const pr of prs) {
    const found = holdsForPr(
      repo.slug,
      tracked.issueRepository,
      tracked.tracker,
      pr,
      links,
      byKey,
    );
    if (found.length > 0) holds.set(pr, found);
  }
  return holds;
}

function roundEvidenceOf(
  drives: readonly DrivenPr[],
): Map<number, readonly LedgerRoundObservation[]> {
  const evidence = new Map<number, readonly LedgerRoundObservation[]>();
  for (const drive of drives) {
    const raw = drive.evidence.roundEvidence;
    if (typeof raw !== "string" || raw === "") continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) continue;
      const entries = parsed.filter(isRoundObservation);
      if (entries.length > 0) evidence.set(drive.number, entries);
    } catch {
      // A ledger's round evidence that does not parse is left unknown.
    }
  }
  return evidence;
}

/** What a repository's reads add to its report for the line: its drives, each other target's title and link, its tracker, and, where `repo` names how its branches are named, what links its open pull requests to its items. */
export function lineInputOf(
  drives: DrivenPr[],
  forge: {
    ok?: boolean;
    openReadable?: boolean;
    disputed?: ReadonlySet<number>;
    open: ReadonlyArray<{ number: number; url: string; title: string }>;
    merged: ReadonlyArray<{ number: number; url: string; title: string }>;
    linkTexts?: PrLinkText[];
  },
  tracked: {
    pickups: WantedItem[];
    claimed: ClaimedItem[] | null;
    keys?: IssueKeys | null;
    adapter?: string | null;
    issueRepository?: string | null;
    tracker?: VisibilityTracker | null;
  },
  sessions: SessionsReport,
  repo: { slug: string; branchPattern: string } | null = null,
): RepoLineInput {
  const { keys, adapter } = tracked;
  const open = forge.open.map((p) => p.number);
  const links =
    repo === null || keys == null || forge.linkTexts === undefined
      ? null
      : workLinks(forge.linkTexts, {
          keys,
          branchPattern: repo.branchPattern,
          repository: repo.slug,
          issueRepository: tracked.issueRepository ?? null,
        });
  return {
    drives,
    open: forge.ok === false ? null : open,
    ...(forge.ok === false && forge.openReadable === true
      ? { openBeforeForgeFailure: open }
      : {}),
    ...(forge.disputed === undefined ? {} : { disputedDrives: forge.disputed }),
    claimsUnread: tracked.claimed === null,
    known: [
      ...[...forge.open, ...forge.merged].map((p) => ({
        target: `PR #${p.number}`,
        title: p.title,
        url: p.url,
      })),
      ...tracked.pickups.map((p) => ({
        target: p.key,
        title: p.title,
        url: p.url,
      })),
      ...(tracked.claimed ?? []).map((c) => ({
        target: c.key,
        title: c.title,
        url: c.url ?? null,
      })),
    ],
    sessions,
    ...(adapter === undefined
      ? {}
      : {
          tracker:
            adapter === null
              ? null
              : {
                  adapter,
                  ...(tracked.issueRepository == null
                    ? {}
                    : { repository: tracked.issueRepository }),
                },
        }),
    links,
    issuePriorities: issuePrioritiesOf(tracked),
    dependencyHolds: dependencyHoldsOf(repo, forge, drives, tracked, links),
    prRoundEvidence: roundEvidenceOf(drives),
  };
}

/** What the state database holds for a repository's line. */
function storedFor(slug: string): RepoStored {
  const db = stateDb();
  return {
    nudges: [...readNudges(slug).values()],
    holds: db
      .query("SELECT pr, area, leader, since FROM holds WHERE repo = ?")
      .all(slug) as HoldSeen[],
    // When each cause was first told, on whichever channel told it first.
    notified: firstSends(db, slug),
  };
}

export function accountsOf(
  machine: Pick<MachineConfig, "accounts" | "wallBackoffMs" | "workers">,
  records: ReadRecord[],
  nowMs: number,
  codexOptIn: CodexOptIn,
  weights?: import("./local-weights.ts").AccountWeights,
  drivers: readonly HostDriver[] = [],
  root?: string,
  workerRoot?: string,
): LineAccount[] {
  const refused = notAdmitted(
    machine.accounts,
    passTimeoutSeconds(),
    codexOptIn,
  );
  const roles = Object.entries(machine.workers?.roles ?? {});
  const accounts = slotTable(
    machine.accounts,
    records,
    nowMs,
    root,
    weights,
    drivers,
    machine.wallBackoffMs,
    workerRoot,
  ).map((slots): LineAccount => {
    const account = slots.account;
    const { name, provider, outsideConsumers, reserve } = account;
    const harness = accountHarness(account);
    const refusal = refused.find((r) => r.account === name)?.reason ?? null;
    return {
      name,
      vendor: account.vendor,
      ...(provider === undefined ? {} : { provider: provider.provider }),
      billing: provider?.billing ?? "subscription",
      ...(harness === undefined ? {} : { harness }),
      ...(provider?.model === undefined ? {} : { model: provider.model }),
      ...(slots.spend == null ? {} : { spendCap: lineSpendCap(slots.spend) }),
      workerRoles: roles
        .filter(([, role]) => role.accounts.includes(name))
        .map(([role]) => role),
      weight: weightReport(slots, refusal),
      cap: account.maxPerAccount,
      ...(account.reserveForWorkers === undefined
        ? {}
        : { reserveForWorkers: account.reserveForWorkers }),
      held: slots.held,
      dispatchHeld: slots.held,
      // The one lease read the table made, not a second one: two could
      // disagree within one line build.
      ...(slots.workerLeasesUnread === undefined
        ? { workerHeld: workerSlotsHeld(slots) }
        : { workerLeasesUnread: slots.workerLeasesUnread }),
      ...narrowing(account),
      ...stageCapPart(slots),
      ...(outsideConsumers === undefined
        ? {}
        : { outsideConsumers: [...outsideConsumers] }),
      ...(reserve === undefined ? {} : { reserve: { ...reserve } }),
      wall:
        slots.wall === null
          ? null
          : { resetAt: slots.wall.resetAt, source: slots.wall.source },
      wallUnrecorded: slots.wallUnrecorded,
      notAdmitted: refusal,
      ...usagePart(account, nowMs, root),
    };
  });
  return accounts;
}

/** The line's drivers, or why they could not be read; nothing for a tick that did not read them. */
function driversPart(
  machine: MachineConfig,
  records: ReadRecord[],
  drivers: HostDrivers | undefined,
):
  | { drivers: LineDriver[] }
  | { driversUnread: string }
  | Record<never, never> {
  if (drivers === undefined) return {};
  if (!drivers.ok) return { driversUnread: drivers.failure.reason };
  return {
    drivers: lineDrivers(
      unrecordedDrivers(machine.accounts, records, drivers.value),
    ),
  };
}

/** Each driver no holding record accounts for, as the line lists it. */
function lineDrivers(drivers: UnrecordedDriver[]): LineDriver[] {
  return drivers.map(
    ({ driver, account, accountReason, startedBy, record }) => ({
      pr: driver.pr,
      worktree: driver.worktree,
      account,
      accountReason,
      identity: driver.identity,
      vendor: driver.vendor,
      startedBy,
      record,
      pid: driver.pid,
      since: driver.since,
      log: driver.log,
    }),
  );
}

/** The line with its parks, and the event rows of the parks that left: the rows and the line that records them as ingested land together. */
function writeWithParks(
  line: LineSnapshot,
  parked: ParkOutcomes,
  receipt: string,
  before: readonly LineNeed[] | null,
  evidence: Omit<LeaveEvidence, "answers">,
  at: string,
): void {
  const db = stateDb();
  inTransaction(db, () => {
    for (const row of parked.rows) insertRow(db, row);
    // The writing tick's own time: a tick that read only some repositories keeps the earlier snapshot's `finishedAt` on the line.
    const nowMs = parseMs(at);
    // Every need the line no longer holds leaves one row, whatever the notify stage did.
    if (before !== null) {
      const ev = { ...evidence, answers: answersFrom(db) };
      settleReceipts(db, evidence.parks);
      insertLeaves(
        db,
        leftNeeds(before, line.needs).map((need) =>
          leaveOf(need, line.needs, ev, at),
        ),
      );
      insertLeaves(db, leftQuestions(before, line.needs, ev, at));
    }
    pruneLeaves(db, nowMs);
    recordNeedRows(db, line.needs, at);
    writeLine(
      {
        ...line,
        parks: parked.parks,
        ingested: parked.ingested,
        settled: readSettled(db, nowMs, line.needs),
      },
      receipt,
    );
  });
}

/** The slugs of the repositories the tick `runId` read whose pull requests did not read (`RepoLineInput.open` is null). */
function pullRequestsUnread(
  line: LineSnapshot,
  runId: string,
  inputs: ReadonlyMap<string, RepoLineInput>,
): Set<string> {
  return new Set(
    line.repos.flatMap((r) =>
      r.slug !== null && r.runId === runId && inputs.get(r.path)?.open === null
        ? [r.slug]
        : [],
    ),
  );
}

/** What the tick did to each target and which pull requests the forge listed open, for the needs that left. */
function leaveEvidence(
  reports: readonly RepoReport[],
  inputs: Map<string, RepoLineInput>,
  parked: ParkOutcomes,
  apply: boolean,
): Omit<LeaveEvidence, "answers"> {
  return {
    parks: parked.left,
    answered: reports.flatMap(({ slug, path }) =>
      slug === null
        ? []
        : (inputs.get(path)?.drives ?? []).flatMap((d) =>
            (d.answeredParks ?? []).map((park) => ({
              ...park,
              repo: slug,
              target: `PR #${d.number}`,
            })),
          ),
    ),
    // Only what `--apply` did counts: a dry run plans actions it does not take, and a hold label withholds a target's.
    actions: reports.flatMap((r) =>
      r.slug === null || !apply
        ? []
        : r.actions
            .filter((a) => !(r.withheld ?? []).includes(a.target))
            .filter((a) => a.stage !== "notify" || a.steward !== undefined)
            .map((a) => ({
              repo: r.slug as string,
              target: a.target,
              stage: a.stage,
              reason: a.reason,
              ...(a.steward === undefined ? {} : { steward: a.steward.id }),
            })),
    ),
    open: new Map(
      reports.flatMap((r) =>
        r.slug === null
          ? []
          : [[r.slug, inputs.get(r.path)?.open ?? null] as const],
      ),
    ),
  };
}

/** Each repository the tick read, as the park outcomes compare it: its owner flag, its open pull requests and its drives. */
function parkRepos(
  receipt: TickReceipt,
  machine: MachineConfig,
  inputs: Map<string, RepoLineInput>,
): ParkRepo[] {
  return receipt.repos.flatMap((report) => {
    const input = inputs.get(report.path);
    if (report.slug === null) return [];
    // A repository whose forge was not read keeps the parks it held.
    return [
      {
        slug: report.slug,
        owner:
          machine.repositories.find((r) => r.path === report.path)?.owner ??
          false,
        open: input?.open ?? null,
        drives: input?.drives ?? [],
        finalParks: input?.finalParks ?? [],
      },
    ];
  });
}

/** Whether `repos` are every repository the machine file lists, and only those. */
function readsTheMachine(machine: MachineConfig, repos: string[]): boolean {
  const listed = new Set(machine.repositories.map((r) => r.path));
  const named = new Set(repos);
  return named.size === listed.size && [...named].every((r) => listed.has(r));
}

/** Add health to the previous snapshot without replacing its state or receipt. */
function addTick(receipt: TickReceipt, sweep: boolean): Outcome<void> {
  const locked = attempt(
    "line-unwritten",
    "the dashboard's recent ticks were not brought up to date",
    () => withLineLocked(() => addTickLocked(receipt, sweep)),
  );
  return locked.ok ? locked.value : locked;
}

function addTickLocked(receipt: TickReceipt, sweep: boolean): Outcome<void> {
  const previous = readLine();
  if (!previous.ok) return previous;
  if (previous.value === null) return ok(undefined);
  const stored = readLineReceipt();
  if (!stored.ok) return stored;
  if (stored.value?.runId !== previous.value.runId)
    return {
      ok: false,
      failure: {
        code: "line-unreadable",
        reason: "the dashboard's line changed while its receipt was read",
      },
    };
  const line = previous.value;
  const receiptText = stored.value.receipt;
  return attempt(
    "line-unwritten",
    "the dashboard's recent ticks were not brought up to date",
    () =>
      writeLine(
        { ...line, ticks: withTick(line.ticks, tickHealthOf(receipt, sweep)) },
        receiptText,
      ),
  );
}

/** A partial tick can keep the earlier machine snapshot and still report its own load. */
function withCurrentLoadSettings<T>(
  previous: Record<string, T> | undefined,
  current: Record<string, T> | undefined,
): Record<string, T> {
  return Object.fromEntries([
    ...Object.entries(previous ?? {}).filter(
      ([key]) => !key.startsWith("load."),
    ),
    ...Object.entries(current ?? {}).filter(([key]) => key.startsWith("load.")),
  ]);
}

/** Explain the local settings that shaped this tick's reported decisions. */
function withSettingReasons(
  line: LineSnapshot,
  receipt: TickReceipt,
  machine: MachineConfig,
): LineSnapshot {
  const priorities = line.localSources?.["priorities.enforce"];
  const withPriorities =
    priorities === undefined
      ? line
      : {
          ...line,
          prioritiesEnforceReason: `priorities.enforce from ${priorities}`,
        };
  const load = receipt.load;
  if (load === undefined) return withPriorities;
  const {
    localSources: previousSources,
    localValues: previousValues,
    ...withoutPreviousSettings
  } = withPriorities;
  const localSources = withCurrentLoadSettings(
    previousSources,
    machine.localSources,
  );
  const localValues = withCurrentLoadSettings(
    previousValues,
    machine.localValues,
  );
  const threshold = machine.localSources?.["load.load_per_core"];
  const enforce = machine.localSources?.["load.enforce"];
  return {
    ...withoutPreviousSettings,
    ...(Object.keys(localSources).length === 0 ? {} : { localSources }),
    ...(Object.keys(localValues).length === 0 ? {} : { localValues }),
    load: {
      ...load,
      ...(enforce === undefined
        ? {}
        : { enforceReason: `load.enforce from ${enforce}` }),
      gauges:
        threshold === undefined
          ? load.gauges
          : load.gauges.map((gauge) =>
              gauge.gauge === "processors"
                ? {
                    ...gauge,
                    line: `${gauge.line} (load.load_per_core from ${threshold})`,
                  }
                : gauge,
            ),
    },
  };
}

/** Keep a partial or failed tick in history, preserving the last complete snapshot. */
export function recordTickHealth(
  receipt: TickReceipt,
  machine: MachineConfig,
): void {
  const added = addTick(
    receipt,
    readsTheMachine(
      machine,
      receipt.repos.map((repo) => repo.path),
    ),
  );
  if (added.ok) return;
  receipt.lineFailed = added.failure.reason;
  receipt.exitStatus = 1;
}

/**
 * Write the line of a finished tick from the machine file. A tick that read
 * every repository replaces the line. One that read only some replaces their
 * part of the line and keeps every other repository's from the line before
 * (`line-merge.ts`), among them one whose report brought nothing, whose
 * part the line's first write holds none of; it also writes the machine's part (the accounts, the
 * line's own tick, the receipt beside it) when the timer asked it for every
 * repository and another tick held the rest, and leaves that part as it was
 * when a wake-up asked it for a few. One that read none of them, and was
 * not asked for every repository, adds itself to the line's recent ticks and
 * leaves the rest. The tick's own work is done
 * and depends on none of this, so what throws here, a bug included, becomes
 * the reason on the receipt rather than a stop.
 */
export function writeTickLine(
  receipt: TickReceipt,
  tick: {
    machine: MachineConfig | null;
    /** The repositories the tick was asked for. */
    asked: string[];
    /** Those it read: the asked ones another tick did not hold. */
    repos: string[];
    records: ReadRecord[];
    inputs: Map<string, RepoLineInput>;
    /** The admission decision the tick launched under, so line and launches agree. */
    codexOptIn: CodexOptIn;
    weights?: import("./local-weights.ts").AccountWeights | undefined;
    /** The host's live drivers, as the tick read them. */
    drivers?: HostDrivers | undefined;
  },
): void {
  const { machine } = tick;
  if (machine === null) return;
  // The report and the dashboard both say when a probe runs slower than configured;
  // a last run's cost that did not read leaves the needs the tick before raised.
  const floors = raisedProbes(machine);
  if (floors !== undefined) receipt.probeFloors = floors;
  const listed = new Set(machine.repositories.map((r) => r.path));
  const reports = receipt.repos.filter((r) => listed.has(r.path));
  const whole = readsTheMachine(machine, tick.repos);
  const writesMachine = whole || readsTheMachine(machine, tick.asked);
  // A timer tick that found every repository held still writes the machine's part: it is the timer's heartbeat.
  if (!writesMachine && reports.length === 0) {
    recordTickHealth(receipt, machine);
    return;
  }
  const storage = writesMachine ? readStateStorage() : undefined;
  const locked = attempt(
    "line-unwritten",
    "the dashboard's line was not written, so it keeps showing the tick before",
    () => withLineLocked(() => writeKept(receipt, tick, whole, storage)),
  );
  if (locked.ok) return;
  receipt.lineFailed = locked.failure.reason;
  receipt.exitStatus = 1;
}

/** What the ledger gave the tick, as the line takes it: a finding the ledger did not give is left out. */
function ledgerFindingsOf(
  receipt: TickReceipt,
): Pick<LineInput, "quotaRisks" | "failingCallers" | "probeFloors"> {
  return {
    ...(receipt.probeFloors === undefined
      ? {}
      : { probeFloors: receipt.probeFloors }),
    ...(receipt.quotaRisks === undefined
      ? {}
      : { quotaRisks: receipt.quotaRisks }),
    ...(receipt.failingCallers === undefined
      ? {}
      : { failingCallers: receipt.failingCallers }),
  };
}

/** Refresh host health notices when this tick supplies the dashboard's current receipt. */
function updateHostHealthNeeds(
  line: LineSnapshot,
  previous: readonly LineNeed[],
  storage: ReturnType<typeof readStateStorage> | undefined,
  receipt: TickReceipt,
): void {
  if (storage !== undefined) {
    line.needs = [
      ...line.needs.filter((need) => need.cause !== "state-storage"),
      ...stateStorageNeeds(storage, previous, receipt.finishedAt),
    ];
  }
  line.needs = line.needs.filter(
    (need) =>
      need.repo !== "host" ||
      (need.target !== "hub-version" && need.target !== "hub-unreachable"),
  );
  const hub = receipt.hub;
  if (hub === undefined) return;
  const incompatible = hub.code === "incompatible-version";
  if (!incompatible && hub.needsAttention !== true) return;
  line.needs.push({
    cause: "calls-failing",
    act: "Investigate",
    stage: "steer",
    repo: "host",
    target: incompatible ? "hub-version" : "hub-unreachable",
    title: incompatible
      ? "Hub and dispatcher versions are too far apart"
      : "Hub unavailable for 30 minutes",
    reason: incompatible
      ? "Update the older Jig installation to fall within the 60-day compatibility window."
      : "Restore the hub or run jig hub release-owner for a repository that needs a local owner.",
    since: hub.since,
    pr: null,
    item: null,
    url: null,
    workspaces: [],
    decisions: [],
    notified: null,
  });
}

/** Notification outcomes for shared-account quota needs from this tick's reports. */
function sharedAccountNotified(
  reports: readonly RepoReport[],
  finishedAt: string,
): Map<string, import("./dashboard-contract.ts").LineNotified> {
  const map = new Map<string, import("./dashboard-contract.ts").LineNotified>();
  for (const report of reports) {
    for (const n of report.notifications) {
      if (n.cause !== "shared-account-quota") continue;
      map.set(n.key, {
        at: n.outcome === "sent" || n.outcome === "already" ? finishedAt : null,
        outcome: n.outcome,
        workspace: n.workspace,
        ...(n.outcome === "waits" || n.outcome === "lost"
          ? { detail: n.detail }
          : {}),
      });
    }
  }
  return map;
}

/** The merge of the line before with this tick's, read and written under the line's write lock. */
function writeKept(
  receipt: TickReceipt,
  tick: Parameters<typeof writeTickLine>[1],
  whole: boolean,
  storage: ReturnType<typeof readStateStorage> | undefined,
): void {
  const { machine, records } = tick;
  if (machine === null) return;
  const reports = receipt.repos.filter((r) =>
    machine.repositories.some((m) => m.path === r.path),
  );
  const kept = keptMachine(
    whole,
    whole || readsTheMachine(machine, tick.asked),
    receipt.startedAt,
  );
  if (!kept.ok) {
    receipt.lineFailed = kept.failure.reason;
    receipt.exitStatus = 1;
    return;
  }
  const { before, receiptText } = kept.value;
  const written = attempt(
    "line-unwritten",
    "the dashboard's line was not written, so it keeps showing the tick before",
    () => {
      const built = readBy(
        buildLine({
          runId: receipt.runId,
          startedAt: receipt.startedAt,
          finishedAt: receipt.finishedAt,
          exitStatus: receipt.exitStatus,
          apply: receipt.apply,
          applyWithheld: receipt.applyWithheld ?? null,
          plugin: pluginVersion(),
          timeZone: hostTimeZone(),
          machine,
          reports,
          inputs: tick.inputs,
          stored: storedFor,
          records,
          accounts: accountsOf(
            machine,
            records,
            parseMs(receipt.finishedAt),
            tick.codexOptIn,
            tick.weights,
            driversOf(tick.drivers),
          ),
          hostDrivers: driversPart(machine, records, tick.drivers),
          lastAccount: lastAccount(records),
          previousNeeds: before?.needs ?? [],
          ...ledgerFindingsOf(receipt),
          recentTicksMs: before?.recentTicksMs ?? [],
        }),
        receipt.runId,
        receipt.startedAt,
      );
      built.needs.push(
        ...accountStartupNeeds(machine.accounts),
        ...creditNeeds(machine.accounts),
        ...sharedAccountQuotaNeeds(
          machine.accounts,
          parseMs(receipt.finishedAt),
          machine.wallBackoffMs,
          undefined,
          sharedAccountNotified(reports, receipt.finishedAt),
        ),
      );
      const fresh = lineEvidence(built, before, {
        reports,
        inputs: tick.inputs,
        at: receipt.finishedAt,
      });
      if (fresh.defect !== undefined) {
        receipt.defect ??= fresh.defect;
        receipt.completed = false;
        receipt.exitStatus = 1;
      }
      // Even a whole tick merges: another tick may have written a newer part since this one read.
      // A first write leaves the part of a report that brought nothing out: there is no earlier part to keep.
      // A tracker the tick had no credential for leaves its repositories' tracker part as last read with one.
      const trackerKept = keepTrackerPart(
        withLastSlugs(
          before === null
            ? withoutUnreadParts(fresh.line)
            : mergeLine(
                before,
                fresh.line,
                machine.repositories,
                receiptText === null ? "fresh" : "kept",
              ),
          before,
        ),
        before,
        {
          runId: receipt.runId,
          systems: keylessSystems(receipt),
          only: keylessRepos(receipt),
        },
      );
      // A repository whose pull requests did not read keeps the follow-up needs the line before held.
      const line = keepFollowupNeeds(
        trackerKept,
        before,
        pullRequestsUnread(trackerKept, receipt.runId, tick.inputs),
      );
      if (receiptText === null)
        updateHostHealthNeeds(line, before?.needs ?? [], storage, receipt);
      // Some host-level producers run after buildLine and after the partial
      // read merge. Categorize and fold the final snapshot, not only its
      // initial repository-derived portion.
      line.needs = withIncidents(line.needs);
      const ticks = withTick(before?.ticks, tickHealthOf(receipt, whole));
      const listedSlugs = identifiedSlugs(line, before, machine.repositories);
      const slugsOf = (current: boolean): Set<string> =>
        current
          ? new Set(
              line.repos.flatMap((r) =>
                r.slug === null || r.runId !== receipt.runId ? [] : [r.slug],
              ),
            )
          : listedSlugs;
      const accepted = slugsOf(true);
      const parked = withUnreadRepos(
        parkOutcomes(
          parkRepos(receipt, machine, tick.inputs).filter((r) =>
            accepted.has(r.slug),
          ),
          before ?? {},
          receipt.finishedAt,
        ),
        accepted,
        slugsOf(false),
        before ?? {},
      );
      writeWithParks(
        withSettingReasons({ ...line, ticks }, receipt, machine),
        parked,
        receiptText ?? receiptJson(receipt),
        before?.needs ?? null,
        leaveEvidence(reports, tick.inputs, parked, receipt.apply),
        receipt.finishedAt,
      );
    },
  );
  if (written.ok) return;
  receipt.lineFailed = written.failure.reason;
  receipt.exitStatus = 1;
}

/**
 * The line before this tick's, and, when this tick does not write the
 * machine's part (`writes` false), the receipt kept beside that line, which
 * the line keeps too. A tick that read only some repositories (`whole`
 * false) needs the line before to keep the others' parts, so one that does
 * not read fails it.
 */
function keptMachine(
  whole: boolean,
  writes: boolean,
  startedAt: string,
): Outcome<{ before: LineSnapshot | null; receiptText: string | null }> {
  const previous = readLine();
  if (!previous.ok)
    return whole ? ok({ before: null, receiptText: null }) : previous;
  const before = previous.value;
  // A line whose tick started after this one holds the newer machine part: keep it.
  const newer = before !== null && before.startedAt > startedAt;
  if ((writes && !newer) || before === null)
    return ok({ before, receiptText: null });
  const stored = readLineReceipt();
  if (!stored.ok) return stored;
  if (stored.value?.runId !== before.runId)
    return {
      ok: false,
      failure: {
        code: "line-unreadable",
        reason: "the dashboard's line changed while its receipt was read",
      },
    };
  return ok({ before, receiptText: stored.value.receipt });
}
