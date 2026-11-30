/**
 * The change probe: what wakes a repository's tick when something changed
 * on the forge (a review, a comment, a label a person adds, a push, a
 * check that ends, a merge, a close), rather than waiting for the next
 * sweep. At its interval (`change_probe`, a minute by default, raised to
 * its floor) its own timer runs `jig dispatch probe --apply`,
 * which reads every repository the machine file dispatches, in one forge
 * GraphQL request before pagination for each forge credential the host
 * reads them with (`change-probe-credentials.ts`, `change-probe-github.ts`),
 * compares what it read with what the last
 * probe saw, and wakes (`wake-tick.ts`, under `shared/wake.ts`'s rule) only
 * the repositories where something changed. A run with no change starts
 * no tick. A probe that cannot read the forge wakes nothing, keeps what it
 * saw and says why; the sweep runs on its own timer whatever the probe does.
 *
 * What it compares, keyed by repository and number (`slug#number`):
 *
 * - **Updated.** Every pull request and each served pickup repository’s
 *   issues updated inside the window, with their `updatedAt`. An update
 *   the last probes did not see, or saw at
 *   an earlier time, changed. A run's window starts `PROBE_OVERLAP_MS`
 *   before its quota owner's last read, so a change the forge's search index reports late is
 *   still found, and the probe keeps every time it saw inside the window,
 *   so nothing it saw already counts twice.
 * - **Checks.** Each open pull request's head commit and the state of its
 *   checks. One whose head or state differs from the last probe's changed.
 *
 * A first probe, with nothing seen before, reads the last minute; the first
 * run of a quota owner the kept state holds no time for reads from the last
 * probe's time.
 *
 * What it keeps is one file, `probe/state.json` under the dispatcher's
 * state directory, written only by a probe that woke what it found (a run
 * without `--apply` writes nothing): the time of the last probe, when each
 * quota owner's run last read (each owner's window starts from its own), what
 * it saw, what that run cost on each quota owner's allowance, and each
 * checkout's forge repository, read again once a day.
 *
 * **In the budget.** Every request is the probe's (`inProbe`): recorded in
 * the cost ledger under the caller `probe` and admitted after the forge's
 * hold and the dispatcher's floor against the probe share of the quota
 * owner of the credential it reads with (`shared/outbound/probe-share.ts`).
 * A credential's run refused for a rate limit skips that credential only:
 * its repositories wake nothing and keep what the last probe saw, and the
 * report says why; with every credential's run refused, the probe wakes
 * nothing, keeps the state and says why (`refused`). The sweep finds what
 * a skipped run did not. An applying probe also keeps to the floor under
 * its interval (`probe-floor.ts`), from the last run's cost on each quota
 * owner's allowance, the largest binding: where that floor is above
 * the configured interval, one that starts less than `FLOOR_SLACK` of it
 * after the last run asks nothing and says when it may (`waiting`), so a
 * run that grew past its estimate slows the next whatever timer runs it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { errnoCode } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { releaseHolder, takeHolder } from "../../shared/wake.ts";
import { stateRoot } from "../receipts.ts";
import type { MachineConfig } from "./machine-config.ts";
import { forgeProbeMs } from "./probe-config.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import {
  DEFAULT_PROBE_SHARE,
  inProbe,
} from "../../shared/outbound/probe-share.ts";
import {
  floorSeconds,
  forgeSpends,
  type ObservedForgeSpend,
  type ObservedForgeSpends,
} from "./probe-floor.ts";
import {
  type CredentialReport,
  credentialReports,
  earliestSince,
  keepRefused,
  keepUnseen,
  lastRead,
  mergedRead,
  type ProbeCredential,
  type ProbeRefusal,
  probeGroups,
  readGroups,
  readsAfter,
  readsForAfter,
  SIGNED_IN,
  spendsAfter,
} from "./change-probe-credentials.ts";

/** How far before the last probe a probe's window starts. */
export const PROBE_OVERLAP_MS = 10 * 60_000;
/** The window of a probe with nothing seen before. */
export const FIRST_WINDOW_MS = 60_000;
/** The longest window after a gap in the probes: past it, the sweep has read the repositories. */
const MAX_WINDOW_MS = 60 * 60_000;
/** How long a checkout's forge repository is kept before it is read again. */
const SLUG_TTL_MS = 24 * 3_600_000;
/**
 * The part of its floor an applying probe waits after the last run: a
 * timer's own slack never skips a run the installed interval allows, and
 * the probe share holds the hour's total.
 */
