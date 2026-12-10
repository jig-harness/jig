/**
 * The hub's GraphQL reads for board-less GitHub Issues queues:
 *
 * - `HubWorldAssignedIssues`: every open assigned issue of one repository
 *   (`filterBy: { assignee: "*" }`, 50 a page, at most `ASSIGNED_ISSUE_PAGES`
 *   pages = 500 assigned open issues) with the fields `github/dispatch-source.ts`
 *   projects (issue type, issue field values, parent, sub-issues, blockedBy,
 *   blocking, labels, assignees, milestone), plus the repository's
 *   `issueTypes` and `issueFields` on page 1 (`issueStores`). Measured on
 *   one request against `jig-harness/jig`: 1 request, 3 GraphQL points for a
 *   50-issue page with `issueTypes` and `issueFields`.
 * - `HubWorldGitHubIssue`: one GitHub issue by number (open or closed, e.g.
 *   a blocker, parent or unassigned sub-issue) with the same dispatch fields.
 *   Measured on one request: 1 request, 1 GraphQL point.
 * - `HubWorldIssueFieldValues`: extra pages of `issueFieldValues` (100 a page,
 *   at most `ISSUE_FIELD_PAGES` pages) only when a node's first 25 values had
 *   `hasNextPage: true`.
 *
 * Project-board fields (`projectItems`) are never selected: the hub's App keeps
 * repository permissions only (ADR-0016 amendment 2026-12-07).
 */
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { JsonValue } from "./operations.ts";
import type { OutboundFailure } from "../../shared/outbound/failure.ts";
import type { OutboundAnswer, OutboundOutcome } from "./outbound.ts";
import type { UnitContext } from "./unit.ts";
import { record, sourceVersion } from "./world-facts.ts";
import {
  githubIssueTarget,
  type FactWrite,
  type HeldFact,
  type TargetWrite,
} from "./world-operations.ts";

/** Issues per page of `HubWorldAssignedIssues`. */
const ASSIGNED_ISSUE_PAGE = 50;
/** Page cap for `HubWorldAssignedIssues` (500 assigned open issues). */
export const ASSIGNED_ISSUE_PAGES = 10;
/** Page cap for `HubWorldIssueFieldValues` when an issue has more than 25 field values. */
const ISSUE_FIELD_PAGES = 10;
/**
 * How long a confirmed `assignedIssues`/`assignedLogins` pair stands on a
 * non-sweep `304 Not Modified` repository read: short enough to absorb
 * back-to-back unchanged reads while never creating a staleness gap past the
 * 75-minute freshness bound. Hourly sweeps (`swept: true`) always refresh.
 */
const ASSIGNED_SKIP_MS = 5 * 60_000;

export const DISPATCH_ROW_FACT = "dispatchRow";
export const ASSIGNED_ISSUES_FACT = "assignedIssues";
export const ASSIGNED_LOGINS_FACT = "assignedLogins";
export const ISSUE_STORES_FACT = "issueStores";

/** Governed GraphQL call for one repository, provided by the world reader. */
export type GraphQLRead = (
  context: UnitContext,
  operation: string,
  repository: string,
  query: string,
  variables: Record<string, unknown>,
) => Promise<OutboundOutcome<OutboundAnswer>>;

const FIELD_VALUE_NODES = `nodes {
  __typename
  ... on IssueFieldSingleSelectValue { id name field { ... on IssueFieldSingleSelect { name } } }
  ... on IssueFieldNumberValue { id value field { ... on IssueFieldNumber { name } } }
  ... on IssueFieldTextValue { id value field { ... on IssueFieldText { name } } }
  ... on IssueFieldDateValue { id }
  ... on IssueFieldMultiSelectValue { id }
}`;

const FIELD_DEFS = `nodes {
  __typename
  ... on IssueFieldSingleSelect { id name dataType options { id name } }
  ... on IssueFieldNumber { id name dataType }
  ... on IssueFieldText { id name dataType }
  ... on IssueFieldDate { id name dataType }
  ... on IssueFieldMultiSelect { id name dataType }
}`;

