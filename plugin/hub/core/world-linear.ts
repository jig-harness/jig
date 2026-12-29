/**
 * What the hub reads of Linear for a host's queue
 * ([design/control-plane.md § The world view](../../../design/control-plane.md#the-world-view-events-first-reconciled)):
 * each open issue of a served team as the dispatcher's native queue read
 * selects it (`shared/linear-queue-selection.ts`), kept as its `row` fact;
 * the team's workflow states with their categories; and the teams the
 * hub's application sees, which a host compares with the teams its own key
 * sees before it reads its queue from the copy.
 */
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import {
  CLOSED_STATE_TYPES,
  NATIVE_EXTRA,
  QUEUE_PAGE,
  queueNodeFields,
} from "../../shared/linear-queue-selection.ts";
import type { OutboundAnswer, OutboundOutcome } from "./outbound.ts";
import type { UnitContext } from "./unit.ts";
import { linearIssueId, linearWrite, record } from "./world-facts.ts";
import { issueTarget, ROW_FACT, type TargetWrite } from "./world-operations.ts";

/** One GraphQL read on Linear through the hub's governed outbound port. */
export type LinearRead = (
  context: UnitContext,
  operation: string,
  query: string,
  variables: Record<string, unknown>,
) => Promise<OutboundOutcome<OutboundAnswer>>;

/** What the hub keeps of a Linear issue beside its queue row. */
const ISSUE_FIELDS =
  "id identifier title updatedAt priority archivedAt state { id } assignee { id } team { key }";

/** Fields the hub reads for itself and a queue row leaves out. */
const OWN_FIELDS = ["id", "team", "archivedAt"] as const;

/** One issue with its queue row, for a marked read or a host's read-through. */
export const LINEAR_ISSUE = `query HubWorldIssue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} ${queueNodeFields(NATIVE_EXTRA)} } }`;

/** One page of a served team's open issues with their queue rows: about 200 points measured, under 10,000 by its shape. */
const LINEAR_ROWS = `query HubWorldRows($team: String!, $after: String) {
  issues(first: ${QUEUE_PAGE}, after: $after, filter: { team: { key: { eq: $team } }, state: { type: { nin: ${JSON.stringify(CLOSED_STATE_TYPES)} } } }) {
    pageInfo { hasNextPage endCursor }
    nodes { ${ISSUE_FIELDS} ${queueNodeFields(NATIVE_EXTRA)} }
  }
}`;

/** The pages of teams one read takes before it says the set is not known. */
const TEAM_PAGES = 20;
const LINEAR_TEAMS = `query HubWorldTeams($after: String) {
  teams(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
}`;

const LINEAR_STATES = `query HubWorldStates($team: String!) {
  workflowStates(first: 100, filter: { team: { key: { eq: $team } } }) { pageInfo { hasNextPage endCursor } nodes { name type } }
}`;

const invalid = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});

const CLOSED: ReadonlySet<string> = new Set(CLOSED_STATE_TYPES);

/** The queue row of an issue node: the node without what the hub reads for itself. */
function rowOf(issue: Record<string, unknown>): Record<string, unknown> {
  const row = { ...issue };
  for (const field of OWN_FIELDS) delete row[field];
  return row;
}

const isConnection = (value: unknown) =>
  Array.isArray(record(value)?.nodes) &&
  typeof record(record(value)?.pageInfo)?.hasNextPage === "boolean";

/** What a row must carry for a host's queue read to filter, order and parse it. */
const ROW_CHECKS: ReadonlyArray<(row: Record<string, unknown>) => boolean> = [
  (row) => typeof row.identifier === "string",
  (row) => typeof row.createdAt === "string",
  (row) => typeof record(row.state)?.name === "string",
  (row) => typeof record(row.state)?.type === "string",
  (row) =>
    row.assignee === null || typeof record(row.assignee)?.id === "string",
  (row) => isConnection(row.relations) && isConnection(row.inverseRelations),
  (row) => row.parent === null || record(row.parent) !== null,
];

const rowShaped = (row: Record<string, unknown>) =>
  ROW_CHECKS.every((check) => check(row));

/**
 * An issue node as the hub writes it: its placement and `issue` fact
 * (`linearWrite`), and for an issue of a served team its queue row at the
 * same version, null while it is closed or archived. Null when the node
 * does not read.
 */