export const FLOOR_SLACK = 0.75;

/** A pull request or issue the forge reports updated inside the window. */
export interface ChangedPr {
  slug: string;
  number: number;
  updatedAt: string;
}

/** An open pull request's head commit and the state of its checks (`NONE` without any), and of each check. */
export interface OpenPr {
  slug: string;
  number: number;
  head: string;
  checks: string;
  /** A digest of each check's name and result, so one check ending moves it while the aggregate `checks` stays. */
  detail: string;
}

/** What one probe read from the forge. */
export interface ProbeRead {
  changed: ChangedPr[];
  open: OpenPr[];
  /** The repositories the account it read with cannot see. */
  unseen: string[];
  /** The calls made, and what the forge charged for them in its own units. */
  calls: number;
  cost: number;
  remaining: number | null;
}

/** The forge reads the probe makes; GitHub's is `githubProbeForge`. */
export interface ProbeForge {
  /** The forge repository (`owner/name`) the checkout at `path` belongs to. */
  slug(path: string): Promise<Outcome<string, "unreadable">>;
  /**
   * Whose allowance a run addressing the repository `slug` spends; `null`,
   * or a forge without it, when nothing tells the accounts apart: every
   * repository is then read in one run as the signed-in account.
   */
  credential?(slug: string): Promise<ProbeCredential | null>;
  /**
   * Updated pull requests and open checks for `slugs`, plus updated issues
   * for `pickups`, read as the account a run addressing the repository
   * `scope` spends; the signed-in account's with `null` or none.
   */
  search(
    slugs: readonly string[],
    since: string,
    pickups: readonly string[],
    scope?: string | null,
  ): Promise<Outcome<ProbeRead, "unreadable">>;
}

/** What a probe keeps for the next one. */
export interface ProbeState {
  v: 1;
  /** When the last probe that woke what it found read the forge, in epoch milliseconds: the time its floor counts from. */
  probedAt: number;
  /**
   * When each quota owner's run last read, by owner key, in epoch
   * milliseconds: a skipped owner keeps its time from before; absent from
   * older state, where every owner reads from `probedAt`.
   */
  probedBy?: Record<string, number>;
  /** When each repository was last successfully read, retained across account discovery changes. */
  probedFor?: Record<string, number>;
  /** Each pull request or issue seen updated inside the window: `slug#number` to its `updatedAt`. */
  updated: Record<string, string>;
  /** Each open pull request's head and checks: `slug#number` to `<head> <state> <digest of each check>`. */
  checks: Record<string, string>;
  /** Each checkout's forge repository, and when it was read. */
  slugs: Record<string, { slug: string; at: number }>;
  /**
   * What that probe's search cost in GraphQL points, the largest of its
   * quota owners' costs, which an earlier release reads as the whole
   * probe's; absent from older state.
   */
  spend?: ObservedForgeSpend;
  /** What each quota owner's run cost, by owner key; read from `spend` as the signed-in account's in older state. */
  spends?: ObservedForgeSpends;
}

/** The probe's directory under the dispatcher's state directory: its state file, and its job's launcher and logs. */
export function probeRoot(root = stateRoot()): string {
  return join(root, "probe");
}

const statePath = (dir: string) => join(dir, "state.json");

function stringMap(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  return entries.every(([, v]) => typeof v === "string")
    ? (Object.fromEntries(entries) as Record<string, string>)
    : null;
}

/** The furthest from the epoch a moment can be, in milliseconds: 10^8 days. */
const LAST_TIME_MS = 8.64e15;

/** Whether `value` is a time a moment can hold, in epoch milliseconds. */
function isTime(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= LAST_TIME_MS
  );
}

