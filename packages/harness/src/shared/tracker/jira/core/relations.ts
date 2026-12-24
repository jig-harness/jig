/** Interpret native Jira issue links with one repository's configured link types. */
import type { IssueRelation } from "../../../../../../../plugin/shared/tracker/port.ts";
import type { RelationLink } from "./client.ts";
import type { JiraIssue, JiraLink } from "./read.ts";
import {
  LINKED_RELATIONS,
  type LinkedRelation,
} from "../../../../../../../plugin/shared/tracker/jira/settings-pure.ts";

const SIDES: Record<
  LinkedRelation,
  [IssueRelation["type"], IssueRelation["type"]]
> = {
  blocks: ["blocks", "blocked_by"],
  duplicate: ["duplicate", "duplicated_by"],
  related: ["related", "related"],
};

/** The relation one link records, from the issue's side; `null` when no configured link type names it. */
export function relationOfLink(
  link: Pick<JiraLink, "type" | "direction" | "issue">,
  types: Record<LinkedRelation, RelationLink[]>,
): IssueRelation | null {
  for (const relation of LINKED_RELATIONS) {
    const entry = types[relation].find(
      (type) =>
        type.name.trim().toLowerCase() === link.type.trim().toLowerCase(),
    );
    if (entry === undefined) continue;
    const forward = (link.direction === "outward") !== entry.inverted;
    return { type: SIDES[relation][forward ? 0 : 1], issue: link.issue };
  }
  return null;
}

export function relationsOf(
  issue: Pick<JiraIssue, "links">,
  types: Record<LinkedRelation, RelationLink[]>,
): IssueRelation[] {
  const out = issue.links.flatMap((link) => {
    const relation = relationOfLink(link, types);
    return relation === null ? [] : [relation];
  });
  const ids = out.map((relation) => `${relation.type} ${relation.issue}`);
  return out.filter((_, index) => ids.indexOf(ids[index] as string) === index);
}
