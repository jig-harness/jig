/**
 * Comparing two audit records: per-criterion changes, declined-entry standing,
 * configuration fields added since the prior plugin version, and module-level
 * attainment compared over the prior audit's criterion set (with today's full
 * catalog carried alongside).
 */
import {
  type Attainment,
  attained,
  attainedAsOf,
  type Criterion,
  EXPECTED_ABSENT,
  meets,
  type Module,
  NOT_EXAMINED,
  rank,
  type Score,
} from "./criteria.ts";
import type { AuditRecord, Declined } from "./record.ts";
import { compareVersions } from "./repo.ts";
import type { Schema } from "./schema.ts";

/** The scored criteria of a record, as `attained` reads them. */
export function scoresOf(record: AuditRecord): Map<string, Score> {
  const scores = new Map<string, Score>();
  for (const [key, entry] of record.criteria)
    if (entry.score !== null) scores.set(key, entry.score);
  return scores;
}

export type Change =
  | "fixed"
  | "regressed"
  | "still-open"
  | "unchanged"
  | "new"
  | "added-by-jig"
  | "reclassified"
  | "examined-since"
  | "no-longer-examined"
  | "not-examined"
  | "removed";

export interface CriterionChange {
  key: string;
  change: Change;
  prior: Score | null;
  current: Score | null;
}

type DeclinedStatus = "held" | "due" | "resolved" | "stale";

export interface Comparison {
  criteria: CriterionChange[];
  declined: { entry: Declined; status: DeclinedStatus; why: string }[];
  /** Configuration fields the plugin added after the prior audit's version. */
  newFields: string[];
  levels: {
    module: string;
    /** Level attained at the prior audit over the criteria its plugin version had. */
    prior: Attainment | null;
    /** Level attained now over that same criterion set (without criteria added after `prior.plugin_version`). */
    current: Attainment | null;
    /** Level attained now over today's full catalog (including criteria added since). */
    currentCatalog: Attainment | null;
  }[];
}

/** How a criterion scored both times changed against its pass bar. */
function scoredChange(
  before: Score,
  after: Score,
  requires: Criterion["requires"],
): Change {
  // Into or out of expected-absent is a change in what the repository
  // is, not in how well it follows the practice.
  if ((before === EXPECTED_ABSENT) !== (after === EXPECTED_ABSENT))
    return "reclassified";
  const [was, is] = [meets(before, requires), meets(after, requires)];
  if (!was && is) return "fixed";
  if (was && !is) return "regressed";
  if (rank(after) < rank(before)) return "regressed";
  return was ? "unchanged" : "still-open";
}

/**
 * How a criterion changed since the prior audit, run by plugin `priorVersion`.
 * One newer than that plugin was not part of the prior audit, whatever score
 * either record holds for it, `not-examined` included. Any other criterion
 * either audit left unexamined has no score to compare: it was examined since,
 * is no longer examined, or is unexamined both times.
 */
function criterionChange(
  criterion: Criterion,
  before: Score | null,
  after: Score,
  priorVersion: string,
): Change {
  // Decided before any score is read: a later backfill can leave the prior
  // record a score for a criterion that audit never had.
  if (criterion.since && compareVersions(criterion.since, priorVersion) > 0)
    return "added-by-jig";
  if (after === NOT_EXAMINED)
    return before === null || before === NOT_EXAMINED
      ? "not-examined"
      : "no-longer-examined";
  if (before === NOT_EXAMINED) return "examined-since";
  return before === null
    ? "new"
    : scoredChange(before, after, criterion.requires);
}

/** Whether every criterion `refs` names now meets its bar. */
function allMet(
  refs: string[],
  all: Map<string, Criterion>,
  scores: Map<string, Score>,
): boolean {
  return refs.every((r) => {
    const score = scores.get(r);
    const c = all.get(r);
    return score !== undefined && c !== undefined && meets(score, c.requires);
  });
}

