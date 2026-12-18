/**
 * The reflection route: each class that recurs (`recurring.ts`), and each
 * infrastructure anomaly of the newest line that repeats or is terminal
 * (`reflection-anomalies.ts`), recorded as one finding in the reflection store
 * per week, at the end of a tick, after every launch. It records and never steers: it changes no cap, expectation,
 * nudge or other dial, and what to change stays a person's decision in
 * `/jig:review-reflections`.
 *
 * A repository's route is on when reflection is (a `reflection` section in a
 * configuration layer, the repository's layer read from its default branch as
 * the dispatch section is), for a tick with `--apply` on the host that owns
 * the repository; a tick that only reports lists what it would record. The
 * finding's id is derived from the repository, the stage, the class and the
 * host-time ISO week, so every later tick that week finds it already kept
 * (`reflection-findings.ts`) and records nothing, and a class that still
 * recurs in a new week is a new occurrence, which counts toward its
 * escalation. Its target is the dispatcher as a Jig tool, so only a review of
 * Jig's own findings escalates it, never an unattended session in the
 * repository.
 *
 * Findings go to the store in batches, each append under the store's
 * deadline cut to the time the tick has left when it starts, the Git reads
 * under the same limit, and the store command runs in the repository's
 * checkout so its relative words resolve there (the checkout the host registered, so a store command with relative paths runs whatever that checkout holds). One that fails leaves its findings pending, says why on the receipt,
 * and is sent again, the same bytes, by the next tick; it never changes the
 * tick's exit status.
 */
import type { Database } from "bun:sqlite";
import { layeredConfig, withSource } from "../../shared/consumer.ts";
import { Defect } from "../../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  repositoryId,
  sessionBlock,
  withGitDeadline,
} from "../../skills/reflect/scripts/lib/context.ts";
import {
  derivedId,
  eventProblems,
  type FindingEvent,
  nowAt,
  parseEvent,
  type ReflectionEvent,
} from "../../skills/reflect/scripts/lib/events.ts";
import {
  parseReflection,
  type Reflection,
  type ReflectionSettings,
} from "../../skills/reflect/scripts/lib/settings.ts";
import {
  EXIT,
  failureOf,
  Store,
  storeCommand,
} from "../../skills/reflect/scripts/lib/store-client.ts";
import { stateRoot } from "../receipts.ts";
import type { LineNeed, RecurringClass } from "./dashboard-contract.ts";
import {
  anomalyFindingEvent,
  anomalyFindingId,
  recordableAnomalies,
} from "./reflection-anomalies.ts";
import { dateIn, hostTimeZone, isoWeekIn, wallClockIn } from "./host-time.ts";
import {
  addFinding,
  hasFinding,
  markStored,
  pendingFindings,
} from "./reflection-findings.ts";
import {
  RECURRENCE_DAYS,
  recurrenceDays,
  recurringClasses,
} from "./recurring.ts";
import {
  type Occurrence,
  occurrences,
  settlesByRedrive,
  topReasons,
} from "./recurring-rows.ts";
import { stateDb } from "./state.ts";
import {
  type StewardRecurrence,
  stewardRecurrences,
} from "./steward-recurring.ts";
import { failureText } from "../../shared/failure-text.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";

/** One repository as the tick read it, for its route. */
export interface RepoReflection {
  slug: string;
  /** The checkout the tick was given, which names the repository in a finding as the reflect skill names it. */
  path: string;
  reflection: Outcome<Reflection, "reflection-unreadable">;
  /** Whether this host owns the repository: only the owner records, so a recurrence is recorded once. */
  owner: boolean;
  ownerPermit?: import("./owner-effects.ts").OwnerPermit;
}

/** A finding the route made of a recurring class. */
export interface RecurrenceFinding {
  id: string;
  repo: string;
  stage: string;
  class: string;
  week: string;
}