const ISSUE_SELECTION = `
  id number title body url createdAt updatedAt closedAt state stateReason
  repository { nameWithOwner }
  labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
  assignees(first: 10) { totalCount pageInfo { hasNextPage } nodes { id login } }
  milestone { title }
  parent { number title repository { nameWithOwner } }
  issueType { name }
  issueFieldValues(first: 25) { pageInfo { hasNextPage } ${FIELD_VALUE_NODES} }
  subIssues(first: 100) { pageInfo { hasNextPage } nodes { state number repository { nameWithOwner } } }
  blockedBy(first: 25) { pageInfo { hasNextPage } nodes { number repository { nameWithOwner } } }
  blocking(first: 25) { pageInfo { hasNextPage } nodes { number repository { nameWithOwner } } }`;

const ASSIGNED_ISSUES_QUERY = `query HubWorldAssignedIssues($owner: String!, $name: String!, $after: String, $first: Boolean!) {
  rateLimit { cost }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issueTypes(first: 100) @include(if: $first) { pageInfo { hasNextPage } nodes { id name } }
    issueFields(first: 100) @include(if: $first) { pageInfo { hasNextPage } ${FIELD_DEFS} }
    issues(first: ${ASSIGNED_ISSUE_PAGE}, after: $after, states: [OPEN], filterBy: { assignee: "*" }, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_SELECTION} }
    }
  }
}`;

const SINGLE_ISSUE_QUERY = `query HubWorldGitHubIssue($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) { ${ISSUE_SELECTION} }
  }
}`;

const FIELD_VALUES_QUERY = `query HubWorldIssueFieldValues($owner: String!, $name: String!, $number: Int!, $after: String) {
  rateLimit { cost }
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      issueFieldValues(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        ${FIELD_VALUE_NODES}
      }
    }
  }
}`;

const invalid = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});

/** Whether a repository read should run `HubWorldAssignedIssues`. */
export function wantsAssignedIssues(
  held: Readonly<Record<string, HeldFact>> | undefined,
  restNotModified: boolean,
  now: number,
  swept = false,
): boolean {
  if (!restNotModified || swept) return true;
  const assigned = held?.[ASSIGNED_ISSUES_FACT];
  const logins = held?.[ASSIGNED_LOGINS_FACT];
  if (
    assigned === undefined ||
    assigned.value === null ||
    assigned.confirmedAt === null ||
    logins === undefined ||
    logins.value === null ||
    logins.confirmedAt === null ||
    assigned.confirmedAt !== logins.confirmedAt
  )
    return true;
  return now - assigned.confirmedAt >= ASSIGNED_SKIP_MS;
}

function splitRepo(repository: string): { owner: string; name: string } | null {
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], name: parts[1] };
}

function graphqlConnection(
  value: unknown,
  where: string,
): OutboundOutcome<{ nodes: unknown[]; next: string | null }> {
  const page = record(value);
  const info = record(page?.pageInfo);
  if (!Array.isArray(page?.nodes) || typeof info?.hasNextPage !== "boolean")
    return invalid(`the hub's ${where} lacks a connection or pageInfo`);
  if (
    info.hasNextPage &&
    (typeof info.endCursor !== "string" || info.endCursor === "")
  )
    return invalid(`the hub's ${where} lacks its next cursor`);
  return ok({
    nodes: page.nodes,
    next: info.hasNextPage ? String(info.endCursor) : null,
  });
}

interface ParsedStores {
  readonly types: Array<{ readonly id: string; readonly name: string }>;
  readonly fields: Array<{
    readonly id: string;
    readonly name: string;
    readonly dataType: string;
    readonly options: Array<{ readonly id: string; readonly name: string }>;
  }>;
  readonly complete: boolean;
}

function parseStoreTypes(
  nodes: unknown[],
): OutboundOutcome<ParsedStores["types"]> {
  const types: ParsedStores["types"] = [];
  for (const node of nodes) {
    const item = record(node);
    if (typeof item?.id !== "string" || typeof item.name !== "string")
      return invalid("the hub's assigned-issues issueType lacks id or name");
    types.push({ id: item.id, name: item.name });
  }
  return ok(types);
}

