/**
 * The Health view's figures over one window, from the outcome log's rows and
 * what each host last said of its slots (design/dispatch-dashboard.md § Health
 * view). Pure and portable: a host's own dashboard hands it the rows of its
 * database, and one that reads a hub hands it the rows the hub let its viewer
 * have, so every count and median is computed from rows already filtered by
 * the viewer's grant.
 *
 * - **Capacity** (`busy`, `slots`) adds up the hosts whose report is current.
 *   A stale or silent host is left out, named in `staleHosts`, and makes the
 *   answer `partial`; with no current host both are `null`, never zero.
 * - **Merges** are the distinct pull requests of the window, by repository
 *   and number whatever the case of the name, so two hosts that saw one merge
 *   count it once. The log says a pull request merged through a drive that
 *   ended `merged`, a delegated merge, or, where it holds neither, a
 *   follow-up's start, which only a merge causes. A delegated merge event is
 *   the authoritative merge time; a drive ending `merged` and a follow-up's
 *   start corroborate it, and of several such observations the earliest is
 *   kept. A merge no run observed is in no row and is not counted.
 * - **Cycle time** runs from the first pickup that names the pull request to
 *   its merge. The distinct samples are pooled and then their median is
 *   taken, never a median of medians. A merge whose pickup no row names is
 *   counted in `missing`.
 * - **Agent time** adds up the time ended runs held a slot inside the window,
 *   simultaneous runs each in full. A run still going has no row yet, and one
 *   whose row keeps no duration adds nothing and is named in `gaps`.
 * - **Stalls** count each new stall once: a target's stalled rows with
 *   nothing else between them are one stall, however many hosts or blockers
 *   reported it.
 */
import { isoFromMs, parseMs } from "./time.ts";

/** The windows the Health view offers. */
export const HEALTH_WINDOWS = ["yesterday", "7d", "14d"] as const;
export type HealthWindow = (typeof HEALTH_WINDOWS)[number];

/** One row of the outcome log, as far as the figures read it. */
export interface HealthRow {
  kind: "ended" | "event";
  at: string;
  repo: string;
  stage: string;
  /** `PR #7`, or an item's key. */
  target: string;
  class: string | null;
  event?: string;
  durationMs?: number | null;
  /** For a pickup's end: the station its work went to, whose address names the pull request it opened (`drive@owner/name#7`). */
  next?: object | null;
  /** For a delegated merge: the pull request it merged. */
  mergeAttempt?: { pr: number };
}

/** One host's slots, as its last report gave them. */
export interface LineHealthHost {
  host: string;
  name: string;
  /** Whether its report is recent enough to say what it runs now. */
  current: boolean;
  busy: number | null;
  slots: number | null;
  lastReportAt: string | null;
}

/** A day of the window, on the dashboard's clock. */
export interface HealthDaySpan {
  /** The date, `2026-11-03`. */
  day: string;
  fromMs: number;
  /** The first moment after it. */
  toMs: number;
}

/** The pickup-to-merge time of the distinct merges of a span. */
export interface HealthCycle {
  /** `null` when no merge of the span has a known pickup. */
  medianMs: number | null;
  samples: number;
  /** Merges whose pickup no row names. */
  missing: number;
}

/** One day of the window. */
export interface LineHealthDay {
  day: string;
  merged: number;
  cycle: HealthCycle;
  agentMs: number;
  stalls: number;
}

/** `GET /health`. */
export interface LineHealth {
  window: HealthWindow;
  from: string;
  to: string;
  /** Whether a host, a run or a part of the log is missing from the figures; `gaps` says which. */
  partial: boolean;
  /** The hosts whose report is stale or never came, by display name. */
  staleHosts: string[];
  /** Whether the log held more rows than one request reads: the oldest were left out. */
  truncated: boolean;
  /** Sessions the current hosts run; `null` when none is known. */
  busy: number | null;
  /** Account slots the current hosts have; `null` when none is known. */
  slots: number | null;
  hosts: LineHealthHost[];
  /**
   * The window's distinct pull requests by what became of them: `ready`
   * converged in it, `merged` merged in it, `waiting` converged or parked in
   * it and had not merged by its end, `lost` last ended in it on a failure.
   */
  outcomes: { ready: number; merged: number; waiting: number; lost: number };
  cycle: HealthCycle;
  agentMs: number;
  stalls: number;
  /** Each day of the window, the oldest first. */
  days: LineHealthDay[];
  /** Each figure that is not known or not whole, and why. */
  gaps: Array<{ field: string; reason: string }>;
}

/** A pull request's merge as the rows tell it, with the start of its first pickup where a row names it. */
interface Merge {
  mergedMs: number;
  pickedUpMs: number | null;
}