/** The kept state; `null` when there is none. One that does not read is a failure, for the caller to start over from. */
export function readProbeState(
  dir: string,
): Outcome<ProbeState | null, "unreadable"> {
  let text: string;
  try {
    text = readFileSync(statePath(dir), "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return ok(null);
    return failed("unreadable", `${statePath(dir)} does not read`, error);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return failed("unreadable", `${statePath(dir)} is not JSON`);
  }
  const updated = isRecord(value) ? stringMap(value.updated) : null;
  const checks = isRecord(value) ? stringMap(value.checks) : null;
  const slugs = isRecord(value) && isRecord(value.slugs) ? value.slugs : null;
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    !isTime(value.probedAt) ||
    updated === null ||
    checks === null ||
    slugs === null ||
    !Object.values(slugs).every(
      (s) => isRecord(s) && typeof s.slug === "string" && isTime(s.at),
    )
  )
    return failed("unreadable", `${statePath(dir)} is not a probe's state`);
  return ok({
    v: 1,
    probedAt: value.probedAt,
    ...probedByOf(value.probedBy),
    ...probedForOf(value.probedFor),
    updated,
    checks,
    slugs: slugs as ProbeState["slugs"],
    ...spendsOf(value.spend, value.spends),
  });
}

/** Each owner's last read time, left out when it is not a map; an entry a moment cannot hold is dropped. */
function probedByOf(value: unknown): { probedBy?: Record<string, number> } {
  if (!isRecord(value)) return {};
  return {
    probedBy: Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, number] =>
        isTime(entry[1]),
      ),
    ),
  };
}

/** Each repository's last read time, left out when a legacy state has none. */
function probedForOf(value: unknown): { probedFor?: Record<string, number> } {
  if (!isRecord(value)) return {};
  return {
    probedFor: Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, number] =>
        isTime(entry[1]),
      ),
    ),
  };
}

/** A kept run's cost, `null` when it does not read. */
function spendOf(value: unknown): ObservedForgeSpend | null {
  if (!isRecord(value)) return null;
  const { points, requests, account } = value;
  if (
    typeof points !== "number" ||
    typeof requests !== "number" ||
    points < 0 ||
    requests < 0
  )
    return null;
  return typeof account === "string"
    ? { points, requests, account }
    : { points, requests };
}

/** The kept costs: each owner's, else an older state's one cost as the signed-in account's; left out when none reads. */
function spendsOf(
  spend: unknown,
  spends: unknown,
): { spend?: ObservedForgeSpend; spends?: ObservedForgeSpends } {
  const total = spendOf(spend);
  const owners = isRecord(spends)
    ? Object.entries(spends).flatMap(([owner, value]) => {
        const read = spendOf(value);
        return read === null ? [] : [[owner, read] as const];
      })
    : [];
  const each: ObservedForgeSpends | undefined =
    owners.length > 0
      ? Object.fromEntries(owners)
      : total === null
        ? undefined
        : { [SIGNED_IN]: total };
  return {
    ...(total === null ? {} : { spend: total }),
    ...(each === undefined ? {} : { spends: each }),
  };
}

/** What the forge's last applied probe cost on each quota owner's allowance, from the kept state under `dir`; `null` before any; a state that does not read is a failure. */
export function observedForgeSpends(
  dir: string = probeRoot(),
): Outcome<ObservedForgeSpends | null, "unreadable"> {
  const kept = readProbeState(dir);
  return kept.ok ? ok(kept.value?.spends ?? null) : kept;
}

/** Keep `state`, whole: written beside the file and renamed over it. */
function writeProbeState(
  dir: string,
  state: ProbeState,
): Outcome<void, "unwritten"> {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = `${statePath(dir)}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(temporary, statePath(dir));
    return ok(undefined);
  } catch (error) {
    return failed("unwritten", `${statePath(dir)} was not written`, error);
  }
}

/** Where a run at `now` starts reading, from when its quota owner's run last read (`null` for never), in epoch milliseconds. */
function windowStart(last: number | null, now: number): number {
  if (last === null) return now - FIRST_WINDOW_MS;
  return Math.max(last - PROBE_OVERLAP_MS, now - MAX_WINDOW_MS);
}

/** An ISO time to the second, as the forge's search takes it. */
export function searchTime(ms: number): string {
  return isoFromMs(ms).replace(/\.\d{3}Z$/, "Z");
}

type Changes = Map<string, string[]>;

/** What changed, by repository, and what the next probe compares with. */
interface Decision {
  /** Each repository that changed, with what changed on it. */
  changes: Changes;
  updated: Record<string, string>;
  checks: Record<string, string>;
}

function note(changes: Changes, slug: string, what: string): void {
  changes.set(slug, [...(changes.get(slug) ?? []), what]);
}

/**
 * The pull requests updated since the last probe saw them, into `changes`,
 * and the update times the next probe compares with: those inside its
 * window, which starts `PROBE_OVERLAP_MS` before `now`.
 */
function updatedSince(
  seen: Record<string, string>,
  read: readonly ChangedPr[],
  now: number,
  changes: Changes,
): Record<string, string> {
  const floor = now - PROBE_OVERLAP_MS;
  const kept = Object.entries(seen).filter(([, at]) => parseMs(at) >= floor);
  const updated: Record<string, string> = Object.fromEntries(kept);
  for (const pr of read) {
    const key = `${pr.slug}#${pr.number}`;
    const at = parseMs(pr.updatedAt);
    const before = seen[key] === undefined ? null : parseMs(seen[key]);
    if (before !== null && at <= before) continue;
    note(changes, pr.slug, `#${pr.number} updated ${pr.updatedAt}`);
    if (at >= floor) updated[key] = pr.updatedAt;
  }
  return updated;
}