export function linearRowWrite(
  value: unknown,
  queues: readonly string[],
): TargetWrite | null {
  const issue = record(value);
  const id = linearIssueId(issue?.id);
  if (issue === null || id === null) return null;
  const write = linearWrite(issueTarget(id), issue, queues);
  const version = write?.placement?.version;
  if (write === null || version === undefined) return null;
  const type = record(issue.state)?.type;
  // An issue outside the served teams keeps no row; one whose state does not
  // read keeps the row it had, which its newer issue fact shows behind.
  if (write.placement?.scope === null) return write;
  if (typeof type !== "string") return null;
  const open =
    !CLOSED.has(type) &&
    (issue.archivedAt === null || issue.archivedAt === undefined);
  const row = open ? rowOf(issue) : null;
  if (row !== null && !rowShaped(row)) return null;
  return {
    ...write,
    facts: [
      ...write.facts,
      { fact: ROW_FACT, value: withinSize(row) as never, version },
    ],
  };
}

/** The most characters one row the copy keeps holds: a larger one (a long parent description) is kept as a stand-in. */
const ROW_BYTES = 32 * 1024;

/**
 * `row` as the copy keeps it: whole when it fits `ROW_BYTES`, else a
 * stand-in that keeps only what selects it (its key, assignee and state)
 * and says it is too large, so a queue holding it reads as capped and the
 * host reads that queue itself.
 */
function withinSize(
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (
    row === null ||
    new TextEncoder().encode(JSON.stringify(row)).byteLength <= ROW_BYTES
  )
    return row;
  return {
    identifier: row.identifier,
    assignee: { id: record(row.assignee)?.id ?? null },
    state: { name: record(row.state)?.name ?? null },
    tooLarge: true,
  };
}

/** A GraphQL connection's nodes and the next page's cursor, null after the last page. */
export function connection(
  value: unknown,
): OutboundOutcome<{ nodes: unknown[]; next: string | null }> {
  const page = record(value);
  const info = record(page?.pageInfo);
  if (!Array.isArray(page?.nodes) || typeof info?.hasNextPage !== "boolean")
    return invalid(
      "the hub's GraphQL answer lacks a connection or page information",
    );
  if (
    info.hasNextPage &&
    (typeof info.endCursor !== "string" || info.endCursor === "")
  )
    return invalid("the hub's GraphQL answer lacks its next cursor");
  return ok({
    nodes: page.nodes,
    next: info.hasNextPage ? String(info.endCursor) : null,
  });
}

/** One page of team `team`'s open issues with their rows, and the next page's cursor. */
export async function readRowsPage(
  read: LinearRead,
  context: UnitContext,
  team: string,
  after: string | null,
): Promise<OutboundOutcome<{ writes: TargetWrite[]; next: string | null }>> {
  const answer = await read(context, "hub.world.rows", LINEAR_ROWS, {
    team,
    after,
  });
  if (!answer.ok) return answer;
  const page = connection(record(answer.value.body)?.issues);
  if (!page.ok) return page;
  const writes: TargetWrite[] = [];
  const seen = new Set<string>();
  for (const node of page.value.nodes) {
    const write = linearRowWrite(node, [team]);
    if (
      write === null ||
      write.placement?.scope !== team ||
      seen.has(write.target)
    )
      return invalid(
        "the hub's Linear rows page holds an issue outside its team, twice or without its row",
      );
    seen.add(write.target);
    writes.push(write);
  }
  return ok({ writes, next: page.value.next });
}

/** The ids of every team the hub's application sees, sorted; null past `TEAM_PAGES` pages. */
export async function readTeams(
  read: LinearRead,
  context: UnitContext,
): Promise<OutboundOutcome<string[] | null>> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < TEAM_PAGES; page++) {
    const answer = await read(context, "hub.world.teams", LINEAR_TEAMS, {
      after,
    });
    if (!answer.ok) return answer;
    const teams = connection(record(answer.value.body)?.teams);
    if (!teams.ok) return teams;
    for (const node of teams.value.nodes) {
      const id = record(node)?.id;
      if (typeof id !== "string" || id === "")
        return invalid("the hub's Linear teams hold one without its id");
      ids.push(id);
    }
    if (teams.value.next === null)
      return ok([...new Set(ids)].sort((a, b) => a.localeCompare(b)));
    after = teams.value.next;
  }
  return ok(null);
}

/** Team `team`'s workflow states, each name with its category; null past one page. */
export async function readStates(
  read: LinearRead,
  context: UnitContext,
  team: string,
): Promise<OutboundOutcome<Record<string, string> | null>> {
  const answer = await read(context, "hub.world.states", LINEAR_STATES, {
    team,
  });
  if (!answer.ok) return answer;
  const states = connection(record(answer.value.body)?.workflowStates);
  if (!states.ok) return states;
  if (states.value.next !== null) return ok(null);
  const named: Record<string, string> = {};
  for (const node of states.value.nodes) {
    const name = record(node)?.name;
    const type = record(node)?.type;
    if (typeof name !== "string" || typeof type !== "string")
      return invalid("the hub's Linear states hold one without its category");
    named[name] = type;
  }
  return ok(named);
}