/** Where a prior declined entry stands now. */
function declinedStatus(
  entry: Declined,
  all: Map<string, Criterion>,
  scores: Map<string, Score>,
  today: string,
): Comparison["declined"][number] {
  const criteriaRefs = entry.refs.filter((r) => !r.startsWith("config/"));
  // A configuration ref is settled by config-fit, not by criterion scores,
  // so an entry that names one is never resolved here.
  const namesConfig = criteriaRefs.length < entry.refs.length;
  const missing = criteriaRefs.filter((r) => !all.has(r));
  if (missing.length > 0)
    return {
      entry,
      status: "stale",
      why: `${missing.join(", ")} is no longer a criterion; decide again or drop it`,
    };
  if (
    !namesConfig &&
    criteriaRefs.length > 0 &&
    allMet(criteriaRefs, all, scores)
  )
    return {
      entry,
      status: "resolved",
      why: "every criterion it names now meets its bar; drop the entry",
    };
  if (entry.revisit_after && entry.revisit_after <= today)
    return {
      entry,
      status: "due",
      why: `revisit date ${entry.revisit_after} has passed`,
    };
  return { entry, status: "held", why: `held until: ${entry.revisit_when}` };
}

/**
 * The criterion refs of `record`'s declined entries the team still holds on
 * `today`, with the condition each waits for. Configuration refs are left to
 * config-fit, which decides whether a decline hides its finding.
 */
export function heldCriteria(
  record: AuditRecord,
  modules: readonly Module[],
  today: string,
): Map<string, string> {
  const all = new Map<string, Criterion>(
    modules.flatMap((m) => m.criteria.map((c) => [c.key, c] as const)),
  );
  const scores = scoresOf(record);
  const held = new Map<string, string>();
  for (const entry of record.declined)
    if (declinedStatus(entry, all, scores, today).status === "held")
      for (const ref of entry.refs)
        if (!ref.startsWith("config/")) held.set(ref, entry.revisit_when);
  return held;
}

/**
 * Compare a new record with the prior one. A criterion is `fixed` when it
 * now meets its bar and did not, `regressed` when it no longer meets it or
 * its rung dropped (below the bar too), `still-open` when it fails both times
 * on the same or a higher rung; one whose `since` is newer than the prior
 * audit's plugin version is `added-by-jig`, whatever either record scores it;
 * any other the prior record lacks is `new`. Any other criterion either record
 * leaves `not-examined` is reported apart (`examined-since`,
 * `no-longer-examined`, `not-examined`), never as fixed, regressed or new.
 * Module levels compare both records over the criteria the prior plugin
 * version had (`prior` and `current`), and also carry `currentCatalog` for
 * today's full catalog so added criteria never read as a level regression.
 */
export function compare(
  prior: AuditRecord,
  current: AuditRecord,
  modules: Module[],
  schema: Schema,
  today: string,
): Comparison {
  const all = new Map<string, Criterion>(
    modules.flatMap((m) => m.criteria.map((c) => [c.key, c] as const)),
  );
  const changes: CriterionChange[] = [];
  for (const [key, criterion] of all) {
    const before = prior.criteria.get(key)?.score ?? null;
    const after = current.criteria.get(key)?.score ?? null;
    if (after === null) continue;
    const change = criterionChange(
      criterion,
      before,
      after,
      prior.plugin_version,
    );
    changes.push({ key, change, prior: before, current: after });
  }
  for (const [key, entry] of prior.criteria)
    if (!all.has(key))
      changes.push({
        key,
        change: "removed",
        prior: entry.score,
        current: null,
      });

  const currentScores = scoresOf(current);
  const declined = prior.declined.map((entry) =>
    declinedStatus(entry, all, currentScores, today),
  );

  const newFields = schema.fields
    .filter(
      (f) => f.since && compareVersions(f.since, prior.plugin_version) > 0,
    )
    .map((f) => `${f.path} (since ${f.since})`);

  const priorScores = scoresOf(prior);
  const levels = modules.map((m) => ({
    module: `${m.module} ${m.name}`,
    prior: attainedAsOf(m, prior.plugin_version, priorScores),
    current: attainedAsOf(m, prior.plugin_version, currentScores),
    currentCatalog: attained(m, currentScores),
  }));
  return { criteria: changes, declined, newFields, levels };
}