function parseStoreOptions(
  raw: unknown,
): OutboundOutcome<Array<{ id: string; name: string }>> {
  const options: Array<{ id: string; name: string }> = [];
  if (raw === undefined || raw === null) return ok(options);
  if (!Array.isArray(raw))
    return invalid(
      "the hub's assigned-issues issueField options is not an array",
    );
  for (const opt of raw) {
    const option = record(opt);
    if (typeof option?.id !== "string" || typeof option.name !== "string")
      return invalid(
        "the hub's assigned-issues issueField option lacks id or name",
      );
    options.push({ id: option.id, name: option.name });
  }
  return ok(options);
}

function parseStoreFields(nodes: unknown[]): OutboundOutcome<{
  fields: ParsedStores["fields"];
  unrecognised: boolean;
}> {
  const fields: ParsedStores["fields"] = [];
  let unrecognised = false;
  for (const node of nodes) {
    const item = record(node);
    if (item === null)
      return invalid("the hub's assigned-issues issueField is not an object");
    // An issue-field type GitHub added since this query was written arrives
    // with only `__typename`: the stores are not whole, so hosts fall back to
    // the direct read rather than seeding a narrower store set.
    if (item.id === undefined && typeof item.__typename === "string") {
      unrecognised = true;
      continue;
    }
    if (
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.dataType !== "string"
    )
      return invalid(
        "the hub's assigned-issues issueField lacks id, name, or dataType",
      );
    const options = parseStoreOptions(item.options);
    if (!options.ok) return options;
    fields.push({
      id: item.id,
      name: item.name,
      dataType: item.dataType,
      options: options.value,
    });
  }
  return ok({ fields, unrecognised });
}

interface StoreConnections {
  readonly typesInfo: Record<string, unknown> | null;
  readonly fieldsInfo: Record<string, unknown> | null;
  readonly typeNodes: unknown[];
  readonly fieldNodes: unknown[];
}

function storeConnections(
  typesRaw: unknown,
  fieldsRaw: unknown,
): OutboundOutcome<StoreConnections> {
  const typesConn = typesRaw === null ? null : record(typesRaw);
  const fieldsConn = fieldsRaw === null ? null : record(fieldsRaw);
  const typesInfo = typesConn === null ? null : record(typesConn.pageInfo);
  const fieldsInfo = fieldsConn === null ? null : record(fieldsConn.pageInfo);
  if (
    (typesRaw !== null &&
      (!Array.isArray(typesConn?.nodes) ||
        typeof typesInfo?.hasNextPage !== "boolean")) ||
    (fieldsRaw !== null &&
      (!Array.isArray(fieldsConn?.nodes) ||
        typeof fieldsInfo?.hasNextPage !== "boolean"))
  )
    return invalid(
      "the hub's assigned-issues answer has malformed issueTypes or issueFields",
    );
  return ok({
    typesInfo,
    fieldsInfo,
    typeNodes: Array.isArray(typesConn?.nodes) ? typesConn.nodes : [],
    fieldNodes: Array.isArray(fieldsConn?.nodes) ? fieldsConn.nodes : [],
  });
}

function parseIssueStores(
  repo: Record<string, unknown>,
): OutboundOutcome<ParsedStores> {
  const typesRaw = repo.issueTypes;
  const fieldsRaw = repo.issueFields;
  if (typesRaw === undefined || fieldsRaw === undefined)
    return invalid(
      "the hub's assigned-issues answer lacks issueTypes or issueFields",
    );
  const conns = storeConnections(typesRaw, fieldsRaw);
  if (!conns.ok) return conns;
  const types = parseStoreTypes(conns.value.typeNodes);
  if (!types.ok) return types;
  const parsedFields = parseStoreFields(conns.value.fieldNodes);
  if (!parsedFields.ok) return parsedFields;
  return ok({
    types: types.value,
    fields: parsedFields.value.fields,
    complete:
      !parsedFields.value.unrecognised &&
      conns.value.typesInfo?.hasNextPage !== true &&
      conns.value.fieldsInfo?.hasNextPage !== true,
  });
}

