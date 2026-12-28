/**
 * What config-fit asks the configured tracker: whether it answers for the
 * audited repository, whether configured facet stores are usable, and, on
 * GitHub Issues, where each facet the configuration leaves to the default
 * is kept (plugin/protocol/tracker-facets.md,
 * "Why a store is in force"). A facet that relies on the default waits on
 * detection before every read and write, and a store the default selected
 * changes only by what the tracker shows; naming it in `issue_tracker.facets`
 * commits it, so every facet without a named store is reported with the line
 * that names the store in force.
 */

import { readFileSync } from "node:fs";
import { JIRA_TIMEOUT_MS } from "../../../shared/tracker/jira/transport.ts";
import { openTracker } from "../../../shared/tracker/index.ts";
import { layeredConfig } from "../../../../../../plugin/shared/consumer.ts";
import {
  parseTrackerConfig,
  type TrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";
import { TrackerConfigError } from "../../../../../../plugin/shared/tracker/config-error.ts";
import type { Tracker } from "../../../../../../plugin/shared/tracker/port.ts";
import { at, type Finding } from "./schema.ts";
import { liveFieldOnlyCategories } from "./taxonomy-fit.ts";
import { trackerProbeable } from "./tracker-probe.ts";

/**
 * How long one question to the tracker may take: longer than one request's
 * own deadline, so an adapter that stalls on its credential (a token command
 * that prints nothing) reports that itself before this deadline ends the wait
 * with a bare refusal that names no cause.
 */
export const ANSWER_MS = JIRA_TIMEOUT_MS + 5_000;

/**
 * How long the open population counts may take. The counts are information,
 * not a check the configuration fails, so a tracker slow to estimate them
 * leaves them unchecked rather than holding the audit for a request's whole
 * deadline. The refusal then names only the bound: a request failure that
 * would have settled later, inside the request's own deadline, is not waited
 * for.
 */
export const COUNT_MS = 5_000;

/**
 * `ask`'s answer, or a refusal once it has given none within `ms`. The refusal
 * ends the wait at the bound even when `ask` does not heed its signal.
 */
async function within<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  ms = ANSWER_MS,
): Promise<T> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const reason = new Error(`no answer within ${ms / 1000} seconds`);
      // Reject first: an abort listener that settles the answer from inside
      // the abort cannot then win the race, nor replace the bound's message.
      reject(reason);
      deadline.abort(reason);
    }, ms);
  });
  try {
    // The race keeps a handler on the answer, so one settling after the bound
    // is not an unhandled rejection.
    return await Promise.race([ask(deadline.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves when the tracker answers for the team or repository; reads no issue. */
function reachTracker(tracker: Tracker): Promise<void> {
  return within((signal) => tracker.reach(signal));
}

/** Where a store keeps a facet, for a message. */
const STORE: Record<string, string> = {
  label: "labels",
  native: "the tracker's own field",
  field: "an issue field",
};

/**
 * Report failed configured stores for every adapter. On GitHub Issues, also
 * report conflicts and unchecked detection, and offer the line that names a
 * default store. Other adapters do not detect their defaults.
 */
export async function facetFindings(tracker: Tracker): Promise<Finding[]> {
  let stores: Awaited<ReturnType<Tracker["facetStores"]>>;
  try {
    stores = await within((signal) =>
      tracker.facetStores({ discovery: false, signal }),
    );
  } catch (e) {
    return [
      {
        id: "unchecked:issue_tracker.facets",
        severity: "warning",
        message: `where type, priority and size are kept is unchecked: ${e instanceof Error ? e.message : String(e)}`,
      },
    ];
  }
  return stores.facets.flatMap((f): Finding[] => {
    const at = `issue_tracker.facets.${f.facet}`;
    if (f.health?.status === "failed" && f.health.unavailable === true)
      return [
        {
          id: `unchecked:${at}`,
          severity: "warning",
          message: `whether ${f.facet}'s configured store can be used is unchecked: ${f.health.error}`,
        },
      ];
    if (f.health?.status === "failed")
      return [
        {
          id: `derivation:${at}`,
          severity: "error",
          message: `${f.facet}'s configured store cannot be used: ${f.health.error}; ${f.health.fails ?? "its reads and writes fail"}`,
        },
      ];
    if (
      tracker.adapter !== "github" ||
      f.why === "configured" ||
      f.why === "no facet"
    )
      return [];
    if (f.store === null)
      return [
        {
          id: `derivation:${at}`,
          severity: "error",
          message: `${f.problem ?? `${f.facet} has no store`}; until then every read and write of an issue fails`,
        },
      ];
    if (f.detection?.status === "failed")
      return [
        {
          id: `unchecked:${at}`,
          severity: "warning",
          message: `where ${f.facet} is kept is unchecked: ${f.detection.error}; every read and write of an issue fails until detection answers, or until ${at} names its store`,
        },
      ];
    const where =
      f.field === undefined ? STORE[f.store] : `the ${f.field} field`;
    return [
      {
        id: `suggestion:${at}`,
        severity: "suggestion",
        message: `${f.facet} is kept in ${where} (${f.why}), which no setting names, so every read and write of an issue waits on detecting it first; commit it: ${f.pin}`,
      },
    ];
  });
}

/**
 * Open population counts, where the adapter can compare its configured scope,
 * bounded by `ms` (`COUNT_MS`); a count past it is reported unchecked.
 */
export async function poolScopeFindings(
  tracker: Tracker,
  ms = COUNT_MS,
): Promise<Finding[]> {
  const read = tracker.poolScopeCounts?.bind(tracker);
  if (read === undefined) return [];
  try {
    const counts = await within(read, ms);
    const scope = counts.scoped
      ? `${counts.pool} within the configured pool issue-type scope`
      : "no pool issue-type scope is configured";
    return [
      {
        id: "info:issue_tracker.pool_scope",
        severity: "info",
        message: counts.approximate
          ? `open population (Jira's estimate of the open-issue query's selection; each issue type's own state map is not applied, so it can differ from the issues the pool reads): ${counts.project} issues in the project; ${scope}`
          : `open population: ${counts.project} issues in the project; ${scope}`,
      },
    ];
  } catch (e) {
    return [
      {
        id: "unchecked:issue_tracker.pool_scope",
        severity: "warning",
        message: `open population counts are unchecked: ${e instanceof Error ? e.message : String(e)}`,
      },
    ];
  }
}

/** Live-site verification of field-only taxonomy categories against the tracker. */
async function fieldOnlyTrackerFindings(
  tracker: Tracker,
  categories: ReadonlyArray<{ id: string; prefix: string; path?: string }>,
): Promise<Finding[]> {
  if (categories.length === 0) return [];
  if (tracker.fieldLabelProblems === undefined)
    return categories.map((c) => {
      const where = c.path === undefined ? "" : ` in ${c.path}`;
      return {
        id: `derivation:taxonomy.field_only:${c.id}`,
        severity: "error",
        message: `category '${c.id}'${where} is 'field_only: true', but the ${tracker.adapter} adapter has no field read as labels behind '${c.prefix}'; validate-labels --check-tracker refuses filings until 'field_only' is dropped or the mapping is fixed`,
      };
    });
  const check = tracker.fieldLabelProblems.bind(tracker);
  let problems: ReadonlyMap<string, string>;
  try {
    problems = await within((signal) =>
      check(
        categories.map((c) => c.prefix),
        signal,
      ),
    );
  } catch (e) {
    return [
      {
        id: "unchecked:taxonomy.field_only",
        severity: "warning",
        message: `whether field-only taxonomy categories have non-facet tracker fields behind them is unchecked: ${e instanceof Error ? e.message : String(e)}`,
      },
    ];
  }
  return categories.flatMap((c): Finding[] => {
    const problem = problems.get(c.prefix);
    if (problem === undefined) return [];
    const where = c.path === undefined ? "" : ` in ${c.path}`;
    return [
      {
        id: `derivation:taxonomy.field_only:${c.id}`,
        severity: "error",
        message: `category '${c.id}'${where} is 'field_only: true', but ${problem}; validate-labels --check-tracker refuses filings until 'field_only' is dropped or the mapping is fixed`,
      },
    ];
  });
}

/** Reach the tracker, then collect store health, field-only taxonomy backing, and population counts. */
async function probeTracker(
  tracker: Tracker,
  context: {
    config: Record<string, unknown>;
    root: string;
    emittedIds: ReadonlySet<string>;
  },
): Promise<Finding[]> {
  const categories = liveFieldOnlyCategories(
    context.config,
    context.root,
    context.emittedIds,
  );
  try {
    await reachTracker(tracker);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const reachError: Finding = {
      id: "derivation:issue_tracker",
      severity: "error",
      message: `the ${tracker.adapter} tracker cannot be reached: ${reason}`,
    };
    // When Jira reached the site and loaded field metadata, a broken
    // field_labels entry fails `reach()` with TrackerConfigError. Preserve
    // that reach error while still reporting category-specific findings.
    if (
      e instanceof TrackerConfigError &&
      e.field.startsWith("issue_tracker.jira.field_labels.")
    )
      return [
        reachError,
        ...(await fieldOnlyTrackerFindings(tracker, categories)),
      ];
    return [reachError];
  }
  return [
    ...(await facetFindings(tracker)),
    ...(await fieldOnlyTrackerFindings(tracker, categories)),
    ...(await poolScopeFindings(tracker)),
  ];
}

/**
 * Ask the tracker the configuration selects whether it answers for the
 * audited repository: its credential and its team or repository, never an
 * issue, whose contents are no part of reachability. The configuration is
 * `file` merged with this machine's user file and environment, as the skills
 * read it; one that sets no `issue_tracker` section is probed too: it runs on
 * the default adapter, which derives its repository from `root`'s `origin`.
 */
export async function trackerCheck(
  opts: {
    file: string;
    root: string;
    openTracker?: (config: TrackerConfig, root: string) => Tracker;
    env?: NodeJS.ProcessEnv;
  },
  configured: boolean,
  emitted: readonly Finding[],
): Promise<Finding[]> {
  if (!configured) return [];
  let config: Record<string, unknown> | undefined;
  try {
    const text = readFileSync(opts.file, "utf8");
    config = layeredConfig(opts.root, opts.env ?? process.env, text).values;
    const trackerConfig = parseTrackerConfig(config);
    if (!trackerProbeable(trackerConfig)) return [];
    const tracker = (opts.openTracker ?? openTracker)(trackerConfig, opts.root);
    return await probeTracker(tracker, {
      config,
      root: opts.root,
      emittedIds: new Set(emitted.map((f) => f.id)),
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return [
      {
        id: "derivation:issue_tracker",
        severity: "error",
        message:
          config === undefined
            ? `the tracker is unchecked: the configuration the skills read cannot be loaded, so every skill here refuses to run (${reason})`
            : `the ${String(at(config, "issue_tracker.adapter") ?? "github")} tracker cannot be reached: ${reason}`,
      },
    ];
  }
}