/** One row's word that a pull request merged; `observed` is the kind of observation it is. */
interface MergeSeen {
  key: string;
  mergedMs: number;
  observedMs: number;
  observed: "event" | "ended" | "followup";
}

/** What one pull request is keyed by across hosts. */
function workKey(repo: string, pr: number): string {
  return `${repo.toLowerCase()}#${pr}`;
}

function prOf(target: string): number | null {
  const found = /^PR #(\d+)$/.exec(target)?.[1];
  return found === undefined ? null : Number(found);
}

/** When an ended run started: its end less its duration; `null` when its row keeps no duration or no readable end. */
function startedMs(row: HealthRow): number | null {
  const end = parseMs(row.at);
  return typeof row.durationMs === "number" && Number.isFinite(end)
    ? end - row.durationMs
    : null;
}

/** The event a delegated merge that went through is logged under. */
const DELEGATED_MERGED = "delegated merge merged";

/** The merge a delegated-merge event records; `null` for any other event. */
function delegatedMergeSeen(
  row: HealthRow,
  observedMs: number,
): MergeSeen | null {
  const pr = row.mergeAttempt?.pr;
  if (row.event !== DELEGATED_MERGED || pr === undefined) return null;
  const key = workKey(row.repo, pr);
  return { key, mergedMs: observedMs, observedMs, observed: "event" };
}

/** What `row` says of a merge; `null` when it says nothing. */
function mergeSeen(row: HealthRow): MergeSeen | null {
  const observedMs = parseMs(row.at);
  if (!Number.isFinite(observedMs)) return null;
  if (row.kind === "event") return delegatedMergeSeen(row, observedMs);
  const pr = prOf(row.target);
  if (pr === null) return null;
  const key = workKey(row.repo, pr);
  if (row.class === "merged")
    return { key, mergedMs: observedMs, observedMs, observed: "ended" };
  const started = row.stage === "followup" ? startedMs(row) : null;
  return started === null
    ? null
    : { key, mergedMs: started, observedMs, observed: "followup" };
}

const OBSERVATION_RANK = { followup: 0, ended: 1, event: 2 } as const;

/**
 * Whether `a` says more of a merge than `b`: the merge event first, then a
 * drive ending `merged`, then a follow-up that implies it; of two observations
 * of the same kind the earliest is kept, so a later observation corroborates
 * and never moves the merge into another window.
 */
function outranks(a: MergeSeen, b: MergeSeen): boolean {
  if (a.observed !== b.observed)
    return OBSERVATION_RANK[a.observed] > OBSERVATION_RANK[b.observed];
  return a.observedMs < b.observedMs;
}

/** The pull request an ended pickup handed to its drive, by its key; `null` when the row names none. */
function pickupWork(row: HealthRow): string | null {
  if (row.kind !== "ended" || row.stage !== "pickup" || row.next == null)
    return null;
  const address = "address" in row.next ? row.next.address : null;
  const found =
    typeof address === "string" ? /^drive@(.+)#(\d+)$/.exec(address) : null;
  return found === null
    ? null
    : workKey(found[1] as string, Number(found[2] as string));
}

/** The start of the first pickup that names each pull request. */
function pickupStarts(rows: readonly HealthRow[]): Map<string, number> {
  const starts = new Map<string, number>();
  for (const row of rows) {
    const key = pickupWork(row);
    const at = startedMs(row);
    if (key !== null && at !== null && at < (starts.get(key) ?? Infinity))
      starts.set(key, at);
  }
  return starts;
}

/** The distinct merges the rows tell, by pull request. */
function mergesOf(rows: readonly HealthRow[]): Map<string, Merge> {
  const seen = new Map<string, MergeSeen>();
  for (const row of rows) {
    const merge = mergeSeen(row);
    const before = merge === null ? undefined : seen.get(merge.key);
    if (merge !== null && (before === undefined || outranks(merge, before)))
      seen.set(merge.key, merge);
  }
  const starts = pickupStarts(rows);
  return new Map(
    [...seen].map(([key, { mergedMs }]) => [
      key,
      { mergedMs, pickedUpMs: starts.get(key) ?? null },
    ]),
  );
}

/** The middle of `values`, the mean of the two middle ones for an even count; `null` for none. */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const low = sorted[(sorted.length - 1) >> 1] as number;
  const high = sorted[sorted.length >> 1] as number;
  return (low + high) / 2;
}

/** The pooled pickup-to-merge times of `merges`; a pickup later than its merge is no sample. */
function cycleOf(merges: readonly Merge[]): HealthCycle {
  const samples = merges.flatMap(({ mergedMs, pickedUpMs }) =>
    pickedUpMs === null || pickedUpMs > mergedMs ? [] : [mergedMs - pickedUpMs],
  );
  return {
    medianMs: medianOf(samples),
    samples: samples.length,
    missing: merges.length - samples.length,
  };
}