/** Page all `issueFieldValues` for one issue when the first 25 were truncated. */
async function fillFieldValues(
  graphql: GraphQLRead,
  context: UnitContext,
  repository: string,
  coords: { owner: string; name: string },
  node: Record<string, unknown>,
  number: number,
  degradeOnTransient: boolean,
): Promise<OutboundOutcome<Record<string, unknown>>> {
  const conn = record(node.issueFieldValues);
  const info = record(conn?.pageInfo);
  if (info?.hasNextPage !== true) return ok(node);
  const collected: unknown[] = [];
  let after: string | null = null;
  const visited = new Set<string>();
  for (let page = 0; page < ISSUE_FIELD_PAGES; page++) {
    const answer = await graphql(
      context,
      "hub.world.issue-fields",
      repository,
      FIELD_VALUES_QUERY,
      { owner: coords.owner, name: coords.name, number, after },
    );
    if (!answer.ok) {
      if (
        !degradeOnTransient ||
        fatalAssignedCode(answer.failure.code, context.signal.aborted)
      )
        return answer;
      // Bulk repo read: keep the truncated marker so the host falls back for this issue alone.
      return ok(node);
    }
    const pageConn = graphqlConnection(
      record(record(record(answer.value.body)?.repository)?.issue)
        ?.issueFieldValues,
      "issue field values",
    );
    if (!pageConn.ok) return pageConn;
    collected.push(...pageConn.value.nodes);
    if (pageConn.value.next === null)
      return ok({
        ...node,
        issueFieldValues: {
          pageInfo: { hasNextPage: false },
          nodes: collected,
        },
      });
    if (visited.has(pageConn.value.next))
      return invalid("the hub's issue field pagination repeated a page");
    visited.add(pageConn.value.next);
    after = pageConn.value.next;
  }
  return ok(node);
}

interface ParsedGraphQLIssue {
  readonly number: number;
  readonly logins: readonly string[];
  readonly assigneesTruncated: boolean;
  readonly write: TargetWrite;
}

interface ParsedIssueCore {
  readonly node: Record<string, unknown>;
  readonly number: number;
  readonly version: number;
  readonly open: boolean;
  readonly title: string;
  readonly createdAt: string;
}

function parseIssueCore(value: unknown): OutboundOutcome<ParsedIssueCore> {
  const node = record(value);
  const number = node?.number;
  const version = sourceVersion(node?.updatedAt);
  const state = node?.state;
  const title = node?.title;
  const createdAt = node?.createdAt;
  const repoName = record(node?.repository)?.nameWithOwner;
  if (
    node === null ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    version === null ||
    (state !== "OPEN" && state !== "CLOSED") ||
    typeof title !== "string" ||
    typeof createdAt !== "string" ||
    typeof repoName !== "string" ||
    repoName === ""
  )
    return invalid(
      "the hub's GraphQL issue lacks its number, state or version",
    );
  return ok({
    node,
    number,
    version,
    open: state === "OPEN",
    title,
    createdAt,
  });
}

interface ParsedIssueMembers {
  readonly labelNames: string[];
  readonly logins: string[];
  readonly truncated: boolean;
}

function parseIssueMembers(
  node: Record<string, unknown>,
): OutboundOutcome<ParsedIssueMembers> {
  const labelsConn = record(node.labels);
  const assigneesConn = record(node.assignees);
  const info = record(assigneesConn?.pageInfo);
  if (
    !Array.isArray(labelsConn?.nodes) ||
    !Array.isArray(assigneesConn?.nodes) ||
    typeof info?.hasNextPage !== "boolean"
  )
    return invalid("the hub's GraphQL issue lacks labels or assignees");
  const labelNames: string[] = [];
  for (const label of labelsConn.nodes) {
    const name = record(label)?.name;
    if (typeof name !== "string")
      return invalid("the hub's GraphQL issue label lacks its name");
    labelNames.push(name);
  }
  const logins: string[] = [];
  for (const assignee of assigneesConn.nodes) {
    const login = record(assignee)?.login;
    if (typeof login !== "string")
      return invalid("the hub's GraphQL issue assignee lacks its login");
    logins.push(login);
  }
  return ok({ labelNames, logins, truncated: info.hasNextPage });
}

