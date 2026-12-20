/**
 * The filing check (plugin/CONFIGURATION.md, "issue_tracker.facets"):
 * a new issue carries a type, a priority (1 to 4) and a size, for each facet
 * the repository has, with no size asked of an epic (one carrying the epic
 * label, or filed as an issue type `issue_tracker.labels.epic_types` lists),
 * and a label of every other required group and category of its label taxonomy
 * (file-issue's label check), the size group's requirement being met by the
 * size facet wherever it is kept.
 *
 * It runs inside the tracker `openTracker()` returns, so every caller of
 * `createIssue` gets it: an incomplete issue is refused before anything is
 * written, naming what it lacks.
 */

import { existsSync } from "node:fs";
import { taxonomyAt } from "../../../../../../plugin/shared/taxonomy/config.ts";
import {
  lintTaxonomyFile,
  type Taxonomy,
} from "../../../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  familyRequired,
  missingRequired,
  SIZE_GROUP,
} from "../../taxonomy/validate.ts";
import {
  FACETS,
  type NewIssue,
  type Tracker,
  TrackerRequestError,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { isEpic } from "../../../../../../plugin/shared/tracker-labels.ts";
import {
  type Facets,
  usable,
} from "../../../../../../plugin/shared/tracker/facets/config.ts";
import { canonical } from "../../../../../../plugin/shared/tracker/facets/values.ts";

/**
 * What a new issue lacks: `type`, `priority` and `size` for the facets the
 * repository has, then the id of each other required taxonomy group or
 * category it carries no label of.
 */
export function incompleteness(
  issue: NewIssue,
  facets: Facets,
  taxonomy: Taxonomy | null,
  filed?: { labels: string[]; nativeType: string | null },
): string[] {
  const missing: string[] = [];
  if (usable(facets.type) && (issue.type ?? "").trim() === "")
    missing.push("type");
  if ((issue.priority ?? 0) === 0) missing.push("priority");
  const epic = isEpic(
    filed ?? { labels: issue.labels, nativeType: nativeTypeOf(issue, facets) },
    facets,
  );
  // An epic by its issue type stands for the epic label, and the type itself
  // for its own id, as when `validate-labels` reads the same issue.
  const typeId = typeIdOf(issue, facets);
  const presentFrom = (labels: string[]) => {
    const present = new Set(labels);
    if (epic) present.add(facets.epic);
    if (typeId !== "") present.add(typeId);
    return present;
  };
  // What is asked of the issue (the size, and each `not_required_on`) is judged
  // on the labels the adapter files; what it carries, on those asked for.
  const sizeGroup = taxonomy?.groups.find((g) => g.id === SIZE_GROUP);
  const sizeSpared =
    epic ||
    (sizeGroup !== undefined &&
      !familyRequired(sizeGroup, presentFrom(filed?.labels ?? issue.labels)));
  if (usable(facets.size) && !sizeSpared && (issue.size ?? "").trim() === "")
    missing.push("size");
  if (taxonomy !== null)
    missing.push(
      ...missingRequired(
        [...presentFrom(issue.labels)],
        taxonomy,
        [SIZE_GROUP],
        [...presentFrom(filed?.labels ?? issue.labels)],
      ),
    );
  return missing;
}

/** The type's id as the facet spells it, ignoring the caller's case and spacing. */
function typeIdOf(issue: NewIssue, facets: Facets): string {
  const typed = (issue.type ?? "").trim();
  return (
    (usable(facets.type) ? canonical(facets.type.values, typed) : null) ?? typed
  );
}

/** The issue type a new issue is filed as, where its type facet is the issue type. */
function nativeTypeOf(issue: NewIssue, facets: Facets): string | null {
  const slot = facets.type;
  if (!usable(slot) || slot.store !== "native" || issue.type === undefined)
    return null;
  return slot.map?.toTracker(issue.type) ?? issue.type;
}

/** The repository's label taxonomy, `null` when absent, or a refusal when invalid. */
export function readTaxonomy(root: string, setting: string): Taxonomy | null {
  const path = taxonomyAt(root, setting);
  if (!existsSync(path)) return null;
  const result = lintTaxonomyFile(path);
  if (result.taxonomy === null)
    throw new TrackerRequestError(
      "invalid",
      "the label taxonomy failed lint; repair it before filing",
    );
  return result.taxonomy;
}

/** "a, b and c". */
export function listed(items: string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Why an incomplete filing is refused, naming what it lacks. */
function incompleteRefusal(missing: string[]): string {
  const facets = missing.filter((m) =>
    ["type", "priority", "size"].includes(m),
  );
  const groups = missing.filter((m) => !facets.includes(m));
  const named = [
    ...facets.map((f) => `no ${f}`),
    ...groups.map((g) => `no ${g} label`),
  ];
  const how = [
    facets.length > 0
      ? `"type", "priority" (1 to 4) and "size" in the issue do-item tracker create reads (an epic needs no size)`
      : "",
    groups.length > 0
      ? "a label of each required group and category of the label taxonomy"
      : "",
  ].filter((s) => s !== "");
  return `refused to file an issue with ${listed(named)}: every issue is filed with its type, priority and size, so give ${listed(how)}`;
}

/** `tracker` with every `createIssue` checked: an incomplete issue is refused before anything is written. */
export function checkedTracker(
  tracker: Tracker,
  facets: Facets,
  taxonomy: Taxonomy | null | (() => Taxonomy | null),
): Tracker {
  return {
    ...tracker,
    async createIssue(issue) {
      const problems = [facets.type, facets.priority, facets.size].flatMap(
        (f) => (usable(f) || f.problem === null ? [] : [f.problem]),
      );
      if (problems.length > 0)
        throw new TrackerRequestError("invalid", problems.join("; "));
      // The adapter resolves a child's type and a type kept as a label.
      const filed = await tracker.filedAs?.(issue);
      let missing = incompleteness(
        issue,
        facets,
        typeof taxonomy === "function" ? taxonomy() : taxonomy,
        filed,
      );
      if (filed !== undefined && tracker.unavailableFacets !== undefined) {
        const unavailable = new Set<string>(
          await tracker.unavailableFacets(
            filed.nativeType,
            FACETS.filter((facet) => missing.includes(facet)),
          ),
        );
        missing = missing.filter((name) => !unavailable.has(name));
      }
      if (missing.length > 0)
        throw new TrackerRequestError("refused", incompleteRefusal(missing));
      return tracker.createIssue(issue);
    },
  };
}