/** The open pull requests whose head or checks moved since the last probe, into `changes`; and each one's now. */
function checksMoved(
  seen: Record<string, string>,
  read: readonly OpenPr[],
  changes: Changes,
): Record<string, string> {
  const checks: Record<string, string> = {};
  for (const pr of read) {
    const key = `${pr.slug}#${pr.number}`;
    checks[key] = `${pr.head} ${pr.checks} ${pr.detail}`;
    const before = seen[key];
    if (before === undefined || before === checks[key]) continue;
    note(
      changes,
      pr.slug,
      before.split(" ")[0] === pr.head
        ? `#${pr.number} checks ${pr.checks}${before.split(" ")[1] === pr.checks ? " (a check moved)" : ""}`
        : `#${pr.number} head ${pr.head.slice(0, 7)}`,
    );
  }
  return checks;
}

/** Compare `read` with what the last probe saw; with nothing seen before, everything the window holds changed. */
function decide(
  previous: ProbeState | null,
  read: ProbeRead,
  now: number,
): Decision {
  const changes: Changes = new Map();
  const updated = updatedSince(
    previous?.updated ?? {},
    read.changed,
    now,
    changes,
  );
  const checks = checksMoved(previous?.checks ?? {}, read.open, changes);
  return { changes, updated, checks };
}

/** One repository the probe would wake: its checkouts, what changed, and what each wake did. */
export interface ProbeChange {
  slug: string;
  paths: string[];
  what: string[];
  /** With `--apply`: per checkout, how the wake went, or why it failed. */
  woke?: Record<string, string>;
}

/** What one probe did. */
export interface ProbeReport {
  /** `refused`: every credential's run was refused for a rate limit; `waiting`: too soon after the last run for its floor. */
  status: "off" | "probed" | "busy" | "refused" | "waiting";
  /** Why a request was refused, and when it clears (ISO); with `refused` only, the first credential's. */
  refused?: ProbeRefusal;
  /** The floor that held the run back, and when the next may start (ISO); with `waiting` only. */
  waiting?: { floorSeconds: number; next: string };
  /** The repositories it read. */
  probed: string[];
  /** Where the earliest window of its runs started; each credential's own is in `credentials`. */
  since: string | null;
  /** Checkouts whose forge repository did not read, and why: their changes wait for the sweep. */
  unresolved: { path: string; reason: string }[];
  /** The repositories not visible to the account their run read with, every credential's together. */
  unseen: string[];
  changes: ProbeChange[];
  /** Each forge credential's run: what it read, or why it was skipped. */
  credentials?: CredentialReport[];
  /** Why the kept state was started over, when it did not read. */
  restarted?: string;
  /** Why what this probe saw was not kept, when it was not: the next probe compares with the last state kept. */
  unkept?: string;
  /** Every credential's runs together: the calls and the cost summed, the least known remaining. */
  calls: number;
  cost: number;
  remaining: number | null;
}

/** What a probe needs: the clock, the forge, how it wakes a tick, and where it keeps its state. */
export interface ProbeDeps {
  clock?: Pick<Clock, "now">;
  forge: ProbeForge;
  /** Wakes the tick of the checkout at `path`, saying why; with `--apply` only. */
  wake(path: string, reason: string): Promise<Outcome<string, "failed">>;
  dir?: string;
}