function issueFacts(
  core: ParsedIssueCore,
  members: ParsedIssueMembers,
): FactWrite[] {
  const { node, number, version, open, title, createdAt } = core;
  return [
    { fact: "number", value: number, version },
    { fact: "title", value: title, version },
    { fact: "state", value: open ? "open" : "closed", version },
    {
      fact: "body",
      value:
        typeof node.body === "string" && node.body !== "" ? node.body : null,
      version,
    },
    { fact: "created", value: createdAt, version },
    {
      fact: "labels",
      value: [...new Set(members.labelNames)].sort((a, b) =>
        a.localeCompare(b),
      ),
      version,
    },
    {
      fact: "assignees",
      value: [...new Set(members.logins)].sort((a, b) => a.localeCompare(b)),
      version,
    },
    { fact: DISPATCH_ROW_FACT, value: node as JsonValue, version },
  ];
}

function parseGraphQLIssue(
  value: unknown,
  confirmed: boolean,
): OutboundOutcome<ParsedGraphQLIssue> {
  const core = parseIssueCore(value);
  if (!core.ok) return core;
  const members = parseIssueMembers(core.value.node);
  if (!members.ok) return members;
  return ok({
    number: core.value.number,
    logins: members.value.logins,
    assigneesTruncated: members.value.truncated,
    write: {
      target: githubIssueTarget(core.value.number),
      kind: "issue",
      facts: issueFacts(core.value, members.value),
      open: { value: core.value.open, version: core.value.version },
      ...(confirmed ? { confirmed: true } : {}),
    },
  });
}

function degradedAssigned(
  version: number,
  stores: ParsedStores | null = null,
): { facts: FactWrite[]; writes: TargetWrite[] } {
  return {
    facts: [
      { fact: ASSIGNED_ISSUES_FACT, value: null, version },
      { fact: ASSIGNED_LOGINS_FACT, value: null, version },
      { fact: ISSUE_STORES_FACT, value: stores as JsonValue, version },
    ],
    writes: [],
  };
}

function fatalAssignedCode(code: string, aborted: boolean): boolean {
  return (
    code === "invalid" ||
    code === "rate-limited" ||
    code === "unauthorized" ||
    code === "local-contention" ||
    (code === "unreachable" && aborted)
  );
}

/**
 * Every open assigned GitHub issue of `repository`, indexed by assignee login,
 * plus `issueStores` (`issueTypes` and `issueFields`). Degrades non-fatal
 * failures and caps past `ASSIGNED_ISSUE_PAGES` to `null` facts so open PRs
 * and merges on the repository read still stand.
 */
interface AssignedPages {
  readonly nodes: Record<string, unknown>[];
  readonly stores: ParsedStores | null;
  readonly degraded: boolean;
}

interface AssignedPage {
  readonly nodes: Record<string, unknown>[];
  readonly stores: ParsedStores | null;
  readonly next: string | null;
}

function assignedPage(
  answer: OutboundAnswer,
  first: boolean,
): OutboundOutcome<AssignedPage> {
  const repo = record(record(answer.body)?.repository);
  if (repo === null)
    return invalid("the hub's assigned-issues answer lacks its repository");
  let stores: ParsedStores | null = null;
  if (first) {
    const parsedStores = parseIssueStores(repo);
    if (!parsedStores.ok) return parsedStores;
    stores = parsedStores.value;
  }
  const conn = graphqlConnection(repo.issues, "assigned issues");
  if (!conn.ok) return conn;
  const nodes: Record<string, unknown>[] = [];
  for (const item of conn.value.nodes) {
    const node = record(item);
    if (node === null)
      return invalid("the hub's assigned-issues page contains a non-object");
    nodes.push(node);
  }
  return ok({ nodes, stores, next: conn.value.next });
}

function unansweredPage(
  answer: { readonly ok: false; readonly failure: OutboundFailure },
  aborted: boolean,
  nodes: readonly Record<string, unknown>[],
  stores: ParsedStores | null,
): OutboundOutcome<AssignedPages> {
  if (fatalAssignedCode(answer.failure.code, aborted))
    return { ok: false, failure: answer.failure };
  return ok({ nodes: [...nodes], stores, degraded: true });
}