/** What the route did in one tick, for its receipt. */
export interface ReflectionReport {
  /** Findings the store reported stored in this tick. */
  recorded: RecurrenceFinding[];
  /** Findings still waiting for the store, which the next applying tick sends again. */
  pending: RecurrenceFinding[];
  /** In a tick that only reports: the findings an applying tick would record. */
  would: RecurrenceFinding[];
  /** Why a repository's findings were not made or not stored. */
  failures: Array<{ repo: string; code: RouteFailure; reason: string }>;
}

export type RouteFailure =
  | "reflection-unreadable"
  | "line-unreadable"
  | "repository-unread"
  | "store-unavailable"
  | "store-failed"
  | "no-time"
  | "defect";

export interface RouteOptions {
  /** Whether the tick applies; one that only reports appends nothing. */
  apply: boolean;
  nowMs: number;
  timeZone?: string;
  root?: string;
  /** What the tick has left of its deadline, which an append's deadline is cut to; `null` for no limit. */
  timeLeftMs?: number | null;
  /** The newest line's needs, whose repeated or terminal infrastructure anomalies are recorded (`reflection-anomalies.ts`); read once, only when a repository's route is on. */
  needs?: () => Outcome<readonly LineNeed[], "line-unreadable">;
}

/** The options with the newest line's needs read once, and why they did not read. */
type RunOptions = Omit<RouteOptions, "needs"> & {
  needs: readonly LineNeed[];
  needsUnread: string | null;
};

/** The newest line's needs as the route reads them: none, with the reason, when the line does not read. */
function readNeeds(
  options: RouteOptions,
): Pick<RunOptions, "needs" | "needsUnread"> {
  const read = options.needs?.() ?? ok([]);
  return read.ok
    ? { needs: read.value, needsUnread: null }
    : { needs: [], needsUnread: read.failure.reason };
}

/**
 * The repository's reflection settings: its default branch's configuration
 * file (`file`, read from `where`) as the repository layer, beside the user
 * file and the environment.
 */
export function repositoryReflection(
  path: string,
  file: string | null,
  where: string,
  env: Record<string, string | undefined> = process.env,
): Outcome<Reflection, "reflection-unreadable"> {
  const what = `the reflection settings do not read (the repository's layer is ${where})`;
  const layered = attempt(
    "reflection-unreadable",
    what,
    () => layeredConfig(path, env, file).values,
  );
  if (!layered.ok) return layered;
  const values = layered.value;
  try {
    return ok(parseReflection(values.reflection, path));
  } catch (error) {
    // The reason names the layer that set the field the parser refused.
    const sourced = withSource(values, "reflection", error);
    return failed(
      "reflection-unreadable",
      `${what}: ${sourced.message}`,
      sourced,
    );
  }
}