const CHANGE_ORDER: Change[] = [
  "regressed",
  "fixed",
  "added-by-jig",
  "new",
  "still-open",
  "reclassified",
  "examined-since",
  "no-longer-examined",
  "removed",
];

/** A group's heading where the change's name does not read as words. */
const CHANGE_HEADING: Partial<Record<Change, string>> = {
  "examined-since": "examined since",
  "no-longer-examined": "no longer examined",
};

/** What a module attains, as a table cell says it. */
export function attainmentText(a: Attainment | null): string {
  if (a === null) return "incomplete";
  return a === NOT_EXAMINED ? "not examined" : a;
}

/**
 * One section per kind of change, each criterion listed, except the kinds
 * `counted` leaves to a count.
 */
function changeGroups(c: Comparison, counted: readonly Change[]): string[] {
  return CHANGE_ORDER.filter((change) => !counted.includes(change)).flatMap(
    (change) => {
      const rows = c.criteria.filter((r) => r.change === change);
      if (rows.length === 0) return [];
      return [
        `## ${CHANGE_HEADING[change] ?? change} (${rows.length})`,
        "",
        ...rows.map(
          (r) => `- ${r.key}: ${r.prior ?? "—"} → ${r.current ?? "—"}`,
        ),
        "",
      ];
    },
  );
}

/**
 * The comparison as Markdown. Against a prior record that examined every
 * criterion (one that declares no profile, or was drafted with
 * `--examine-all`), a record scoped to a profile leaves every criterion
 * beyond its target unexamined: those are counted in one line rather than
 * listed one by one (`--json` lists them). A current record that declares no
 * profile has no target to explain them, so they are listed.
 */
export function renderComparison(
  c: Comparison,
  prior: AuditRecord,
  current: AuditRecord,
): string {
  const lines = [
    `# Changes since the audit of ${prior.date} (plugin ${prior.plugin_version})`,
    "",
  ];
  const counted =
    current.profile !== undefined &&
    ![...prior.criteria.values()].some((e) => e.score === NOT_EXAMINED);
  lines.push(...changeGroups(c, counted ? ["no-longer-examined"] : []));
  const count = (change: Change) =>
    c.criteria.filter((r) => r.change === change).length;
  lines.push(`Unchanged and met: ${count("unchanged")}.`, "");
  if (counted && count("no-longer-examined") > 0)
    lines.push(
      `No longer examined: ${count("no-longer-examined")} criteria the prior audit scored lie beyond the new target and were not examined; the prior record keeps their scores (the draft carries each as a comment), and score.ts --draft --examine-all examines them again.`,
      "",
    );
  if (count("not-examined") > 0)
    lines.push(`Not examined: ${count("not-examined")}.`, "");
  if (c.newFields.length > 0)
    lines.push(
      "## Configuration fields added since",
      "",
      ...c.newFields.map((f) => `- ${f}`),
      "",
    );
  if (c.declined.length > 0) {
    lines.push("## Declined recommendations", "");
    for (const d of c.declined)
      lines.push(`- **${d.status}** ${d.entry.refs.join(", ")}: ${d.why}`);
    lines.push("");
  }
  const split = c.levels.some((l) => l.current !== l.currentCatalog);
  lines.push(
    "## Levels attained",
    "",
    ...(split
      ? [
          "| Module | Prior | Now (prior criteria) | Now (today's criteria) |",
          "|--------|-------|----------------------|------------------------|",
          ...c.levels.map(
            (l) =>
              `| ${l.module} | ${attainmentText(l.prior)} | ${attainmentText(l.current)} | ${attainmentText(l.currentCatalog)} |`,
          ),
        ]
      : [
          "| Module | Prior | Now |",
          "|--------|-------|-----|",
          ...c.levels.map(
            (l) =>
              `| ${l.module} | ${attainmentText(l.prior)} | ${attainmentText(l.current)} |`,
          ),
        ]),
  );
  return `${lines.join("\n")}\n`;
}
