/** The mutation forms used by the local skills. Refuse an unfamiliar document before it can write. */
const TARGET: Readonly<Record<string, string>> = {
  addPullRequestReviewThreadReply: "pullRequestReviewThreadId",
  resolveReviewThread: "threadId",
  unresolveReviewThread: "threadId",
  createIssue: "repositoryId",
  updateIssue: "id",
  addComment: "subjectId",
  deleteIssueComment: "id",
  updateIssueComment: "id",
  closeIssue: "issueId",
  reopenIssue: "issueId",
  addLabelsToLabelable: "labelableId",
  removeLabelsFromLabelable: "labelableId",
  addAssigneesToAssignable: "assignableId",
  addSubIssue: "issueId",
  removeSubIssue: "issueId",
  addBlockedBy: "issueId",
  removeBlockedBy: "issueId",
  addRelatesTo: "issueId",
};

// Only a single operation and a single root field, with either an input
// variable or an inline input object. Directives, defaults, fragments,
// nested input and aliases can wait until a caller needs to prove them.
const OPERATION =
  /^\s*mutation(?:\s+\w+)?\s*(?:\([\w$!:,\s[\]]*\))?\s*\{\s*(\w+)\s*\(\s*input\s*:\s*(\$\w+|\{[^{}]*\})\s*\)\s*(\{[\w\s{}]+\})\s*\}\s*$/;
const INPUT_FIELD =
  /[\s,]*(\w+)\s*:\s*(\$\w+|"[a-zA-Z0-9_=-]+"|true|false|null)[\s,]*/gy;
const NODE_ID = /^[a-zA-Z0-9_+=/:-]+$/;
// The content of a write, the caller's own word, and an issue's type and
// fields, which are its organization's vocabulary: none is a thing written to.
const NON_TARGET = new Set([
  "body",
  "title",
  "state",
  "stateReason",
  "replaceParent",
  "issueTypeId",
  "issueFields",
  "clientMutationId",
]);

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function inputFields(
  input: string,
  variables: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (input.startsWith("$")) return object(variables[input.slice(1)]);
  const source = input.slice(1, -1).trim();
  const found: Record<string, unknown> = Object.create(null);
  let at = 0;
  while (at < source.length) {
    INPUT_FIELD.lastIndex = at;
    const match = INPUT_FIELD.exec(source);
    if (match === null) return undefined;
    const [, name = "", value = ""] = match;
    if (Object.hasOwn(found, name)) return undefined;
    found[name] = value.startsWith("$")
      ? variables[value.slice(1)]
      : JSON.parse(value);
    at = INPUT_FIELD.lastIndex;
  }
  return found;
}

/** A selection of nested result fields closes exactly at the end of the selection. */
function oneSelection(selection: string): boolean {
  let depth = 0;
  for (let at = 0; at < selection.length; at++) {
    if (selection[at] === "{") depth++;
    if (selection[at] === "}" && --depth === 0)
      return at === selection.length - 1;
  }
  return false;
}

const isNodeId = (value: unknown): value is string =>
  typeof value === "string" && NODE_ID.test(value);

function readNodes(
  fields: Record<string, unknown>,
  primary: string,
): string[] | undefined {
  if (!isNodeId(fields[primary])) return undefined;
  const nodes: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (NON_TARGET.has(name) || value === null || value === undefined) continue;
    if (!/Ids?$/.test(name) && name !== "id") return undefined;
    const ids = Array.isArray(value) ? value : [value];
    if (!ids.every(isNodeId)) return undefined;
    nodes.push(...ids);
  }
  return nodes;
}

/** One mutation of a form this module knows: its name and the fields of its input. */
export interface GithubMutation {
  readonly name: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** The mutation a document sends, or nothing for a document of any other form. */
export function githubMutation(
  document: string,
  variables: unknown,
): GithubMutation | undefined {
  const match = OPERATION.exec(document);
  if (match === null) return undefined;
  const [, name = "", input = "", selection = ""] = match;
  if (!Object.hasOwn(TARGET, name) || !oneSelection(selection))
    return undefined;
  const fields = inputFields(input, object(variables) ?? Object.create(null));
  return fields === undefined ? undefined : { name, fields };
}

export function githubMutationTargets(
  document: string,
  variables: unknown,
): string[] | undefined {
  const mutation = githubMutation(document, variables);
  return mutation === undefined
    ? undefined
    : readNodes(mutation.fields, TARGET[mutation.name] as string);
}