/** An outcome class as a reflection class name: `gates failed` is `dispatch-recurring-gates-failed`. */
function findingClass(outcome: string): string {
  const words = outcome.toLowerCase().split(/[^a-z0-9]+/);
  return `dispatch-recurring-${words.filter((w) => w !== "").join("-")}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A query string value as the dashboard writes it in its address. */
function queryValue(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, "+")
    .replace(/%2F/g, "/")
    .replace(/%3A/g, ":");
}

/** The dashboard's filter that shows a recurring class's rows over its seven days. */
function dashboardFilter(
  r: Pick<RecurringClass, "class" | "repo" | "stage">,
  nowMs: number,
  timeZone: string,
): string {
  const [from] = recurrenceDays(nowMs, timeZone);
  return [
    ["view", "history"],
    ["from", wallClockIn(timeZone, from ?? nowMs)],
    // The minute after now, so a row written this minute is inside it.
    ["to", wallClockIn(timeZone, nowMs + 60_000)],
    ["repo", r.repo],
    ["stage", r.stage],
    ["class", r.class],
  ]
    .map(([k, v]) => `${k}=${queryValue(v ?? "")}`)
    .join("&");
}

/** The refused proposals a cap finding names, each as its pull request at the head it named, and how many more it counts. */
function cappedText(r: StewardRecurrence): string {
  const capped = r.capped ?? [];
  if (capped.length === 0) return "";
  const named = capped
    .map(({ target, head }) => {
      const sha =
        head === null ? null : (/^head (\S+?),/.exec(head)?.[1] ?? head);
      return sha === null
        ? `${target} (head unknown)`
        : `${target} at head ${sha}`;
    })
    .join("; ");
  const more = r.rows - capped.length;
  return ` The proposals refused: ${named}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** What a finding about a spent steward allowance says; null for any other class. */
function capFinding(
  r: StewardRecurrence,
  nowMs: number,
): Pick<FindingEvent, "title" | "description" | "suggested_fix"> | null {
  if (r.stage === "steward" && r.class === "redrive-weekly-cap")
    return {
      title: `The steward reached the weekly flake re-drive cap on ${r.repo}`,
      description: `The owner host refused ${r.rows} additional steward flake re-drive proposal${r.rows === 1 ? "" : "s"} in the rolling week ending ${isoFromMs(nowMs)} after the repository's bounded allowance was spent.${cappedText(r)}`,
      suggested_fix:
        "Identify the recurring failure in the failed and passing CI histories. Propose a deterministic rule for that pattern within the per-head, recovery-budget and human-stop guards.",
    };
  if (r.stage === "steward" && r.class === "retry-followup-weekly-cap")
    return {
      title: `The steward reached the weekly follow-up retry cap on ${r.repo}`,
      description: `The owner host refused ${plural(r.rows, "extra follow-up retry")} in the rolling week ending ${isoFromMs(nowMs)} after the repository's retry allowance was spent.`,
      suggested_fix:
        "Review the underlying tool failures and propose a deterministic recovery rule that preserves the per-pull-request retry allowance and human holds.",
    };
  return null;
}

/** What a finding about one recurring class says. */
function findingText(
  db: Database,
  r: StewardRecurrence,
  nowMs: number,
  timeZone: string,
  week: string,
): Pick<FindingEvent, "title" | "description" | "suggested_fix"> {
  const cap = capFinding(r, nowMs);
  if (cap !== null) return cap;
  if (r.stage === "steward")
    return {
      title: `The steward re-armed ${r.class} ${r.rows} times in a week on ${r.repo}`,
      description: `The owner host's steward records show ${r.rows} executed recoveries of class ${r.class} in the rolling week ending ${isoFromMs(nowMs)}. Each record keeps its evidence and reason in the steward records.`,
      suggested_fix:
        "Review these recoveries and propose a guarded dispatcher rule for this transient cause, so the next occurrence needs no steward judgment. Keep the recovery budget and human stop and park guards.",
    };
  const starts = recurrenceDays(nowMs, timeZone);
  const days = starts
    .filter((_, i) => r.nights[i])
    .map((start) => dateIn(timeZone, start));
  const rows = occurrences(db, r, starts[0] ?? nowMs, nowMs);
  const counted = rows.filter((o) => o.redrive === null);
  const settled = rows.filter((o) => o.redrive !== null);
  const reasons = topReasons(counted)
    .map((c) => `"${c.reason}" (${plural(c.rows, "row")})`)
    .join("; ");
  return {
    title: `${r.class} recurred on the ${r.stage} stage of ${r.repo} on ${days.length} of the last ${RECURRENCE_DAYS} days`,
    description: [
      `The dispatcher's outcome log shows the class ${r.class} on the ${r.stage} stage of ${r.repo} on ${days.length} of the seven host days to ${dateIn(timeZone, nowMs)} (${days.join(", ")}), ${plural(r.rows, "row")} in all.`,
      `The reasons given most often: ${reasons}.`,
      `The occurrences counted: ${listed(counted, OCCURRENCES_LISTED, occurrenceText)}.`,
      ...(settlesByRedrive(r) ? [settledText(settled)] : []),
      `The dashboard's History view shows these rows${settled.length > 0 ? ", and the stalls left out," : ""} with the filter ${dashboardFilter(r, nowMs, timeZone)}, added to the address jig dispatch dashboard prints.`,
      `The dispatcher records a class that recurs once per week (this is ${week}); a class still recurring in a later week is a new finding.`,
    ].join(" "),
    suggested_fix: `Read the occurrences listed and the rows the filter shows, then decide what makes the ${r.stage} stage end this way on this repository: a dispatcher limit or expectation, a skill's step, or the repository's own instructions, gates or configuration. When the cause is the repository's, move the finding to its scaffolding. The dispatcher changes nothing itself.`,
  };
}

/** The most occurrences a finding names one by one; the rest it counts. */
const OCCURRENCES_LISTED = 10;
const SETTLED_LISTED = 5;

function listed(
  all: readonly Occurrence[],
  limit: number,
  text: (o: Occurrence) => string,
): string {
  const named = all.slice(0, limit).map(text).join("; ");
  const more = all.length - limit;
  return more > 0 ? `${named}; and ${more} more` : named;
}

const headText = (o: Occurrence) =>
  o.head === null ? "head unknown" : `head ${o.head}`;

/** One occurrence: what it was about, when, at which head, and the last word its run left. */
function occurrenceText(o: Occurrence): string {
  const report = o.concluded === null ? "" : `, its report: "${o.concluded}"`;
  return `${o.target || "no target"} at ${o.at} (${headText(o)}): ${o.reason}${report}`;
}

/** The stalls left out of the count, each the once-per-head re-drive's to settle. */
function settledText(settled: readonly Occurrence[]): string {
  if (settled.length === 0)
    return "No stall in these days was followed by its once-per-head re-drive, so every one is counted.";
  return `Left out of the count: ${plural(settled.length, "stall")} the once-per-head re-drive followed, each that re-drive's to settle: ${listed(
    settled,
    SETTLED_LISTED,
    (o) => `${o.target} at ${o.at} (${headText(o)}, re-drive ${o.redrive})`,
  )}.`;
}

/** The finding event for one recurring class, its id derived from the repository, stage, class and week. */
function findingEvent(
  db: Database,
  r: StewardRecurrence,
  repository: string,
  nowMs: number,
  timeZone: string,
): FindingEvent {
  const week = isoWeekIn(timeZone, nowMs);
  const event: FindingEvent = {
    v: 1,
    type: "finding",
    id: findingId(repository, r, week),
    at: nowAt(Temporal.Instant.fromEpochMilliseconds(nowMs)),
    session: sessionBlock(import.meta.dir),
    change: { repository, branch: null, pull_request: null, issue: null },
    kind: "error",
    severity: "medium",
    class: findingClass(r.class),
    target: { scope: "tool", tool: "jig", name: "dispatch" },
    ...findingText(db, r, nowMs, timeZone, week),
  };
  const problems = eventProblems(event);
  if (problems.length > 0)
    throw new Defect(`the finding does not read: ${problems.join("; ")}`);
  return event;
}

function findingId(
  repository: string,
  r: Pick<RecurringClass, "class" | "stage">,
  week: string,
): string {
  return derivedId([repository, "dispatch-recurring", r.stage, r.class, week]);
}

interface RepoRun {
  db: Database;
  repo: RepoReflection;
  settings: ReflectionSettings;
  options: RunOptions;
  timeZone: string;
  report: ReflectionReport;
  /** When the tick's time for the route ends, in epoch milliseconds; `null` for no limit. */
  deadline: number | null;
}

/** The whole seconds left before the run's deadline, or `settings.timeoutSec` for none. */
function secondsLeft(run: RepoRun): number {
  return run.deadline === null
    ? run.settings.timeoutSec
    : Math.floor((run.deadline - currentMs()) / 1000);
}

const failure = (
  run: RepoRun,
  code: RouteFailure,
  reason: string,
): ReflectionReport["failures"][number] => ({
  repo: run.repo.slug,
  code,
  reason,
});

/** A finding the route may make: what names it, and its event, built only when it is kept. */
interface Candidate {
  found: (repository: string, week: string) => RecurrenceFinding;
  event: (repository: string, week: string) => FindingEvent;
}

/** The repository's recurring classes and recordable anomalies, as findings it may make. */
function candidates(run: RepoRun): Candidate[] {
  const { db, repo, options, timeZone } = run;
  const recurring = [
    ...recurringClasses(db, options.nowMs, timeZone, repo.slug),
    ...stewardRecurrences(db, repo.slug, options.nowMs),
  ].map(
    (r): Candidate => ({
      found: (repository, week) => ({
        id: findingId(repository, r, week),
        repo: repo.slug,
        stage: r.stage,
        class: r.class,
        week,
      }),
      event: (repository) =>
        findingEvent(db, r, repository, options.nowMs, timeZone),
    }),
  );
  const anomalies = recordableAnomalies(options.needs, repo.slug).map(
    (need): Candidate => ({
      found: (repository, week) => ({
        id: anomalyFindingId(repository, need, week),
        repo: repo.slug,
        stage: need.stage,
        class: need.signature,
        week,
      }),
      event: (repository, week) =>
        anomalyFindingEvent(need, repository, options.nowMs, week),
    }),
  );
  return [...recurring, ...anomalies];
}

/**
 * Keep a pending finding for each recurring class and each recordable
 * anomaly of the repository not found before this week; in a tick that only
 * reports, list them instead.
 */
function findRecurrences(run: RepoRun): "no-time" | undefined {
  const { db, repo, options, timeZone, report } = run;
  const recurring = candidates(run);
  if (recurring.length === 0) return undefined;
  // The Git reads below start only with time left to finish them.
  if (options.apply && secondsLeft(run) < 1) return "no-time";
  const id = attempt(
    "repository-unread",
    "the repository's name for the reflection store could not be read",
    () => repositoryId(repo.path),
  );
  if (!id.ok) {
    report.failures.push(failure(run, id.failure.code, id.failure.reason));
    return undefined;
  }
  const week = isoWeekIn(timeZone, options.nowMs);
  const seen = new Set<string>();
  for (const r of recurring) {
    const found = r.found(id.value, week);
    // Two incidents of one signature on a stage (different causes) are one finding.
    if (seen.has(found.id) || hasFinding(db, found.id)) continue;
    seen.add(found.id);
    if (!options.apply) {
      report.would.push(found);
      continue;
    }
    const event = r.event(id.value, week);
    addFinding(db, { ...found, event: JSON.stringify(event), at: event.at });
  }
  return undefined;
}

/** The most findings sent to a store in one append, so one operation stays inside its deadline. */
const APPEND_BATCH = 50;

/** Record that the tick has no time left for the repository's store, listing what waits. */
function noTime(run: RepoRun): void {
  run.report.pending.push(
    ...listFindings(pendingFindings(run.db, run.repo.slug)),
  );
  run.report.failures.push(
    failure(
      run,
      "no-time",
      "this tick has no time left for the store; the next tick sends its findings",
    ),
  );
}

const listFindings = (records: ReturnType<typeof pendingFindings>) =>
  records.map((p) => ({
    id: p.id,
    repo: p.repo,
    stage: p.stage,
    class: p.class,
    week: p.week,
  }));

/**
 * Send the repository's pending findings to its store in batches, each
 * under the store's deadline cut to the time the tick has left when it
 * starts; a tick that only reports lists them.
 */
async function appendPending(run: RepoRun): Promise<void> {
  const { db, repo, settings, options, report } = run;
  if (!options.apply) {
    report.pending.push(...listFindings(pendingFindings(db, repo.slug)));
    return;
  }
  const store = new Store(
    storeCommand(settings),
    settings.timeoutSec,
    repo.path,
  );
  for (;;) {
    const batch = pendingFindings(db, repo.slug, APPEND_BATCH);
    if (batch.length === 0) return;
    const leftSec = secondsLeft(run);
    if (leftSec < 1) {
      noTime(run);
      return;
    }
    if (
      repo.ownerPermit !== undefined &&
      !(await repo.ownerPermit("reflection"))
    ) {
      report.pending.push(...listFindings(pendingFindings(db, repo.slug)));
      return;
    }
    const appended = await appendEvents(
      store.within(
        Math.min(
          settings.timeoutSec,
          leftSec,
          repo.ownerPermit === undefined ? Infinity : 30,
        ),
      ),
      batch.map((p) => parseEvent(p.event)),
    );
    if (!appended.ok) {
      report.pending.push(...listFindings(pendingFindings(db, repo.slug)));
      report.failures.push(
        failure(
          run,
          appended.failure.code,
          `${appended.failure.reason}; the next tick sends its findings again`,
        ),
      );
      return;
    }
    const at = nowAt();
    for (const stored of appended.value)
      markStored(db, stored.id, at, stored.ref);
    report.recorded.push(...listFindings(batch));
  }
}

/** The store's append as a value: what it stored, or why it did not. */
async function appendEvents(
  store: Store,
  events: ReflectionEvent[],
): Promise<
  Outcome<
    Array<{ id: string; ref: string | null }>,
    "store-unavailable" | "store-failed"
  >
> {
  try {
    return ok(await store.append(events));
  } catch (error) {
    const { code, message } = failureOf(error);
    return failed(
      code === EXIT.unavailable ? "store-unavailable" : "store-failed",
      message,
      error,
    );
  }
}

/** Say on the receipt that the newest line did not read, so its anomalies wait for one that does. */
function noteUnreadLine(run: RepoRun): void {
  const unread = run.options.needsUnread;
  if (unread === null) return;
  run.report.failures.push(
    failure(
      run,
      "line-unreadable",
      `${unread}; its infrastructure anomalies are recorded once a line reads`,
    ),
  );
}

async function routeBody(run: RepoRun): Promise<void> {
  if (
    run.options.apply &&
    run.repo.ownerPermit !== undefined &&
    !(await run.repo.ownerPermit("reflection"))
  )
    return;
  noteUnreadLine(run);
  if (findRecurrences(run) === "no-time") return noTime(run);
  await appendPending(run);
}

/** One repository's route; a defect in it is reported and stops only this repository's. */
async function routeRepo(
  db: Database,
  repo: RepoReflection,
  options: RunOptions,
  report: ReflectionReport,
  deadline: number | null,
): Promise<void> {
  if (!repo.owner) return;
  if (!repo.reflection.ok) {
    report.failures.push({
      repo: repo.slug,
      code: repo.reflection.failure.code,
      reason: repo.reflection.failure.reason,
    });
    return;
  }
  const settings = repo.reflection.value;
  if (!settings.on) return;
  const run: RepoRun = {
    db,
    repo,
    settings,
    options,
    timeZone: options.timeZone ?? hostTimeZone(),
    report,
    deadline,
  };
  try {
    await (deadline === null
      ? routeBody(run)
      : withGitDeadline(deadline, () => routeBody(run)));
  } catch (error) {
    console.error(error);
    report.failures.push(failure(run, "defect", failureText(error)));
  }
}

/**
 * The route for every repository the tick read: what it recorded, left
 * pending, would record or could not do; `null` when it had nothing to do,
 * as on a host with reflection off.
 */
export async function routeRecurrences(
  repos: readonly RepoReflection[],
  options: RouteOptions,
): Promise<ReflectionReport | null> {
  const report: ReflectionReport = {
    recorded: [],
    pending: [],
    would: [],
    failures: [],
  };
  if (
    !repos.some((r) => r.owner && (!r.reflection.ok || r.reflection.value.on))
  )
    return null;
  const db = stateDb(options.root ?? stateRoot());
  // One absolute deadline for every repository: they run in turn, so each
  // gets what the ones before it left, not the tick's whole allowance again.
  const deadline =
    options.timeLeftMs == null ? null : currentMs() + options.timeLeftMs;
  const run: RunOptions = { ...options, ...readNeeds(options) };
  for (const repo of repos) await routeRepo(db, repo, run, report, deadline);
  const empty = Object.values(report).every((list) => list.length === 0);
  return empty ? null : report;
}
