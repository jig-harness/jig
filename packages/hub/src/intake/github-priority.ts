// Scope: read an issue's rank from the repository's configured GitHub field.
import { object } from "../server/wire.ts";
import {
  githubIssueBlockers,
  githubIssueParent,
  issueLabels,
} from "./github-facts.ts";
import { type answerErrors, wholeList } from "./graphql.ts";
import { instantMs, itemNumber, type Json, stated } from "./values.ts";

export const PRIORITY_POLICY =
  "priorityPolicy: object(expression: $policy) { ... on Blob { oid text isTruncated } }";

export const ISSUE_FIELD_VALUES = `issueFieldValues(first: 25) {
  nodes {
    ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } }
    ... on IssueFieldTextValue { value field { ... on IssueFieldText { name } } }
    ... on IssueFieldNumberValue { value field { ... on IssueFieldNumber { name } } }
  }
  pageInfo { hasNextPage }
}`;

const RANKS = ["urgent", "high", "medium", "low"] as const;
const fold = (value: string) => value.trim().toLowerCase();

function priorityEntry(value: unknown) {
  const blob = object(value);
  if (
    blob?.isTruncated !== false ||
    typeof blob.text !== "string" ||
    blob.text.length > 256_000
  )
    return undefined;
  try {
    const policy = object(Bun.YAML.parse(blob.text));
    const tracker = object(policy?.issue_tracker);
    return object(object(tracker?.facets)?.priority);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function optionRanks(value: unknown) {
  const configured = new Map(
    Object.entries(object(value) ?? {}).map(([key, names]) => [
      fold(key),
      names,
    ]),
  );
  return RANKS.map((rank, index) => {
    const names = configured.get(rank) ?? rank;
    return {
      rank: index + 1,
      names: (Array.isArray(names) ? names : [names]).flatMap((name) => {
        if (typeof name === "number" && Number.isFinite(name))
          return [String(name)];
        return typeof name === "string" && fold(name) !== "" ? [name] : [];
      }),
    };
  });
}

function fieldValue(fields: unknown, selected: string) {
  const list = object(fields);
  if (!Array.isArray(list?.nodes)) return { value: null, complete: true };
  const matches = list.nodes.map(object).filter((node) => {
    const name = object(node?.field)?.name;
    return typeof name === "string" && fold(name) === selected;
  });
  return {
    value:
      matches.length === 1
        ? (matches[0]?.name ?? matches[0]?.value)
        : undefined,
    complete: object(list.pageInfo)?.hasNextPage === false,
  };
}

/** The same mapping is used by a detailed issue read and by its listing. */
export function issuePriority(policy: unknown) {
  const entry = priorityEntry(policy);
  const field = entry?.store === "native" ? "Priority" : entry?.field;
  if (
    typeof field !== "string" ||
    (entry?.store !== "native" && entry?.store !== "field")
  )
    return () => (policy === undefined ? undefined : null);
  const selected = fold(field);
  const ranks = optionRanks(entry.values);
  return (issue: Json): number | null | undefined => {
    const { value, complete } = fieldValue(issue.issueFieldValues, selected);
    // A cut page can reveal the configured field, but cannot prove it absent.
    if (value === undefined && !complete) return undefined;
    const matches = ranks.filter(({ names }) =>
      names.some((name) =>
        typeof value === "number"
          ? Number(name) === value
          : typeof value === "string" && fold(name) === fold(value),
      ),
    );
    return matches.length === 1 ? (matches[0]?.rank ?? null) : null;
  };
}

type GraphqlError = ReturnType<typeof answerErrors>[number];

export const priorityPolicyError = ({ path }: GraphqlError) =>
  path[0] === "repository" && path[1] === "priorityPolicy";

export function issuePriorityError(error: GraphqlError) {
  const [root, key, field] = error.path;
  return (
    priorityPolicyError(error) ||
    (root === "repository" && key === "issue" && field === "issueFieldValues")
  );
}

export function readIssuePriority(
  repository: Json,
  issue: Json,
  errors: readonly GraphqlError[],
) {
  const rank = issuePriority(
    errors.some(priorityPolicyError) ? null : repository.priorityPolicy,
  );
  return errors.some(({ path }) => path[1] === "issue") ? null : rank(issue);
}

type ListingField = "issueFieldValues" | "parent" | "blockedBy";

export function failedListingField({
  path,
}: GraphqlError): { index: number; field: ListingField } | undefined {
  const [root, key, field, index, listField] = path;
  return root === "repository" &&
    key === "issues" &&
    field === "nodes" &&
    typeof index === "number" &&
    (listField === "issueFieldValues" ||
      listField === "parent" ||
      listField === "blockedBy")
    ? { index, field: listField }
    : undefined;
}
export function listedIssue(
  node: unknown,
  rank: ReturnType<typeof issuePriority>,
  failed: readonly ListingField[] | undefined,
  context: Parameters<typeof githubIssueParent>[1],
) {
  const issue = object(node);
  const number = itemNumber(issue?.number);
  const updatedAtMs = instantMs(issue?.updatedAt);
  if (!issue || number === undefined || updatedAtMs === undefined) return [];
  const priority = failed?.includes("issueFieldValues") ? null : rank(issue);
  const { complete, ...parent } = githubIssueParent(issue, context);
  const blockedBy = failed?.includes("blockedBy")
    ? null
    : (wholeList(githubIssueBlockers(issue, context.forgeId)) ??
      (issue.blockedBy === undefined ? undefined : null));
  return [
    {
      itemId: String(number),
      updatedAtMs,
      labels: issueLabels(issue) ?? null,
      ...(complete && !failed?.includes("parent") ? parent : {}),
      ...stated("blockedBy", blockedBy),
      ...(priority === undefined ? {} : { priority }),
    },
  ];
}
