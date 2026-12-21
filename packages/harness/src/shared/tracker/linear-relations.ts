/**
 * The relations of the Linear adapter (`linear.ts`): reading an issue's
 * relations in both directions, recording one, and removing a `blocks`
 * relation. Linear records `a blocks b` once, as a relation of `a` whose
 * `relatedIssue` is `b`; `b` sees it among its inverse relations.
 */

import { assertMutationOk, record, ShapeError, str } from "./linear-shapes.ts";
import type { Pager } from "./linear-queue.ts";
import type { LinearTransport } from "./linear-transport.ts";
import {
  type IssueRelation,
  type Tracker,
  TrackerRequestError,
} from "../../../../../plugin/shared/tracker/port.ts";
import { ISSUE_ID_QUERY, issueOrNull } from "./linear-issue-read.ts";
import { checkRelation, checkUnrelation, refuseSameIssue } from "./requests.ts";

const RELATIONS_QUERY = `
query TrackerRelations($id: String!, $after: String) {
  issue(id: $id) {
    relations(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id type relatedIssue { id identifier } }
    }
  }
}`;

const INVERSE_RELATIONS_QUERY = `
query TrackerInverseRelations($id: String!, $after: String) {
  issue(id: $id) {
    inverseRelations(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id type issue { identifier } }
    }
  }
}`;

const RELATE_MUTATION = `
mutation TrackerRelate($input: IssueRelationCreateInput!) {
  issueRelationCreate(input: $input) { success }
}`;

const UNRELATE_MUTATION = `
mutation TrackerUnrelate($id: String!) {
  issueRelationDelete(id: $id) { success }
}`;

/**
 * Linear's relation type that records no decision: a relation the tracker
 * suggests by likeness, which the port has no counterpart for.
 */
const SUGGESTED_RELATION = "similar";

/** One relation node, seen from the issue read; `[]` for a suggestion. */
export function parseRelation(
  raw: unknown,
  where: string,
  other: "relatedIssue" | "issue",
): IssueRelation[] {
  const n = record(raw, where);
  const type = str(n.type, `${where}.type`);
  const issue = str(
    record(n[other], `${where}.${other}`).identifier,
    `${where}.${other}.identifier`,
  );
  if (type === SUGGESTED_RELATION) return [];
  const outgoing = other === "relatedIssue";
  if (type === "blocks")
    return [{ type: outgoing ? "blocks" : "blocked_by", issue }];
  // Linear's `duplicate` marks the relation's `issue` as the duplicate of its
  // `relatedIssue`.
  if (type === "duplicate")
    return [{ type: outgoing ? "duplicate" : "duplicated_by", issue }];
  if (type === "related") return [{ type, issue }];
  // A relation this port cannot name could be the one that blocks the issue,
  // so it fails the read rather than vanishing from it.
  throw new ShapeError(`${where}: unknown relation type '${type}'`);
}

/** What the relation operations need of the adapter. */
export interface RelationOptions {
  transport: LinearTransport;
  /** Every page of one connection (`linear.ts`'s `pageAll`). */
  pageAll: Pager;
}

/** The relation operations of a Linear tracker. */
export function relationOperations({
  transport,
  pageAll,
}: RelationOptions): Pick<Tracker, "listRelations" | "relate" | "unrelate"> {
  async function issueId(key: string, signal?: AbortSignal): Promise<string> {
    const issue = await issueOrNull(transport, ISSUE_ID_QUERY, key, signal);
    if (issue === null)
      throw new TrackerRequestError(
        "unresolved",
        `issue ${key} does not exist in Linear, or is not visible`,
      );
    return str(issue.id, `issue ${key}.id`);
  }

  /** The raw relation nodes of `key` in one direction. */
  const nodes = (
    key: string,
    query: string,
    field: "relations" | "inverseRelations",
    signal?: AbortSignal,
  ) =>
    pageAll(
      transport,
      query,
      { id: key },
      (d) => record(d.issue, `issue ${key}`)[field],
      `${field} of ${key}`,
      signal,
    );

  return {
    async listRelations(key) {
      const read = async (
        query: string,
        field: "relations" | "inverseRelations",
        other: "relatedIssue" | "issue",
      ) =>
        (await nodes(key, query, field)).flatMap((raw, i) =>
          parseRelation(raw, `${field} of ${key}[${i}]`, other),
        );
      return [
        ...(await read(RELATIONS_QUERY, "relations", "relatedIssue")),
        ...(await read(INVERSE_RELATIONS_QUERY, "inverseRelations", "issue")),
      ];
    },

    async relate(key, type, target, signal) {
      checkRelation(key, type, target);
      const id = await issueId(key, signal);
      const relatedIssueId = await issueId(target, signal);
      const input = { issueId: id, relatedIssueId, type };
      const data = await transport(RELATE_MUTATION, { input }, signal);
      assertMutationOk(
        record(data, "data").issueRelationCreate,
        `recording that ${key} ${type} ${target}`,
      );
    },

    async unrelate(key, type, target, signal) {
      checkUnrelation(key, type, target);
      const own = await issueId(key, signal);
      const relatedIssueId = await issueId(target, signal);
      refuseSameIssue([own, relatedIssueId], key, target, key);
      const where = `relations of ${key}`;
      const held = (
        await nodes(key, RELATIONS_QUERY, "relations", signal)
      ).flatMap((raw, i) => {
        const n = record(raw, `${where}[${i}]`);
        const other = record(n.relatedIssue, `${where}[${i}].relatedIssue`);
        return str(n.type, `${where}[${i}].type`) === type &&
          str(other.id, `${where}[${i}].relatedIssue.id`) === relatedIssueId
          ? [str(n.id, `${where}[${i}].id`)]
          : [];
      });
      for (const id of held) {
        const data = await transport(UNRELATE_MUTATION, { id }, signal);
        assertMutationOk(
          record(data, "data").issueRelationDelete,
          `removing that ${key} ${type} ${target}`,
        );
      }
      return held.length > 0;
    },
  };
}
