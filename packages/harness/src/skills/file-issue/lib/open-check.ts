/**
 * The check of one issue as it is opened (plugin/skills/file-issue/README.md,
 * "The check at opening"): the sweep's question asked of one issue at once,
 * whatever route filed it, about its facets (not retired facet labels, which
 * stay the sweep's), and also of its labels: a label of every group and
 * category the taxonomy requires.
 *
 * A filing may set an issue's fields just after creating it, so an incomplete
 * issue is read again until it is complete or `settleMs` has passed. Applied,
 * an issue still incomplete and not started is moved to `triage` with the
 * comment first, as the sweep does (`move: false` only comments). A started
 * issue is reported and left alone, as is one already in triage or closed.
 */

import { trackerCommentTrust } from "../../../../../../plugin/shared/tracker/comment-author.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";
import {
  familyRequired,
  missingRequired,
  SIZE_GROUP,
} from "../../../../../../plugin/shared/taxonomy/validate.ts";
import type { Taxonomy } from "../../../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  type Facet,
  FACETS,
  type PoolIssue,
  type Tracker,
  TrackerRequestError,
} from "../../../../../../plugin/shared/tracker/port.ts";
import {
  type Clock,
  pacedWriter,
  SYSTEM_CLOCK,
  WRITE_LIMITS,
  type Writer,
  WriteRefused,
} from "./pace.ts";
import { storeProblems, sweepMarker } from "./sweep.ts";

const OPEN_CHECK_POLL_MS = 15_000;
/** The time a check has beyond its settle time, to read and to write. */
const OPEN_CHECK_GRACE_MS = 240_000;
/** The longest `Retry-After` the check waits out. */
const OPEN_CHECK_MAX_WAIT_SEC = 60;
/** Replan a changed notice within the writer's existing deadline. */
const OPEN_CHECK_MAX_REPLANS = 3;

/**
 * The writer of one issue's check: it ends within `settleMs` and the grace,
 * so the job running it can still report a refusal before its own timeout.
 */
export function openCheckWriter(
  settleMs: number,
  clock: Clock = SYSTEM_CLOCK,
): Writer {
  return pacedWriter(
    clock,
    { ...WRITE_LIMITS, maxWaitSec: OPEN_CHECK_MAX_WAIT_SEC },
    { deadline: currentMs() + settleMs + OPEN_CHECK_GRACE_MS },
  );
}

export interface OpenCheckOptions {
  key: string;
  /** Comment and move; without it the check only reports. */
  apply: boolean;
  /** Move the issue to triage (the default); `false` only comments. */
  move: boolean;
  /** How long an incomplete issue is read again before it is judged. */
  settleMs: number;
  /** The repository's label taxonomy, `null` when it has none. */
  taxonomy: Taxonomy | null;
  /** The label that marks an epic (`issue_tracker.labels.epic`). */
  epicLabel: string;
  writer: Writer;
  clock?: Clock;
}

export type OpenOutcome =
  | "complete"
  | "closed"
  | "triage"
  | "started"
  | "incomplete"
  | "moved"
  | "commented"
  | "marked"
  | "changed";

export interface OpenCheckReport {
  issue: string;
  /** What the check found, or did. */
  outcome: OpenOutcome | null;
  /** What the issue lacks: facets, then group and category ids. */
  missing: string[];
  /** Why the stores keep the check from judging or writing, or `null`. */
  storeProblem: string | null;
  /** Why a read or a write stopped the run, or `null`. */
  stopped: string | null;
}

/** The facets the repository keeps that `issue` has no value of. */
function emptyFacets(
  issue: PoolIssue,
  kept: ReadonlySet<string>,
  present: ReadonlySet<string>,
  taxonomy: Taxonomy | null,
): Facet[] {
  const size = taxonomy?.groups.find((g) => g.id === SIZE_GROUP);
  const sizeSpared =
    issue.isEpic || (size !== undefined && !familyRequired(size, present));
  const empty: Record<Facet, boolean> = {
    type: issue.type === null,
    priority: issue.priority === 0,
    size: issue.size === null && !sizeSpared,
  };
  return FACETS.filter((facet) => kept.has(facet) && empty[facet]);
}