const within = (ms: number, span: { fromMs: number; toMs: number }): boolean =>
  ms >= span.fromMs && ms < span.toMs;

/** The slot time of ended runs inside `span`. */
function agentTime(
  rows: readonly HealthRow[],
  span: { fromMs: number; toMs: number },
): number {
  return rows.reduce((sum, row) => {
    const started = row.kind === "ended" ? startedMs(row) : null;
    if (started === null) return sum;
    const end = Math.min(parseMs(row.at), span.toMs);
    return sum + Math.max(0, end - Math.max(started, span.fromMs));
  }, 0);
}

/** What the window's runs with no recorded duration leave out of the figures. */
function durationGaps(
  rows: readonly HealthRow[],
  merges: ReadonlyMap<string, Merge>,
  span: { fromMs: number; toMs: number },
): LineHealth["gaps"] {
  const unmeasured = rows.filter(
    (row) =>
      row.kind === "ended" &&
      startedMs(row) === null &&
      within(parseMs(row.at), span),
  );
  const unplaced = new Set(
    unmeasured.flatMap((row) => {
      const pr = row.stage === "followup" ? prOf(row.target) : null;
      const key = pr === null ? null : workKey(row.repo, pr);
      return key === null || merges.has(key) ? [] : [key];
    }),
  );
  return [
    ...(unmeasured.length === 0
      ? []
      : [
          {
            field: "agentMs",
            reason: `runs with no recorded duration, left out: ${unmeasured.length}`,
          },
        ]),
    ...(unplaced.size === 0
      ? []
      : [
          {
            field: "outcomes",
            reason: `merged pull requests left out, as only a follow-up with no recorded duration names them: ${unplaced.size}`,
          },
        ]),
  ];
}

/** Each target's rows in order of time. */
function rowsByTarget(rows: readonly HealthRow[]): Map<string, HealthRow[]> {
  const byTarget = new Map<string, HealthRow[]>();
  for (const row of rows) {
    if (!Number.isFinite(parseMs(row.at))) continue;
    const key = `${row.repo.toLowerCase()} ${row.target}`;
    const held = byTarget.get(key);
    if (held === undefined) byTarget.set(key, [row]);
    else held.push(row);
  }
  for (const held of byTarget.values())
    held.sort((a, b) => parseMs(a.at) - parseMs(b.at));
  return byTarget;
}

/** When each new stall began: a stalled row whose target's row before it was not one. A row no class names (a hold, a nudge) ends no stall. */
function stallStarts(byTarget: ReadonlyMap<string, HealthRow[]>): number[] {
  return [...byTarget.values()].flatMap((rows) => {
    const classed = rows.filter((row) => row.class !== null);
    return classed.flatMap((row, i) =>
      row.class === "stalled" && classed[i - 1]?.class !== "stalled"
        ? [parseMs(row.at)]
        : [],
    );
  });
}

/** Ends that leave a pull request waiting on a person, a reset or an arm rather than lost. */
const WAITING_CLASSES: ReadonlySet<string> = new Set([
  "converged",
  "parked for a person",
  "quota wall",
  "sign-in failure",
  "arm pending",
  "stopped by person",
]);

/** Whether a row is the end of a run on a pull request in the window, leaving out the follow-up after its merge. */
const endedPrRun = (
  row: HealthRow,
  span: { fromMs: number; toMs: number },
): boolean =>
  row.kind === "ended" &&
  row.stage !== "followup" &&
  prOf(row.target) !== null &&
  within(parseMs(row.at), span);

/** What became of the window's pull requests. */
function outcomesOf(
  byTarget: ReadonlyMap<string, HealthRow[]>,
  merges: ReadonlyMap<string, Merge>,
  span: { fromMs: number; toMs: number },
): LineHealth["outcomes"] {
  const merged = [...merges.values()].filter((m) => within(m.mergedMs, span));
  const out = { ready: 0, merged: merged.length, waiting: 0, lost: 0 };
  for (const rows of byTarget.values()) {
    const ended = rows.filter((row) => endedPrRun(row, span));
    const last = ended.at(-1);
    if (last === undefined) continue;
    if (ended.some((row) => row.class === "converged")) out.ready++;
    const merge = merges.get(workKey(last.repo, prOf(last.target) as number));
    if (merge !== undefined && merge.mergedMs < span.toMs) continue;
    out[WAITING_CLASSES.has(last.class ?? "") ? "waiting" : "lost"]++;
  }
  return out;
}

/** The sum of a figure over the current hosts; `null` when none of them knows it. */
function total(
  hosts: readonly LineHealthHost[],
  figure: "busy" | "slots",
): number | null {
  const known = hosts.flatMap((host) => {
    const value = host[figure];
    return host.current && value !== null ? [value] : [];
  });
  return known.length === 0 ? null : known.reduce((sum, n) => sum + n, 0);
}

