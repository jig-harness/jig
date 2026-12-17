/**
 * Which changes a procedure is tried on, decided before any result is seen
 * ([pilot protocol](../../../docs/procedure-pilot.md) § Select before looking
 * at results). Everything here is a function of the range, the study file and
 * what each change edits, so the same study always selects the same cases in
 * the same order.
 *
 * Changes with a known answer are set aside first. The rest that the procedure
 * could say something about are ranked by a digest nobody can steer, and the
 * first of them are the ordinary sample.
 */
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { sha256 } from "../canonical.ts";
import type { StudyCase } from "../store/records.ts";
import type { Change } from "./commits.ts";
import type { Known, Study } from "./study-file.ts";

export type Cohort = StudyCase["cohort"];
export type Basis = StudyCase["basis"];

/** What a procedure makes of a change by its paths and records alone. */
export interface Eligibility {
  /** `unknown` keeps the change in the pool, as a case that will be incomplete. */
  state: "eligible" | "unknown" | "excluded";
  /** What a case of it is about. */
  scope: string;
  basis: Basis;
  /** Why it is excluded or unknown; `null` when it is eligible. */
  reason: string | null;
}

export interface Examined extends Change {
  eligibility: Eligibility;
}

/** One case of a study, in the order it runs. */
export interface Chosen extends Change {
  case: string;
  scope: string;
  cohort: Cohort;
  basis: Basis;
  eligibility: Eligibility["state"];
  /** For a control that was matched to an incident, that incident's case. */
  matches: string | null;
}

export interface Selection {
  instance: string;
  counts: {
    changes: number;
    excluded: number;
    eligible: number;
    unknown: number;
    ordinary: number;
    incidents: number;
    /** Incidents with a clean change beside them. */
    matched: number;
    controls: number;
  };
  /** In the order they run. */
  cases: Chosen[];
  exclusions: { case: string; head: string; reason: string }[];
  /** The changes of the pool that could not be read, and why. */
  unread: { case: string; reason: string }[];
  /** The incidents without a clean change beside them. */
  unmatched: string[];
}

export interface SelectInput {
  instance: string;
  seed: string;
  sample: number;
  /** The range, oldest first. */
  changes: readonly Examined[];
  development: readonly string[];
  known: Known;
  exclude: Study["exclude"];
  /** The study's extra controls. */
  controls: readonly Examined[];
  /** One text for the set of change areas a change of the range is in, under the catalog at the range's end. */
  areasOf: (head: string) => string;
}

/** A case's name. It comes from the change alone, which both reports may know. */
export const caseNameOf = (head: string): string => `c-${head.slice(0, 16)}`;

/** Ascending rank, and of two with one rank the lower head first. */
export const byRank = (
  a: { rank: string; head: string },
  b: { rank: string; head: string },
): number => byCodeUnit(a.rank, b.rank) || byCodeUnit(a.head, b.head);

const chosen = (
  { eligibility, ...change }: Examined,
  cohort: Cohort,
  matches: string | null = null,
): Chosen => ({
  case: caseNameOf(change.head),
  ...change,
  scope: eligibility.scope,
  cohort,
  basis: eligibility.basis,
  eligibility: eligibility.state,
  matches,
});

/** The first head the study names that is no change of the range; `null` when each is one. */
function stranger(
  { development, known, exclude, instance }: SelectInput,
  inRange: ReadonlyMap<string, unknown>,
): string | null {
  const named = [
    ...development,
    ...known.incidents,
    ...known.clean,
    ...exclude
      .filter((one) => one.instance === instance)
      .map(({ head }) => head),
  ];
  return named.find((head) => !inRange.has(head)) ?? null;
}

/** An incident, and the clean change to run beside it when one matches. */
interface Incident {
  incident: Examined;
  control: Examined | null;
}

/** The incidents, oldest first, each with the nearest earlier clean change in the same areas that no older incident took. */
function matchIncidents(
  { changes, known, areasOf }: SelectInput,
  available: (head: string) => boolean,
): Incident[] {
  const used = new Set<string>();
  const clean = new Set(
    changes
      .filter(
        ({ head, eligibility }) =>
          known.clean.includes(head) &&
          available(head) &&
          eligibility.state !== "excluded",
      )
      .map(({ head }) => head),
  );
  return changes.flatMap((incident, at) => {
    if (!known.incidents.includes(incident.head)) return [];
    if (!available(incident.head)) return [];
    if (incident.eligibility.state === "excluded") return [];
    const areas = areasOf(incident.head);
    const control =
      changes
        .slice(0, at)
        .findLast(
          ({ head }) =>
            clean.has(head) && !used.has(head) && areasOf(head) === areas,
        ) ?? null;
    if (control !== null) used.add(control.head);
    return [{ incident, control }];
  });
}