/** What `issue` lacks: each facet the repository keeps, then each required family. */
async function gapsOf(
  tracker: Tracker,
  issue: PoolIssue,
  kept: ReadonlySet<string>,
  opts: OpenCheckOptions,
): Promise<string[]> {
  const present = new Set([...issue.labels, ...(issue.hiddenLabels ?? [])]);
  if (issue.isEpic) present.add(opts.epicLabel);
  if (issue.type !== null) present.add(issue.type);
  const facets = emptyFacets(issue, kept, present, opts.taxonomy);
  const unavailable = new Set<string>(
    (await tracker.unavailableFacets?.(
      issue.nativeType ?? null,
      facets,
      issue.identifier,
      opts.writer.signal,
    )) ?? [],
  );
  return [
    ...facets.filter((f) => !unavailable.has(f)),
    ...(opts.taxonomy === null
      ? []
      : missingRequired([...present], opts.taxonomy, [SIZE_GROUP])),
  ];
}

interface Reading {
  outcome: "complete" | "closed" | "triage" | "started" | "incomplete";
  missing: string[];
}

async function readOnce(
  tracker: Tracker,
  kept: ReadonlySet<string>,
  opts: OpenCheckOptions,
): Promise<Reading> {
  const issue = await tracker.poolIssue(opts.key, opts.writer.signal);
  if (issue === null)
    throw new TrackerRequestError(
      "invalid",
      `${opts.key}: not found, or not visible to the credential`,
    );
  if (["completed", "canceled"].includes(issue.state.type))
    return { outcome: "closed", missing: [] };
  if (issue.truncated.length > 0)
    throw new TrackerRequestError(
      "invalid",
      `${opts.key}: the tracker returned only part of the issue`,
    );
  const missing = await gapsOf(tracker, issue, kept, opts);
  if (missing.length === 0) return { outcome: "complete", missing };
  if (issue.state.type === "triage") return { outcome: "triage", missing };
  if (!["backlog", "unstarted"].includes(issue.state.type))
    return { outcome: "started", missing };
  return { outcome: "incomplete", missing };
}

/** Read the issue until it is complete, closed, or the settle time has passed. */
async function settled(
  tracker: Tracker,
  kept: ReadonlySet<string>,
  opts: OpenCheckOptions,
): Promise<Reading> {
  const clock = opts.clock ?? SYSTEM_CLOCK;
  const deadline = clock.now() + opts.settleMs;
  for (;;) {
    const reading = await readOnce(tracker, kept, opts);
    const left = deadline - clock.now();
    if (["complete", "closed"].includes(reading.outcome) || left <= 0)
      return reading;
    await clock.sleep(Math.min(OPEN_CHECK_POLL_MS, left), opts.writer.signal);
  }
}

/** "no priority", "no area label". */
const lack = (name: string): string =>
  (FACETS as readonly string[]).includes(name)
    ? `no ${name}`
    : `no ${name} label`;

/** The comment that goes with the move, or with `move: false` in its place. */
export function openComment(missing: string[], move: boolean): string {
  const marker = sweepMarker({ missing, retired: [] });
  const found = move
    ? "The issue-fields check found this issue incomplete."
    : "The issue-fields check found this issue incomplete and left it where it is.";
  const next = move ? " Then it can move on." : "";
  return `${marker}\n${found} It has ${missing.map(lack).join(", ")}. Whoever triages it gives it each one.${next}`;
}

class IssueChanged extends Error {
  readonly reading: Reading;

  constructor(reading: Reading) {
    super("issue changed since it was read");
    this.reading = reading;
  }
}

/** One paced write, sent only while the issue still lacks what was found. */
async function writeIfUnchanged(
  tracker: Tracker,
  kept: ReadonlySet<string>,
  missing: string[],
  opts: OpenCheckOptions,
  what: string,
  send: (signal?: AbortSignal) => Promise<unknown>,
): Promise<void> {
  await opts.writer.write(`${what} ${opts.key}`, async (signal) => {
    const now = await readOnce(tracker, kept, opts);
    if (now.outcome !== "incomplete" || now.missing.join() !== missing.join())
      throw new IssueChanged(now);
    return send(signal);
  });
}

