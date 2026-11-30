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
 * still runs. A wake that did not record leaves the scope's marks as they
 * were, so the next probe wakes it again.
 *
 * **In the budget.** Every request is the probe's (`inProbe`): recorded in
 * the ledger under the caller `probe` and admitted by the Linear transport
 * against the probe share after the budget's own admission. An applying
 * probe keeps to the floor under its interval (`probe-floor.ts`): where
 * the floor for the scopes it asks is above the configured interval, one
 * that starts less than `FLOOR_SLACK` of it after the last run asks nothing.
 *
 * What it keeps is `linear/state.json` under the probe's directory, beside
 * the forge's state, written only by an applying probe.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { errnoCode } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { isRateLimited } from "../../shared/outbound/budget.ts";
import {
  DEFAULT_PROBE_SHARE,
  inProbe,
} from "../../shared/outbound/probe-share.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { releaseHolder, takeHolder } from "../../shared/wake.ts";
import type {
  ScopeChangeAnswer,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { FIRST_WINDOW_MS, FLOOR_SLACK } from "./change-probe.ts";
import {
  linearProbeRoot,
  probeScopes,
  type ProbeScope,
  readLinearScopes,
  type ScopeEntry,
} from "./linear-scopes.ts";
import type { MachineConfig } from "./machine-config.ts";
import { linearProbeMs } from "./probe-config.ts";
import { floorSeconds, linearSpends } from "./probe-floor.ts";
import { failureText } from "./text.ts";

/** What the probe keeps of one scope. */
interface ScopeState {
  /** The update time of the latest issue and comment it saw, or where it started looking. */
  issues: string;
  comments: string;
  /** Until when a rate limit holds the scope, epoch milliseconds. */
  heldUntil?: number;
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
  return {
    issues,
    comments,
    ...(typeof heldUntil === "number" && Number.isFinite(heldUntil)
      ? { heldUntil }
      : {}),
  };
}

/** The kept state; `null` when there is none. One that does not read is a failure, for the caller to start over from. */
export function readLinearProbeState(
  dir: string = linearProbeRoot(),
): Outcome<LinearProbeState | null, "unreadable"> {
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

function writeLinearProbeState(
  dir: string,
  state: LinearProbeState,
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

/** The later of two ISO times. */
function later(a: string, b: string | undefined): string {
  return b !== undefined && parseMs(b) > parseMs(a) ? b : a;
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

/** One scope's request, and what it changes in the scope's kept state. */
async function probeScope(
  scope: ProbeScope,
  kept: ScopeState | undefined,
  deps: LinearProbeDeps,
  now: number,
): Promise<{
  report: LinearScopeReport;
  next: ScopeState | undefined;
  asked: boolean;
}> {
  const base = { scope: scope.scope, team: scope.team, paths: scope.paths };
  if (kept?.heldUntil !== undefined && kept.heldUntil > now)
    return {
      report: {
        ...base,
        status: "held",
        reason: "a rate limit refused its last request",
        until: isoFromMs(kept.heldUntil),
      },
      next: kept,
      asked: false,
    };
  const start = isoFromMs(now - FIRST_WINDOW_MS);
  const since = {
    issues: kept?.issues ?? start,
    comments: kept?.comments ?? start,
  };
  const opened = await deps.open(scope.first);
  if (!opened.ok)
    return {
      report: { ...base, status: "unresolved", reason: opened.failure.reason },
      next: kept,
      asked: false,
    };
  const probe = opened.value.tracker.changeProbe;
  const reason =
    opened.value.credential !== scope.credential
      ? "the credential here is not the one the tick reads this scope with"
      : probe === undefined
        ? "its tracker has no change probe"
        : null;
  if (reason !== null || probe === undefined)
    return {
      report: { ...base, status: "unresolved", reason: reason ?? "" },
      next: kept,
      asked: false,
    };
  let answer: ScopeChangeAnswer;
  try {
    answer = await inProbe(() =>
      probe({ since, identities: scope.identities, keys: scope.keys }),
    );
  } catch (error) {
    if (isRateLimited(error))
      return {
        report: {
          ...base,
          status: "refused",
          since,
          reason: failureText(error),
          until: isoFromMs(error.resetAt),
        },
        next: { ...since, heldUntil: error.resetAt },
        asked: true,
      };
    return {
      report: { ...base, status: "unread", since, reason: failureText(error) },
      next: kept,
      asked: true,
    };
  }
  const what = changesOf(answer);
  return {
    report: {
      ...base,
      status: what.length === 0 ? "unchanged" : "changed",
      since,
      what,
    },
    next: {
      issues: later(since.issues, answer.issue?.updatedAt),
      comments: later(since.comments, answer.comment?.updatedAt),
    },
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
    machine.probeShare ?? DEFAULT_PROBE_SHARE,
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

async function probeOnce(
  machine: MachineConfig,
  apply: boolean,
  deps: LinearProbeDeps,
  dir: string,
): Promise<LinearProbeReport> {
  const now = (deps.clock ?? systemClock).now();
  const register = readLinearScopes(dir);
  if (!register.ok)
    return {
      ...EMPTY,
      status: "probed",
      unregistered: register.failure.reason,
    };
  const dispatched = machine.repositories
    .filter((r) => r.stages.length > 0)
    .map((r) => r.path);
  const scopes = probeScopes(register.value, dispatched, now);
  const kept = readLinearProbeState(dir);
  const previous = kept.ok ? kept.value : null;
  const restarted = kept.ok ? {} : { restarted: kept.failure.reason };
  if (apply) {
    const early = tooSoon(machine, previous, scopes.length, now);
    if (early !== null) return { ...EMPTY, status: "waiting", waiting: early };
  }
  const runs = [];
  // One scope at a time: a host has few, and each request is bounded by the transport's deadline.
  for (const scope of scopes)
    runs.push(
      await probeScope(scope, previous?.scopes[scope.scope], deps, now),
    );
  const report: LinearProbeReport = {
    status: "probed",
    scopes: runs.map((r) => r.report),
    calls: runs.filter((r) => r.asked).length,
    ...restarted,
  };
  if (!apply) return report;
  const recorded = await wakeChanged(report.scopes, deps.wake);
  const next: Record<string, ScopeState> = {};
  for (const [i, run] of runs.entries()) {
    const id = report.scopes[i]?.scope ?? "";
    // A wake that did not record keeps the marks, so the next probe wakes it again.
    const keep = recorded.get(id) === false ? previous?.scopes[id] : run.next;
    if (keep !== undefined) next[id] = keep;
  }
  const written = writeLinearProbeState(dir, {
    v: 1,
    probedAt: now,
    scopes: next,
  });
  const unwoken = [...recorded.values()].some((r) => !r);
  const unkept = !written.ok
    ? written.failure.reason
    : unwoken
      ? "a wake did not record"
      : undefined;
  return unkept === undefined ? report : { ...report, unkept };
}