/** Why each excluded change is no case, in the range's order. What a person excluded keeps their words. */
function exclusionsIn(
  { changes, development, exclude, instance }: SelectInput,
  setAside: ReadonlySet<string>,
): Map<string, string> {
  const named = new Map([
    ...development.map(
      (head) => [head, "a change the procedures were developed on"] as const,
    ),
    ...exclude
      .filter((one) => one.instance === instance)
      .map(({ head, reason }) => [head, reason] as const),
  ]);
  const reasons = new Map<string, string>();
  for (const { head, eligibility } of changes) {
    const reason =
      named.get(head) ??
      (eligibility.state === "excluded" && !setAside.has(head)
        ? (eligibility.reason ?? "not eligible")
        : undefined);
    if (reason !== undefined) reasons.set(head, reason);
  }
  return reasons;
}

/** The first `sample` of `pool` by their rank. */
const sampleOf = (
  { seed, instance, sample }: SelectInput,
  pool: readonly Examined[],
): Examined[] =>
  pool
    .map((one) => ({
      one,
      head: one.head,
      rank: sha256(`${seed}/${instance}/${one.head}`),
    }))
    .sort(byRank)
    .slice(0, sample)
    .map(({ one }) => one);

/** The cases of one procedure and why each other change is none. */
export function selectCases(
  input: SelectInput,
): Outcome<Selection, "selection"> {
  const { instance, changes, development, exclude, known } = input;
  const controls = input.controls.filter(
    ({ eligibility }) => eligibility.state !== "excluded",
  );
  const inRange = new Map(changes.map((change) => [change.head, change]));
  const missing = stranger(input, inRange);
  if (missing !== null)
    return failed(
      "selection",
      `the study names ${missing} for ${instance}, which is no change of its range`,
    );
  const taken = new Set([
    ...development,
    ...exclude
      .filter((one) => one.instance === instance)
      .map((one) => one.head),
  ]);
  const incidents = matchIncidents(input, (head) => !taken.has(head));
  const clean = changes.filter(
    ({ head, eligibility }) =>
      known.clean.includes(head) &&
      !taken.has(head) &&
      eligibility.state !== "excluded",
  );
  const matchedControls = new Set(
    incidents.flatMap(({ control }) =>
      control === null ? [] : [control.head],
    ),
  );
  const unmatchedClean = clean.filter(({ head }) => !matchedControls.has(head));
  const setAside = new Set([
    ...incidents.flatMap(({ incident, control }) =>
      control === null ? [incident.head] : [incident.head, control.head],
    ),
    ...unmatchedClean.map(({ head }) => head),
    ...controls.map(({ head }) => head),
  ]);
  const reasons = exclusionsIn(input, setAside);
  for (const { head, eligibility } of input.controls)
    if (eligibility.state === "excluded" && !reasons.has(head))
      reasons.set(head, eligibility.reason ?? "not eligible");
  const pool = changes.filter(
    ({ head }) => !setAside.has(head) && !reasons.has(head),
  );
  const ordinary = sampleOf(input, pool);
  const unmatched = incidents
    .filter(({ control }) => control === null)
    .map(({ incident }) => caseNameOf(incident.head));
  const unknown = pool.filter((one) => one.eligibility.state === "unknown");
  return ok({
    instance,
    counts: {
      changes: changes.length,
      excluded: reasons.size,
      eligible: pool.length - unknown.length,
      unknown: unknown.length,
      ordinary: ordinary.length,
      incidents: incidents.length,
      matched: incidents.length - unmatched.length,
      controls: matchedControls.size + unmatchedClean.length + controls.length,
    },
    cases: [
      ...ordinary.map((one) => chosen(one, "ordinary")),
      ...incidents.flatMap(({ incident, control }) => [
        chosen(incident, "incident"),
        ...(control === null
          ? []
          : [chosen(control, "control", caseNameOf(incident.head))]),
      ]),
      ...unmatchedClean.map((one) => chosen(one, "control")),
      ...controls.map((one) => chosen(one, "control")),
    ],
    exclusions: [...reasons].map(([head, reason]) => ({
      case: caseNameOf(head),
      head,
      reason,
    })),
    unread: unknown.map(({ head, eligibility }) => ({
      case: caseNameOf(head),
      reason: eligibility.reason ?? "it could not be read",
    })),
    unmatched,
  });
}