/** Comment on the incomplete issue, once, and move it unless told not to. */
async function act(
  tracker: Tracker,
  kept: ReadonlySet<string>,
  missing: string[],
  opts: OpenCheckOptions,
): Promise<OpenOutcome> {
  const marker = sweepMarker({ missing, retired: [] });
  const comments = await tracker.listComments(opts.key, opts.writer.signal);
  // Anyone can write the marker: only a comment of this credential, or of an
  // author with write access, is proof that the notice was posted.
  const trust = trackerCommentTrust(tracker, opts.key, opts.writer.signal);
  let posted = false;
  for (const comment of comments) {
    if (comment.body.startsWith(marker) && (await trust(comment))) {
      posted = true;
      break;
    }
  }
  if (!posted)
    await writeIfUnchanged(tracker, kept, missing, opts, "comment on", (s) =>
      tracker.postComment(opts.key, openComment(missing, opts.move), s),
    );
  if (!opts.move) return posted ? "marked" : "commented";
  await writeIfUnchanged(tracker, kept, missing, opts, "move to triage", (s) =>
    tracker.transition(opts.key, "triage", s),
  );
  return "moved";
}

/** Carry the write guard's current reading back to the caller. */
async function guardedAct(
  tracker: Tracker,
  kept: ReadonlySet<string>,
  missing: string[],
  opts: OpenCheckOptions,
): Promise<OpenOutcome | Reading> {
  try {
    return await act(tracker, kept, missing, opts);
  } catch (err) {
    const cause = err instanceof WriteRefused ? err.cause : err;
    if (cause instanceof IssueChanged) return cause.reading;
    throw err;
  }
}

/** If the write guard finds different gaps, use those before writing again. */
async function actOnCurrentGaps(
  tracker: Tracker,
  kept: ReadonlySet<string>,
  opts: OpenCheckOptions,
  report: OpenCheckReport,
): Promise<void> {
  for (let replans = 0; replans <= OPEN_CHECK_MAX_REPLANS; replans++) {
    const result = await guardedAct(tracker, kept, report.missing, opts);
    if (typeof result === "string") {
      report.outcome = result;
      return;
    }
    report.missing = result.missing;
    report.outcome = "changed";
    if (result.outcome !== "incomplete") return;
  }
}

/** Check one issue; a read that fails throws, a refused write is reported. */
export async function openCheck(
  tracker: Tracker,
  opts: OpenCheckOptions,
): Promise<OpenCheckReport> {
  const stores = await tracker.facetStores({
    discovery: false,
    ...(opts.writer.signal === undefined ? {} : { signal: opts.writer.signal }),
  });
  const report: OpenCheckReport = {
    issue: opts.key,
    outcome: null,
    missing: [],
    storeProblem: storeProblems(stores),
    stopped: null,
  };
  if (report.storeProblem !== null) return report;
  const kept = new Set<string>(
    stores.facets.filter((f) => f.store !== null).map((f) => f.facet),
  );
  const reading = await settled(tracker, kept, opts);
  report.missing = reading.missing;
  report.outcome = reading.outcome;
  if (reading.outcome !== "incomplete" || !opts.apply) return report;
  try {
    await actOnCurrentGaps(tracker, kept, opts, report);
  } catch (err) {
    if (!(err instanceof WriteRefused)) throw err;
    report.stopped = err.message;
  }
  return report;
}

const SAID: Record<OpenOutcome, string> = {
  complete: "complete",
  closed: "closed, not checked",
  triage: "already in triage, left there",
  started: "already started, left where it is",
  incomplete: "not started; report only, nothing written (--yes writes)",
  moved: "moved to triage",
  commented: "commented on, left in its state",
  marked: "already commented on, left in its state",
  changed: "changed while being checked, nothing more written",
};

/** `1` when a store problem or a refused write stopped the check. */
export function openCheckExit(report: OpenCheckReport): number {
  return report.stopped !== null || report.storeProblem !== null ? 1 : 0;
}

/** The report as lines of text: the key and what it lacks, never its content. */
export function openCheckLines(report: OpenCheckReport): string[] {
  if (report.storeProblem !== null)
    return [`store problem, nothing read or moved: ${report.storeProblem}`];
  if (report.stopped !== null) return [`stopped: ${report.stopped}`];
  const lacks =
    report.missing.length === 0 ? "" : `, missing ${report.missing.join(", ")}`;
  return [`${report.issue}${lacks}: ${SAID[report.outcome ?? "complete"]}`];
}
