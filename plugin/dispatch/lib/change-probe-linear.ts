/**
 * The Linear change probe: what wakes the ticks of a Linear scope's
 * repositories when something changed on an item the dispatcher serves (a
 * comment, an assignment, a state change, a label), rather than waiting for
 * the next sweep. At its interval (`change_probe.linear`, a minute by
 * default, raised to its floor) its own timer runs
 * `jig dispatch probe --service linear --apply`.
 *
 * **One request a scope.** The scopes are the ones the tick read
 * (`linear-scopes.ts`): adapter, instance, credential and team. For each,
 * one request (the tracker's `changeProbe`) asks for the latest issue
 * updated after the scope's issue mark, among the issues assigned to its
 * served people in its team, the issues its reading names and their
 * children, and the latest comment on one of them updated after its comment
 * mark: one record of each (`first: 1`), since the probe only asks whether
 * anything changed. A comment is its own selection, so the probe does not
 * depend on whether a comment moves its issue's update time.
 *
 * **A positive answer wakes every repository of the scope**, and the tick
 * that follows finds which items changed from its own changed-since mark,
 * which the probe never moves: that mark advances only from a complete
 * change read or a full refresh, so a change the one record did not show is
 * never skipped. The probe's marks are its own, kept per scope: the update
 * time of the latest record it saw of each kind, so one change wakes once.
 * A first probe of a scope starts its marks `FIRST_WINDOW_MS` back.
 *
 * **Failure.** A request refused for a rate limit (by the tracker, the
 * budget or the probe share) wakes nothing and holds the scope until the
 * reset the refusal names: the probe asks nothing of it before then. A
 * scope that gets no answer, or whose tracker does not open here with the
 * credential the tick read it with, says so and wakes nothing; the sweep
 * still runs. A wake that did not record keeps the marks the scope was
 * asked from, so the next probe finds the change again.
 *
 * **In the budget.** Every request is the probe's (`inProbe`): recorded in
 * the ledger under the caller `probe` and admitted by the Linear transport
 * against the probe share after the budget's own admission (its hold and
 * the dispatcher's share). An applying
 * probe keeps to the floor under its interval (`probe-floor.ts`): where
 * the floor for the scopes it asks is above the configured interval, one
 * that starts less than `FLOOR_SLACK` of it after the last run asks nothing.
 *
 * What it keeps is `linear/state.json` under the probe's directory, beside
 * the forge's state, written only by an applying probe.
 */
import { join } from "node:path";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { isRecord } from "../../shared/guards.ts";
import { isRateLimited } from "../../shared/outbound/budget.ts";
import {
  effectiveProbeShare,
  inProbe,
} from "../../shared/outbound/probe-share.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { releaseHolder, takeHolder } from "../../shared/wake.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { ScopeChangeAnswer } from "../../skills/do-item/scripts/lib/tracker/scope-probe.ts";
import { FIRST_WINDOW_MS, FLOOR_SLACK } from "./change-probe.ts";
import {
  linearProbeRoot,
  probeScopes,
  type ProbeScope,
  readLinearScopes,
  retireLinearScopes,
  type ScopeEntry,
} from "./linear-scopes.ts";
import type { MachineConfig } from "./machine-config.ts";
import { linearProbeMs } from "./probe-config.ts";
import { floorSeconds, linearSpends } from "./probe-floor.ts";
import { failureText } from "../../shared/failure-text.ts";
import { readProbeFile, writeProbeFile } from "./probe-file.ts";

/** What the probe keeps of one scope. */
interface ScopeState {
  /** The update time of the latest issue and comment it saw, or where it started looking. */
  issues: string;
  comments: string;
  /** Until when a rate limit holds the scope, epoch milliseconds. */
  heldUntil?: number;
  /** The memberships this watermark covers, so an expanded scope rewinds once. */
  members?: string[];
}

/** What the probe keeps for the next one. */
export interface LinearProbeState {
  v: 1;
  /** When the last applying probe asked, epoch milliseconds. */
  probedAt: number;
  scopes: Record<string, ScopeState>;
}

/** One scope's tracker, opened here, and the credential identity it opened with. */
export interface OpenedScope {
  credential: string;
  tracker: Pick<Tracker, "changeProbe">;
}

/** How one scope's probe went. */
export interface LinearScopeReport {
  scope: string;
  team: string;
  /** Its repositories' checkouts. */
  paths: string[];
  /**
   * `changed`: something changed, and its repositories are (or would be)
   * woken; `unchanged`; `refused`: a request was refused for a rate limit;
   * `held`: a refusal still holds it, so nothing was asked; `unread`: no
   * answer; `unresolved`: its tracker did not open here as the tick read it.
   */
  status:
    | "changed"
    | "unchanged"
    | "refused"
    | "held"
    | "unread"
    | "unresolved";
  /** The marks the request asked from. */
  since?: { issues: string; comments: string };
  /** What changed, as a person reads it. */
  what?: string[];
  /** Why it was refused, held, unread or unresolved. */
  reason?: string;
  /** When a refusal clears (ISO), with `refused` and `held`. */
  until?: string;
  /** With `--apply`: per checkout, how the wake went, or why it failed. */
  woke?: Record<string, string>;
}