function firstVisit(
  next: string,
  visited: Set<string>,
): OutboundFailure | null {
  if (visited.has(next))
    return invalid("the hub's assigned-issues pagination repeated a page")
      .failure;
  visited.add(next);
  return null;
}

async function readAssignedPages(
  graphql: GraphQLRead,
  context: UnitContext,
  repository: string,
  coords: { owner: string; name: string },
): Promise<OutboundOutcome<AssignedPages>> {
  const nodes: Record<string, unknown>[] = [];
  let stores: ParsedStores | null = null;
  let after: string | null = null;
  let first = true;
  const visited = new Set<string>();
  for (let page = 0; page < ASSIGNED_ISSUE_PAGES; page++) {
    const answer = await graphql(
      context,
      "hub.world.issues",
      repository,
      ASSIGNED_ISSUES_QUERY,
      { owner: coords.owner, name: coords.name, after, first },
    );
    if (!answer.ok)
      return unansweredPage(answer, context.signal.aborted, nodes, stores);
    const parsed = assignedPage(answer.value, first);
    if (!parsed.ok) return parsed;
    nodes.push(...parsed.value.nodes);
    if (parsed.value.stores !== null) stores = parsed.value.stores;
    if (parsed.value.next === null) break;
    if (page + 1 >= ASSIGNED_ISSUE_PAGES)
      return ok({ nodes, stores, degraded: true });
    const repeated = firstVisit(parsed.value.next, visited);
    if (repeated !== null) return { ok: false, failure: repeated };
    after = parsed.value.next;
    first = false;
  }
  return ok({ nodes, stores, degraded: false });
}

interface AssignedWrites {
  readonly writes: TargetWrite[];
  readonly numbers: Set<number>;
  readonly byLogin: Map<string, Set<number>>;
  readonly truncated: boolean;
}

function indexLogins(
  byLogin: Map<string, Set<number>>,
  logins: readonly string[],
  number: number,
): void {
  for (const login of logins) {
    const key = login.toLowerCase();
    let set = byLogin.get(key);
    if (set === undefined) {
      set = new Set();
      byLogin.set(key, set);
    }
    set.add(number);
  }
}

async function assignedWrites(
  graphql: GraphQLRead,
  context: UnitContext,
  repository: string,
  coords: { owner: string; name: string },
  rawNodes: readonly Record<string, unknown>[],
): Promise<OutboundOutcome<AssignedWrites>> {
  const writes: TargetWrite[] = [];
  const numbers = new Set<number>();
  const byLogin = new Map<string, Set<number>>();
  let truncated = false;
  for (const raw of rawNodes) {
    const num = raw.number;
    if (typeof num !== "number" || !Number.isSafeInteger(num) || num < 1)
      return invalid("the hub's assigned-issues node lacks its number");
    const filled = await fillFieldValues(
      graphql,
      context,
      repository,
      coords,
      raw,
      num,
      true,
    );
    if (!filled.ok) return filled;
    const parsed = parseGraphQLIssue(filled.value, true);
    if (!parsed.ok) return parsed;
    if (parsed.value.assigneesTruncated) truncated = true;
    if (numbers.has(parsed.value.number)) continue;
    numbers.add(parsed.value.number);
    writes.push(parsed.value.write);
    indexLogins(byLogin, parsed.value.logins, parsed.value.number);
  }
  return ok({ writes, numbers, byLogin, truncated });
}

function assignedFactRows(
  version: number,
  stores: ParsedStores | null,
  assigned: readonly number[] | null,
  logins: Readonly<Record<string, readonly number[]>> | null,
): FactWrite[] {
  return [
    { fact: ASSIGNED_ISSUES_FACT, value: assigned, version },
    { fact: ASSIGNED_LOGINS_FACT, value: logins, version },
    { fact: ISSUE_STORES_FACT, value: stores as JsonValue, version },
  ];
}