/** The forge repository of each checkout, from the kept state while fresh, else read again. */
async function slugs(
  paths: readonly string[],
  kept: ProbeState["slugs"],
  forge: ProbeForge,
  now: number,
): Promise<{
  slugs: ProbeState["slugs"];
  unresolved: ProbeReport["unresolved"];
}> {
  const resolved: ProbeState["slugs"] = {};
  const unresolved: ProbeReport["unresolved"] = [];
  await Promise.all(
    paths.map(async (path) => {
      const cached = kept[path];
      if (cached !== undefined && now - cached.at < SLUG_TTL_MS) {
        resolved[path] = cached;
        return;
      }
      const slug = await forge.slug(path);
      if (slug.ok) resolved[path] = { slug: slug.value, at: now };
      else unresolved.push({ path, reason: slug.failure.reason });
    }),
  );
  return { slugs: resolved, unresolved };
}

/** Wake each change's checkouts together, each waiting on its own tick; whether every wake recorded. */
async function wakeAll(
  changes: readonly ProbeChange[],
  wake: ProbeDeps["wake"],
): Promise<boolean> {
  const woken = await Promise.all(
    changes.flatMap((change) => {
      change.woke = {};
      return change.paths.map(async (path) => {
        const woke = await wake(
          path,
          `probe: ${change.slug} ${change.what.join(", ")}`,
        );
        (change.woke as Record<string, string>)[path] = woke.ok
          ? woke.value
          : woke.failure.reason;
        return woke.ok;
      });
    }),
  );
  return woken.every(Boolean);
}

const EMPTY: ProbeReport = {
  status: "off",
  probed: [],
  since: null,
  unresolved: [],
  unseen: [],
  changes: [],
  calls: 0,
  cost: 0,
  remaining: null,
};

/** The probe's report of `read`, from `since`, with each changed repository's checkouts. */
function reported(
  base: ProbeReport,
  since: string,
  read: ProbeRead,
  changes: Changes,
  slugs: ProbeState["slugs"],
): ProbeReport {
  const paths = Object.keys(slugs);
  return {
    ...base,
    since,
    unseen: read.unseen,
    calls: read.calls,
    cost: read.cost,
    remaining: read.remaining,
    changes: [...changes].map(([slug, what]) => ({
      slug,
      what,
      paths: paths.filter((path) => slugs[path]?.slug === slug),
    })),
  };
}

/**
 * One probe over the repositories the machine file dispatches (those with a
 * stage enabled). With `apply`, it wakes each changed repository's tick and
 * keeps what it saw; without, it only says what it would wake. A forge that
 * does not read is a failure: nothing is woken and the kept state stays. An
 * applying probe holds `lock/` under `dir` throughout; one that finds it held
 * does nothing and reports `busy`.
 */
export async function probe(
  machine: MachineConfig,
  apply: boolean,
  deps: ProbeDeps,
): Promise<Outcome<ProbeReport, "unreadable">> {
  if (!machine.changeProbe) return ok(EMPTY);
  const dir = deps.dir ?? probeRoot();
  if (!apply) return probeOnce(machine, false, deps, dir);
  // One applying probe at a time, whatever starts it: two would read the same
  // state, wake twice, and the older to finish would overwrite the newer's.
  const lock = join(dir, "lock");
  if (!takeHolder(lock)) return ok({ ...EMPTY, status: "busy" });
  try {
    const now = (deps.clock ?? systemClock).now();
    const early = tooSoon(machine, dir, now);
    if (early !== null)
      return ok({ ...EMPTY, status: "waiting", waiting: early });
    return await probeOnce(machine, true, deps, dir);
  } finally {
    releaseHolder(lock);
  }
}

/** The issue probe is bounded to the host's served pickup repositories. */
function servedPickupSlugs(
  machine: MachineConfig,
  slugs: Record<string, { slug: string }>,
): string[] {
  if ((machine.serve?.length ?? 0) === 0) return [];
  const pickupPaths = new Set(
    machine.repositories
      .filter((r) => r.stages.includes("pickup"))
      .map((r) => r.path),
  );
  return [
    ...new Set(
      Object.entries(slugs)
        .filter(([path]) => pickupPaths.has(path))
        .map(([, value]) => value.slug),
    ),
  ];
}

/**
 * When an applying probe at `now` starts too soon after the last for the
 * floor under its interval, from the last run's cost: the floor and when
 * the next may start; `null` when it may run. Only a floor above the
 * configured interval, one that raises it, holds a run back: under it, the
 * interval the timer keeps is the bound.
 */