/** What one Linear probe did. */
export interface LinearProbeReport {
  status: "off" | "probed" | "busy" | "waiting";
  waiting?: { floorSeconds: number; next: string };
  scopes: LinearScopeReport[];
  /** Requests sent. */
  calls: number;
  /** Why the register did not read: no scope is probed. */
  unregistered?: string;
  /** Entries retired because their repository is no longer dispatched or their tick stopped. */
  retired?: string[];
  /** The register's files that did not read: their repositories are not probed. */
  dropped?: string[];
  /** Why the kept state was started over. */
  restarted?: string;
  /** Why what this probe saw was not kept. */
  unkept?: string;
}

/** What the probe needs: the clock, how it opens a scope's tracker and wakes a tick, and its directory. */
export interface LinearProbeDeps {
  clock?: Pick<Clock, "now">;
  open(
    entry: ScopeEntry & { path: string },
  ): Promise<Outcome<OpenedScope, "unreadable">>;
  wake(path: string, reason: string): Promise<Outcome<string, "failed">>;
  dir?: string;
}

const statePath = (dir: string) => join(dir, "state.json");

function scopeStateOf(value: unknown): ScopeState | null {
  if (!isRecord(value)) return null;
  const { issues, comments, heldUntil } = value;
  if (
    typeof issues !== "string" ||
    typeof comments !== "string" ||
    Number.isNaN(parseMs(issues)) ||
    Number.isNaN(parseMs(comments))
  )
    return null;
  const members = value.members;
  if (
    members !== undefined &&
    (!Array.isArray(members) ||
      !members.every((member) => typeof member === "string"))
  )
    return null;
  return {
    issues,
    comments,
    ...(typeof heldUntil === "number" && Number.isFinite(heldUntil)
      ? { heldUntil }
      : {}),
    ...(members === undefined ? {} : { members: [...members] }),
  };
}

/** The kept state; `null` when there is none. One that does not read is a failure, for the caller to start over from. */
export function readLinearProbeState(
  dir: string = linearProbeRoot(),
): Outcome<LinearProbeState | null, "unreadable"> {
  const read = readProbeFile(statePath(dir));
  if (!read.ok) return read;
  const value = read.value;
  if (value === null) return ok(null);
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.probedAt !== "number" ||
    !Number.isFinite(value.probedAt) ||
    !isRecord(value.scopes)
  )
    return failed("unreadable", `${statePath(dir)} is not a probe's state`);
  const scopes: Record<string, ScopeState> = {};
  for (const [id, raw] of Object.entries(value.scopes)) {
    const scope = scopeStateOf(raw);
    if (scope !== null) scopes[id] = scope;
  }
  return ok({ v: 1, probedAt: value.probedAt, scopes });
}

/** The later of two ISO times. */
function later(a: string, b: string | undefined): string {
  return b !== undefined && parseMs(b) > parseMs(a) ? b : a;
}

/** The watched memberships a scope watermark covers. Prefixes keep unlike values distinct. */
function membersOf(scope: ProbeScope): string[] {
  return [
    ...scope.paths.map((path) => `path:${path}`),
    ...scope.identities.map((identity) => `identity:${identity}`),
    ...scope.keys.map((key) => `key:${key}`),
  ].sort((left, right) => left.localeCompare(right));
}

function expanded(scope: ProbeScope, kept: ScopeState | undefined): boolean {
  const members = kept?.members;
  return (
    kept !== undefined &&
    (members === undefined ||
      membersOf(scope).some((member) => !members.includes(member)))
  );
}

function stateFor(
  scope: ProbeScope,
  since: { issues: string; comments: string },
  heldUntil?: number,
): ScopeState {
  return {
    ...since,
    members: membersOf(scope),
    ...(heldUntil === undefined ? {} : { heldUntil }),
  };
}

/** What one answer says changed. */
function changesOf(answer: ScopeChangeAnswer): string[] {
  return [
    ...(answer.issue === null
      ? []
      : [`${answer.issue.key} updated ${answer.issue.updatedAt}`]),
    ...(answer.comment === null
      ? []
      : [
          `a comment on ${answer.comment.key} updated ${answer.comment.updatedAt}`,
        ]),
  ];
}

/** One scope's run: its report, the state it keeps next, and whether it sent a request. */
interface ScopeRun {
  report: LinearScopeReport;
  next: ScopeState | undefined;
  /** The state before this request, retained when a changed scope's wake fails. */
  askedFrom?: ScopeState;
  asked: boolean;
}