export async function readAssignedGitHubIssues(
  graphql: GraphQLRead,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<OutboundOutcome<{ facts: FactWrite[]; writes: TargetWrite[] }>> {
  const coords = splitRepo(repository);
  if (coords === null) return invalid("the hub's repository name is invalid");
  const pages = await readAssignedPages(graphql, context, repository, coords);
  if (!pages.ok) return pages;
  if (pages.value.degraded)
    return ok(degradedAssigned(version, pages.value.stores));
  const writes = await assignedWrites(
    graphql,
    context,
    repository,
    coords,
    pages.value.nodes,
  );
  if (!writes.ok) return writes;
  if (writes.value.truncated) {
    return ok({
      facts: assignedFactRows(version, pages.value.stores, null, null),
      writes: writes.value.writes,
    });
  }
  const sortedNumbers = [...writes.value.numbers].sort((a, b) => a - b);
  const loginsRecord: Record<string, number[]> = {};
  for (const key of [...writes.value.byLogin.keys()].sort((a, b) =>
    a.localeCompare(b),
  )) {
    loginsRecord[key] = [...(writes.value.byLogin.get(key) ?? [])].sort(
      (a, b) => a - b,
    );
  }
  return ok({
    facts: assignedFactRows(
      version,
      pages.value.stores,
      sortedNumbers,
      loginsRecord,
    ),
    writes: writes.value.writes,
  });
}

/** One GitHub issue read via GraphQL (open or closed), or closed when gone/transferred. */
function goneIssue(
  target: string,
  version: number,
): OutboundOutcome<{ writes: TargetWrite[]; notModified: boolean }> {
  // A deleted or transferred issue is closed: its `state` fact moves with the
  // read, so the held `dispatchRow` no longer validates and the host reads the
  // issue on GitHub instead of serving a copy of an issue that is gone.
  return ok({
    writes: [
      {
        target,
        kind: "issue" as const,
        facts: [{ fact: "state", value: "closed", version }],
        open: { value: false, version },
        moved: ["state" as const],
      },
    ],
    notModified: false,
  });
}

function answersAnotherIssue(
  node: Record<string, unknown>,
  number: number,
  canonical: string,
): boolean {
  const returnedRepo = record(node.repository)?.nameWithOwner;
  return (
    (typeof node.number === "number" && node.number !== number) ||
    (typeof returnedRepo === "string" &&
      returnedRepo.toLowerCase() !== canonical.toLowerCase())
  );
}

export async function readGitHubIssueGraphQL(
  graphql: GraphQLRead,
  context: UnitContext,
  repository: string,
  target: string,
  version: number,
): Promise<OutboundOutcome<{ writes: TargetWrite[]; notModified: boolean }>> {
  const number = Number(/^issue:(\d+)$/.exec(target)?.[1]);
  const coords = splitRepo(repository);
  if (!Number.isSafeInteger(number) || number < 1 || coords === null)
    return invalid("the hub's issue target is invalid");
  const answer = await graphql(
    context,
    "hub.world.issue",
    repository,
    SINGLE_ISSUE_QUERY,
    { owner: coords.owner, name: coords.name, number },
  );
  if (!answer.ok) {
    if (answer.failure.code === "not-found") return goneIssue(target, version);
    return answer;
  }
  const repo = record(record(answer.value.body)?.repository);
  const canonical = repo?.nameWithOwner;
  if (repo === null || typeof canonical !== "string" || canonical === "")
    return invalid("the hub's issue answer lacks its repository");
  if (repo.issue === null) return goneIssue(target, version);
  const node = record(repo.issue);
  if (node === null) return invalid("the hub's issue answer is unreadable");
  if (answersAnotherIssue(node, number, canonical))
    return goneIssue(target, version);
  const filled = await fillFieldValues(
    graphql,
    context,
    repository,
    coords,
    node,
    number,
    false,
  );
  if (!filled.ok) {
    if (filled.failure.code === "not-found") return goneIssue(target, version);
    return filled;
  }
  const parsed = parseGraphQLIssue(filled.value, false);
  if (!parsed.ok) return parsed;
  return ok({ writes: [parsed.value.write], notModified: false });
}