function tooSoon(
  machine: MachineConfig,
  dir: string,
  now: number,
): NonNullable<ProbeReport["waiting"]> | null {
  const kept = readProbeState(dir);
  const previous = kept.ok ? kept.value : null;
  if (previous === null) return null;
  const floor = floorSeconds(
    forgeSpends(previous.spends),
    "forge",
    machine.probeShare ?? DEFAULT_PROBE_SHARE,
  ).seconds;
  if (floor * 1000 <= (forgeProbeMs(machine) ?? 0)) return null;
  const next = previous.probedAt + floor * 1000 * FLOOR_SLACK;
  return now >= next
    ? null
    : { floorSeconds: Math.ceil(floor), next: isoFromMs(next) };
}

async function probeOnce(
  machine: MachineConfig,
  apply: boolean,
  deps: ProbeDeps,
  dir: string,
): Promise<Outcome<ProbeReport, "unreadable">> {
  const now = (deps.clock ?? systemClock).now();
  const kept = readProbeState(dir);
  const previous = kept.ok ? kept.value : null;
  const paths = machine.repositories
    .filter((r) => r.stages.length > 0)
    .map((r) => r.path);
  const found = await inProbe(() =>
    slugs(paths, previous?.slugs ?? {}, deps.forge, now),
  );
  const probed = [...new Set(Object.values(found.slugs).map((s) => s.slug))];
  const base: ProbeReport = {
    ...EMPTY,
    status: "probed",
    probed,
    unresolved: found.unresolved,
    ...(kept.ok ? {} : { restarted: kept.failure.reason }),
  };
  if (probed.length === 0) return ok(base);
  const groups = await probeGroups(probed, deps.forge);
  const pickups = servedPickupSlugs(machine, found.slugs);
  const sinceOf = (group: { owner: string; slugs: readonly string[] }) =>
    searchTime(windowStart(lastRead(previous, group.owner, group.slugs), now));
  const runs = await readGroups(groups, sinceOf, pickups, deps.forge);
  if (!runs.ok) return runs;
  const since = earliestSince(runs.value) as string;
  const refused = refusedAll({ ...base, since }, runs.value);
  if (refused !== null) return ok(refused);
  const read = mergedRead(runs.value);
  const decision = decide(previous, read, now);
  keepRefused(previous, runs.value, decision);
  keepUnseen(previous, runs.value, decision);
  const report: ProbeReport = {
    ...reported(base, since, read, decision.changes, found.slugs),
    credentials: credentialReports(runs.value),
  };
  if (!apply) return ok(report);
  return ok(
    await applied(report, deps.wake, dir, {
      v: 1,
      probedAt: now,
      probedBy: readsAfter(previous, runs.value, now),
      probedFor: readsForAfter(previous, runs.value, now),
      updated: decision.updated,
      checks: decision.checks,
      slugs: found.slugs,
      ...keptSpends(previous, runs.value),
    }),
  );
}

/** The run every credential's refusal skipped, reported with the first refusal; `null` when one read. */
function refusedAll(
  base: ProbeReport,
  runs: Parameters<typeof credentialReports>[0],
): ProbeReport | null {
  const refused = runs[0]?.refused;
  if (refused === undefined || runs.some((r) => r.read !== null)) return null;
  return {
    ...base,
    status: "refused",
    refused,
    credentials: credentialReports(runs),
  };
}

/** `report`'s changes woken and `state` kept; a wake that failed leaves the state as it was, so the next probe wakes it again. */
async function applied(
  report: ProbeReport,
  wake: ProbeDeps["wake"],
  dir: string,
  state: ProbeState,
): Promise<ProbeReport> {
  if (!(await wakeAll(report.changes, wake)))
    return { ...report, unkept: "a wake did not record" };
  const written = writeProbeState(dir, state);
  return written.ok ? report : { ...report, unkept: written.failure.reason };
}

/**
 * The costs a probe keeps: each quota owner's, and, for the reader of an
 * earlier release, which reads one cost as the whole probe's, the largest
 * of them, so the floor it puts under the interval is the one that binds
 * here too.
 */
function keptSpends(
  previous: ProbeState | null,
  runs: Parameters<typeof spendsAfter>[1],
): Pick<ProbeState, "spend" | "spends"> {
  const spends = spendsAfter(previous?.spends, runs);
  const points = Math.max(0, ...Object.values(spends).map((s) => s.points));
  return { spend: { points, requests: 0 }, spends };
}