/** A run that asked nothing and keeps the scope's state. */
function unasked(
  report: LinearScopeReport,
  kept: ScopeState | undefined,
): ScopeRun {
  return { report, next: kept, asked: false };
}

/**
 * The scope's change probe, opened here, or the run that stops short of
 * asking: a rate limit still holding it, a tracker that does not open, or a
 * credential that is not the one the tick read the scope with.
 */
async function readyScope(
  scope: ProbeScope,
  kept: ScopeState | undefined,
  deps: LinearProbeDeps,
  now: number,
): Promise<NonNullable<Tracker["changeProbe"]> | ScopeRun> {
  const base = { scope: scope.scope, team: scope.team, paths: scope.paths };
  if (kept?.heldUntil !== undefined && kept.heldUntil > now)
    return unasked(
      {
        ...base,
        status: "held",
        reason: "a rate limit refused its last request",
        until: isoFromMs(kept.heldUntil),
      },
      kept,
    );
  const opened = await deps.open(scope.first);
  if (!opened.ok)
    return unasked(
      { ...base, status: "unresolved", reason: opened.failure.reason },
      kept,
    );
  const probe = opened.value.tracker.changeProbe;
  if (opened.value.credential !== scope.credential)
    return unasked(
      {
        ...base,
        status: "unresolved",
        reason:
          "the credential here is not the one the tick reads this scope with",
      },
      kept,
    );
  if (probe === undefined)
    return unasked(
      {
        ...base,
        status: "unresolved",
        reason: "its tracker has no change probe",
      },
      kept,
    );
  return probe;
}

/** A request that failed: refused for a rate limit, which holds the scope until its reset, or unanswered. */
function failedRun(
  base: Pick<LinearScopeReport, "scope" | "team" | "paths">,
  since: { issues: string; comments: string },
  kept: ScopeState | undefined,
  error: unknown,
  scope: ProbeScope,
): ScopeRun {
  if (isRateLimited(error))
    return {
      report: {
        ...base,
        status: "refused",
        since,
        reason: failureText(error),
        until: isoFromMs(error.resetAt),
      },
      next: stateFor(scope, since, error.resetAt),
      asked: true,
    };
  return {
    report: { ...base, status: "unread", since, reason: failureText(error) },
    // Keep the first request's window too: otherwise a prolonged outage
    // repeatedly moves the start forward and can miss a change between tries.
    next: kept ?? stateFor(scope, since),
    asked: true,
  };
}

/** One scope's request, and what it changes in the scope's kept state. */
async function probeScope(
  scope: ProbeScope,
  kept: ScopeState | undefined,
  deps: LinearProbeDeps,
  now: number,
): Promise<ScopeRun> {
  const probe = await readyScope(scope, kept, deps, now);
  if (typeof probe !== "function") return probe;
  const base = { scope: scope.scope, team: scope.team, paths: scope.paths };
  const start = isoFromMs(now - FIRST_WINDOW_MS);
  const rewind = expanded(scope, kept);
  const since = {
    issues: rewind ? start : (kept?.issues ?? start),
    comments: rewind ? start : (kept?.comments ?? start),
  };
  let answer: ScopeChangeAnswer;
  try {
    answer = await inProbe(() =>
      probe({ since, identities: scope.identities, keys: scope.keys }),
    );
  } catch (error) {
    return failedRun(base, since, kept, error, scope);
  }
  const what = changesOf(answer);
  return {
    report: {
      ...base,
      status: what.length === 0 ? "unchanged" : "changed",
      since,
      what,
    },
    next: stateFor(scope, {
      issues: later(since.issues, answer.issue?.updatedAt),
      comments: later(since.comments, answer.comment?.updatedAt),
    }),
    askedFrom: stateFor(scope, since),
    asked: true,
  };
}

/** Wake each changed scope's repositories together; whether every wake of each scope recorded. */
async function wakeChanged(
  reports: readonly LinearScopeReport[],
  wake: LinearProbeDeps["wake"],
): Promise<Map<string, boolean>> {
  const recorded = new Map<string, boolean>();
  await Promise.all(
    reports
      .filter((r) => r.status === "changed")
      .map(async (report) => {
        const woke: Record<string, string> = {};
        report.woke = woke;
        const results = await Promise.all(
          report.paths.map(async (path) => {
            const result = await wake(
              path,
              `probe: linear ${report.team} ${(report.what ?? []).join(", ")}`,
            );
            woke[path] = result.ok ? result.value : result.failure.reason;
            return result.ok;
          }),
        );
        recorded.set(report.scope, results.every(Boolean));
      }),
  );
  return recorded;
}

const EMPTY: LinearProbeReport = { status: "off", scopes: [], calls: 0 };

