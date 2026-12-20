/**
 * Who made an issue's current assignment, on GitHub: the newest assignment
 * event for the assignee on the issue's timeline, and whether its actor can
 * write to the repository. A dispatcher starts work on an assigned issue
 * only when a person with write access made the assignment, so every gap
 * (a timeline longer than one read, no such event, an actor whose
 * permission cannot be read) throws rather than answer.
 */

import type {
  Assigner,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { AssignerUnknown } from "../assigner-unknown.ts";
import type { Client } from "./client.ts";
import { record, str } from "./read.ts";
import { GitHubApiError } from "./transport.ts";

const EVENTS = 100;

const ASSIGNMENTS = `
query TrackerAssignedBy($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      assignees(first: 10) { nodes { login } }
      timelineItems(itemTypes: [ASSIGNED_EVENT], last: ${EVENTS}) {
        pageInfo { hasPreviousPage }
        nodes {
          ... on AssignedEvent {
            createdAt
            actor { login }
            assignee {
              ... on User { login }
              ... on Bot { login }
              ... on Mannequin { login }
            }
          }
        }
      }
    }
  }
}`;

const COLLABORATOR = `
query TrackerCollaborator($owner: String!, $name: String!, $login: String!) {
  repository(owner: $owner, name: $name) {
    collaborators(query: $login, first: 100) {
      pageInfo { hasNextPage }
      edges { permission node { login } }
    }
  }
}`;

/** The permissions that can write to the repository. */
const WRITERS = new Set(["ADMIN", "MAINTAIN", "WRITE"]);
const KNOWN_PERMISSIONS = new Set([
  "ADMIN",
  "MAINTAIN",
  "WRITE",
  "TRIAGE",
  "READ",
]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Assignment {
  at: string;
  actor: string | null;
  assignee: string;
}

function assignments(nodes: unknown[], key: string): Assignment[] {
  return nodes.map((n, i) => {
    const node = record(n, `issue ${key} assignment ${i}`);
    const assignee = record(
      node.assignee,
      `issue ${key} assignment ${i}.assignee`,
    );
    return {
      at: str(node.createdAt, `issue ${key} assignment ${i}.createdAt`),
      actor:
        node.actor === null
          ? null
          : str(record(node.actor, "actor").login, "actor.login"),
      assignee: str(
        assignee.login,
        `issue ${key} assignment ${i}.assignee.login`,
      ),
    };
  });
}

export function refuseForeign(
  client: Client,
  ref: { owner: string; name: string },
  key: string,
): void {
  const { home } = client;
  if (same(ref.owner, home.owner) && same(ref.name, home.name)) return;
  throw new GitHubApiError(
    `issue ${key} is in ${ref.owner}/${ref.name}, not ${home.owner}/${home.name}: who may write there is not read for it`,
  );
}

function loginsOf(nodes: unknown, key: string): string[] {
  if (!Array.isArray(nodes))
    throw new GitHubApiError(`issue ${key}.assignees: nodes missing`);
  return nodes.map((n, i) =>
    str(record(n, `issue ${key} assignee ${i}`).login, "assignee.login"),
  );
}

/**
 * The repository permission of `login` in lower-case REST vocabulary
 * (`admin`, `maintain`, `write`, `triage`, `read`, `none`), or `null` when
 * the lookup is truncated or unreadable.
 */
export async function collaboratorPermission(
  client: Pick<Client, "home" | "transport">,
  login: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const data = record(
    await client.transport(
      COLLABORATOR,
      {
        owner: client.home.owner,
        name: client.home.name,
        login,
      },
      signal,
      true,
    ),
    "data",
  );
  const collaborators = record(
    record(data.repository, "repository").collaborators,
    "repository.collaborators",
  );
  if (!Array.isArray(collaborators.edges))
    throw new GitHubApiError("repository.collaborators: edges missing");
  for (const e of collaborators.edges) {
    const edge = record(e, "collaborator");
    if (
      same(str(record(edge.node, "collaborator.node").login, "login"), login)
    ) {
      const perm = typeof edge.permission === "string" ? edge.permission : "";
      return KNOWN_PERMISSIONS.has(perm) ? perm.toLowerCase() : null;
    }
  }
  const pageInfo = collaborators.pageInfo;
  if (
    typeof pageInfo === "object" &&
    pageInfo !== null &&
    (pageInfo as Record<string, unknown>).hasNextPage === true
  )
    return null;
  return "none";
}

/** Whether `login` can write to the home repository: an admin, maintainer or writer; an aborted `signal` ends the read. */
export async function canWrite(
  client: Pick<Client, "home" | "transport">,
  login: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const permission = await collaboratorPermission(client, login, signal);
  return permission !== null && WRITERS.has(permission.toUpperCase());
}

/**
 * Who made the current assignment of `assignee` (default: the current
 * assignee) to `key`: the newest assignment event naming that account. Every
 * gap throws, a definite absence as `AssignerUnknown`.
 */
export async function assignmentActor(
  client: Client,
  key: string,
  assignee: string | undefined,
  signal?: AbortSignal,
): Promise<{ id: string; name: string }> {
  const ref = client.ref(key);
  refuseForeign(client, ref, key);
  const data = record(
    await client.transport(
      ASSIGNMENTS,
      {
        owner: ref.owner,
        name: ref.name,
        number: ref.number,
      },
      signal,
      true,
    ),
    "data",
  );
  const issue = record(
    record(data.repository, "repository").issue,
    `issue ${key}`,
  );
  const current = record(issue.assignees, `issue ${key}.assignees`).nodes;
  const logins = loginsOf(current, key);
  const who = assignee ?? logins[0];
  if (who === undefined)
    throw new AssignerUnknown(`issue ${key} is assigned to nobody`);
  if (!logins.some((l) => same(l, who)))
    throw new AssignerUnknown(`issue ${key} is no longer assigned to ${who}`);
  const timeline = record(issue.timelineItems, `issue ${key}.timelineItems`);
  if (!Array.isArray(timeline.nodes))
    throw new GitHubApiError(`issue ${key}.timelineItems: nodes missing`);
  const latest = assignments(timeline.nodes, key)
    .filter((a) => same(a.assignee, who))
    .at(-1);
  if (latest === undefined) {
    if (record(timeline.pageInfo, "pageInfo").hasPreviousPage !== false)
      throw new GitHubApiError(
        `issue ${key}: the assignment of ${who} lies beyond the last ${EVENTS} assignment events or its page boundary is unknown`,
      );
    throw new AssignerUnknown(`issue ${key}: no assignment event names ${who}`);
  }
  if (latest.actor === null)
    throw new AssignerUnknown(
      `issue ${key}: the assignment of ${who} names no actor (a deleted account)`,
    );
  return { id: latest.actor, name: latest.actor };
}

export function assignerOperations(
  client: Client,
): Pick<Tracker, "assignedBy"> {
  return {
    async assignedBy(key, assignee, signal) {
      const actor = await assignmentActor(client, key, assignee, signal);
      return {
        ...actor,
        trusted: await canWrite(client, actor.id, signal),
      } satisfies Assigner;
    },
  };
}
