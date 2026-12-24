// Scope: which repository an issue of a Linear team is worked in. The operator
// maps a team to one repository, or to several by label. The team's binding
// names the repositories a person confirmed, and a label chooses only among
// those.
import {
  confirmedRepositories,
  type TrackerBinding,
} from "../core/source-bindings/mode-record.ts";

/** Repository IDs by the label that names each one. */
export interface LabelledRepositories {
  /** Where an issue goes whose labels name no repository. Without it, such an
   * issue is shown and not offered. */
  readonly default?: string;
  readonly byLabel: Readonly<Record<string, string>>;
}

/** One repository ID for every issue of the team, or one chosen by label. */
export type TeamRepositories = string | LabelledRepositories;

/** Every repository of the mapping once: the default, then by label. */
export const mappedRepositories = (
  mapping: TeamRepositories | undefined,
): readonly string[] => {
  if (mapping === undefined) return [];
  if (typeof mapping === "string") return [mapping];
  return [
    ...new Set([
      ...(mapping.default === undefined ? [] : [mapping.default]),
      ...Object.values(mapping.byLabel),
    ]),
  ];
};

/** Why an issue of a mapped team is offered nowhere. */
export type RouteRefusal =
  | "labels-unread"
  | "repository-unlabelled"
  | "several-repositories"
  | "repository-unconfirmed";

export interface IssueRoute {
  /** The repository that the issue is worked in. With a refusal, the one whose
   * viewers see the issue wait. */
  readonly repositoryId: string;
  readonly refusal?: RouteRefusal;
}

/** The IDs of the repositories that a person confirmed for the team. */
export const confirmedIds = (
  binding: TrackerBinding | undefined,
): ReadonlySet<string> =>
  new Set(confirmedRepositories(binding).map(({ repoId }) => repoId));

/**
 * Where one issue goes. `labels` is null when the source did not show them all.
 * With `confirmed`, a repository that is not among them is refused, and the
 * issue is shown in one that is: a mapping alone shows nobody a team's issues.
 */
export function routeIssue(
  mapping: TeamRepositories,
  labels: readonly string[] | null,
  confirmed?: ReadonlySet<string>,
): IssueRoute {
  if (typeof mapping === "string") return { repositoryId: mapping };
  const all = mappedRepositories(mapping);
  const waitsIn = (among: readonly string[], refusal: RouteRefusal) => {
    const isConfirmed = (id: string) => !confirmed || confirmed.has(id);
    const shownIn =
      among.find(isConfirmed) ?? all.find(isConfirmed) ?? all[0] ?? "";
    return { repositoryId: shownIn, refusal };
  };
  if (labels === null) return waitsIn(all, "labels-unread");
  const named = [
    ...new Set(
      labels.flatMap((label) =>
        Object.hasOwn(mapping.byLabel, label)
          ? [mapping.byLabel[label] ?? ""]
          : [],
      ),
    ),
  ];
  if (named.length > 1) return waitsIn(named, "several-repositories");
  const chosen = named[0] ?? mapping.default;
  if (chosen === undefined) return waitsIn(all, "repository-unlabelled");
  return confirmed && !confirmed.has(chosen)
    ? waitsIn(all, "repository-unconfirmed")
    : { repositoryId: chosen };
}

const REFUSALS: Readonly<Record<RouteRefusal, string>> = {
  "labels-unread": "Linear did not show all its labels.",
  "repository-unlabelled":
    "none of its labels names a repository of its team, and the team has no default.",
  "several-repositories": "its labels name more than one repository.",
  "repository-unconfirmed":
    "nobody confirmed the repository that its label names for its team. A person confirms it with bind-source.",
};

/** The refusal as a person reads it in Work. */
export const routeRefusalText = (refusal: RouteRefusal): string =>
  `Not offered (${refusal}): ${REFUSALS[refusal]}`;