/** The current hosts whose report leaves out their sessions or their slots. */
const silentHosts = (hosts: readonly LineHealthHost[]): LineHealthHost[] =>
  hosts.filter(
    (host) => host.current && (host.busy === null || host.slots === null),
  );

/** Why a capacity figure is missing or short of the hosts. */
function capacityGaps(
  hosts: readonly LineHealthHost[],
  withheld: boolean,
  unread: string | null,
): LineHealth["gaps"] {
  if (withheld)
    return [
      {
        field: "slots",
        reason: "what a host runs is shown to a viewer of the whole fleet only",
      },
    ];
  const stale = hosts.filter((host) => !host.current);
  const silent = silentHosts(hosts);
  const named = (list: readonly LineHealthHost[]) =>
    list.map((host) => host.name).join(", ");
  return [
    ...(hosts.length === 0
      ? [{ field: "slots", reason: unread ?? "no host has reported" }]
      : []),
    ...(stale.length === 0
      ? []
      : [
          {
            field: "slots",
            reason: `left out, with no current report: ${named(stale)}`,
          },
        ]),
    ...(silent.length === 0
      ? []
      : [
          {
            field: "slots",
            reason: `does not report its slots: ${named(silent)}`,
          },
        ]),
  ];
}

/**
 * The figures of one window. `days` are the window's days, the oldest first
 * and without holes. `rows` may reach back before the window: a merge counts
 * by when it merged, and the pickup before it may lie earlier.
 * `capacityWithheld` says that the hosts' slots were kept from this viewer, and
 * `hostsUnread` why `hosts` is empty when a host did report and its report
 * could not be read.
 */
export function lineHealth(input: {
  window: HealthWindow;
  days: readonly HealthDaySpan[];
  rows: readonly HealthRow[];
  hosts: readonly LineHealthHost[];
  truncated: boolean;
  /** Log rows that did not read as rows; the figures leave them out. */
  rowsUnread?: number;
  capacityWithheld?: boolean;
  hostsUnread?: string;
}): LineHealth {
  const { window, days, rows, hosts, truncated } = input;
  const withheld = input.capacityWithheld === true;
  const span = {
    fromMs: days[0]?.fromMs ?? 0,
    toMs: days.at(-1)?.toMs ?? 0,
  };
  const merges = mergesOf(rows);
  const byTarget = rowsByTarget(rows);
  const stalls = stallStarts(byTarget);
  const mergedIn = (s: { fromMs: number; toMs: number }) =>
    [...merges.values()].filter((merge) => within(merge.mergedMs, s));
  const cycle = cycleOf(mergedIn(span));
  const staleHosts = hosts.filter((h) => !h.current).map((h) => h.name);
  const unmeasured = durationGaps(rows, merges, span);
  const rowsUnread = input.rowsUnread ?? 0;
  const gaps = [
    ...capacityGaps(hosts, withheld, input.hostsUnread ?? null),
    ...unmeasured,
    ...(rowsUnread === 0
      ? []
      : [
          {
            field: "rows",
            reason: `${rowsUnread} log rows did not read as rows, left out`,
          },
        ]),
  ];
  if (truncated)
    gaps.push({
      field: "days",
      reason:
        "the log held more rows than one request reads, so the oldest were left out",
    });
  if (cycle.missing > 0)
    gaps.push({
      field: "cycle",
      reason: `no pickup is recorded for ${cycle.missing} of the window's merges`,
    });
  return {
    window,
    from: isoFromMs(span.fromMs),
    to: isoFromMs(span.toMs),
    partial:
      truncated ||
      unmeasured.length > 0 ||
      staleHosts.length > 0 ||
      hosts.length === 0 ||
      (!withheld && silentHosts(hosts).length > 0) ||
      cycle.missing > 0 ||
      rowsUnread > 0,
    staleHosts,
    truncated,
    busy: withheld ? null : total(hosts, "busy"),
    slots: withheld ? null : total(hosts, "slots"),
    hosts: hosts.map((host) => ({
      ...host,
      // A stale report says what the host ran then, not now.
      busy: withheld || !host.current ? null : host.busy,
      slots: withheld || !host.current ? null : host.slots,
    })),
    outcomes: outcomesOf(byTarget, merges, span),
    cycle,
    agentMs: agentTime(rows, span),
    stalls: stalls.filter((at) => within(at, span)).length,
    days: days.map((day) => {
      const merged = mergedIn(day);
      return {
        day: day.day,
        merged: merged.length,
        cycle: cycleOf(merged),
        agentMs: agentTime(rows, day),
        stalls: stalls.filter((at) => within(at, day)).length,
      };
    }),
    gaps,
  };
}