/**
 * When an applying probe at `now` starts too soon after the last for the
 * floor under its interval for `scopes` scopes; `null` when it may run.
 */
function tooSoon(
  machine: MachineConfig,
  previous: LinearProbeState | null,
  scopes: number,
  now: number,
): NonNullable<LinearProbeReport["waiting"]> | null {
  if (previous === null) return null;
  const floor = floorSeconds(
    linearSpends(scopes),
    "linear",
    effectiveProbeShare("linear", machine.probeShare),
  ).seconds;
  if (floor * 1000 <= (linearProbeMs(machine) ?? 0)) return null;
  const next = previous.probedAt + floor * 1000 * FLOOR_SLACK;
  return now >= next
    ? null
    : { floorSeconds: Math.ceil(floor), next: isoFromMs(next) };
}

/**
 * One Linear probe over the scopes the tick recorded for the repositories
 * the machine file dispatches. With `apply`, it wakes each changed scope's
 * repositories and keeps its marks; without, it asks and says what it would
 * wake, and writes nothing. An applying probe holds `lock/` under its
 * directory; one that finds it held does nothing and reports `busy`.
 */
export async function linearProbe(
  machine: MachineConfig,
  apply: boolean,
  deps: LinearProbeDeps,
): Promise<LinearProbeReport> {
  if (linearProbeMs(machine) === null) return EMPTY;
  const dir = deps.dir ?? linearProbeRoot();
  if (!apply) return await probeOnce(machine, false, deps, dir);
  const lock = join(dir, "lock");
  if (!takeHolder(lock)) return { ...EMPTY, status: "busy" };
  try {
    return await probeOnce(machine, true, deps, dir);
  } finally {
    releaseHolder(lock);
  }
}

/**
 * Wake the changed scopes and keep each scope's next state: a scope whose
 * wake did not record keeps the marks it asked from, its first probe's
 * included, so the next probe finds the change and wakes it again.
 * The report says what was not kept.
 */
async function applyRuns(
  runs: readonly ScopeRun[],
  report: LinearProbeReport,
  previous: LinearProbeState | null,
  deps: LinearProbeDeps,
  where: { dir: string; now: number },
): Promise<LinearProbeReport> {
  const recorded = await wakeChanged(report.scopes, deps.wake);
  const next: Record<string, ScopeState> = {};
  for (const run of runs) {
    const id = run.report.scope;
    // A scope whose wake did not record keeps the marks it asked from.
    const keep =
      recorded.get(id) === false
        ? (run.askedFrom ?? previous?.scopes[id])
        : run.next;
    if (keep !== undefined) next[id] = keep;
  }
  const written = writeProbeFile(statePath(where.dir), {
    v: 1,
    probedAt: where.now,
    scopes: next,
  } satisfies LinearProbeState);
  if (!written.ok) return { ...report, unkept: written.failure.reason };
  return [...recorded.values()].every(Boolean)
    ? report
    : { ...report, unkept: "a wake did not record" };
}

async function probeOnce(
  machine: MachineConfig,
  apply: boolean,
  deps: LinearProbeDeps,
  dir: string,
): Promise<LinearProbeReport> {
  const now = (deps.clock ?? systemClock).now();
  const dispatched = machine.repositories
    .filter((r) => r.stages.length > 0)
    .map((r) => r.path);
  const retired = apply ? retireLinearScopes(dispatched, now, dir) : null;
  const register = readLinearScopes(dir);
  if (!register.ok)
    return {
      ...EMPTY,
      status: "probed",
      unregistered: register.failure.reason,
    };
  const scopes = probeScopes(register.value, dispatched, now);
  const kept = readLinearProbeState(dir);
  const previous = kept.ok ? kept.value : null;
  const early = apply ? tooSoon(machine, previous, scopes.length, now) : null;
  if (early !== null) return { ...EMPTY, status: "waiting", waiting: early };
  const runs: ScopeRun[] = [];
  // One scope at a time: a host has few, and each request is bounded by the transport's deadline.
  for (const scope of scopes)
    runs.push(
      await probeScope(scope, previous?.scopes[scope.scope], deps, now),
    );
  const report: LinearProbeReport = {
    status: "probed",
    scopes: runs.map((r) => r.report),
    calls: runs.filter((r) => r.asked).length,
    ...(kept.ok ? {} : { restarted: kept.failure.reason }),
    ...(register.value.dropped.length === 0
      ? {}
      : { dropped: register.value.dropped }),
    ...(retired?.ok && retired.value.length > 0
      ? { retired: retired.value }
      : {}),
    ...(retired !== null && !retired.ok
      ? { unregistered: retired.failure.reason }
      : {}),
  };
  return apply ? applyRuns(runs, report, previous, deps, { dir, now }) : report;
}
