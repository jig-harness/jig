/**
 * The tracker's side of a claim: GitHub's GraphQL answers about issue #5 of
 * acme/app, the issues it is blocked by, and what was written to it. A suite
 * serves it however its program reaches GitHub.
 */
import { currentIso } from "../../../../plugin/shared/time.ts";
import {
  conn,
  issueNode,
  oneIssue,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";

/** An issue #5 is blocked by, on the fake GitHub; one with no `state` cannot be read. */
export interface Blocker {
  repo?: string;
  number: number;
  state?: "OPEN" | "CLOSED";
  title?: string;
  assignee?: string;
}

/** The relations #5's issue node carries: `blockedBy` each blocker, nothing else. */
function relationsOf(blockers: Blocker[]): Record<string, unknown> {
  const ref = (b: Blocker) => ({
    number: b.number,
    repository: { nameWithOwner: b.repo ?? "acme/app" },
  });
  return {
    blockedBy: conn(blockers.map(ref)),
    blocking: conn([]),
    relatesTo: conn([]),
    duplicateOf: null,
    timelineItems: conn([]),
  };
}

/** A blocker's issue node, `null` for one that cannot be read. */
function blockerNode(
  blockers: Blocker[],
  owner: string,
  name: string,
  number: number,
) {
  const slug = `${owner}/${name}`.toLowerCase();
  const b = blockers.find(
    (x) => x.number === number && (x.repo ?? "acme/app").toLowerCase() === slug,
  );
  if (b?.state === undefined) return null;
  return issueNode({
    repo: b.repo ?? "acme/app",
    number,
    state: b.state,
    ...(b.state === "CLOSED" ? { stateReason: "COMPLETED" } : {}),
    title: b.title ?? `Issue ${number}`,
    assignee: b.assignee ?? null,
    extra: { subIssues: conn([]) },
  });
}

/** What the world holds besides the issue's labels and assignees, and how it fails. */
export interface WorldOptions {
  /** Pause an operation before the fake tracker replies to it. */
  beforeReply?: (operation: string | undefined) => Promise<void>;
  /** Requests the fake tracker records, by operation. */
  seen?: string[];
  /** The item's comments before the claim, as GitHub's comment nodes. */
  comments?: Array<Record<string, unknown>>;
  /** Fail the claim's comment post. */
  failComment?: boolean;
  /** Commit the comment before failing its response (lost response). */
  failCommentAfterWrite?: boolean;
  /** Fail TrackerComments reads. */
  failCommentsRead?: boolean;
  /** The issues #5 is blocked by; one with no state cannot be read. */
  blockers?: Blocker[];
  /** Sub-issues on #5, making it an epic. */
  subIssues?: Array<{ number: number; state?: "OPEN" | "CLOSED" }>;
  /** A key whose issue read fails at the transport. */
  inaccessible?: number;
  /** A post-transition issue read fails after the tracker has applied the write. */
  failReadAfterTransition?: boolean;
  /** A bounded number of post-transition issue reads fail after the tracker has applied the write. */
  failReadAfterTransitionCount?: number;
  /** Report a GraphQL cost for the assignment mutation. */
  assignmentCost?: number;
  /** The repository's labels besides `In Progress`. */
  repoLabels?: string[];
}

type Variables = Record<string, unknown>;

const user = (login: string) => ({ id: `U_${login}`, login });
/** The logins an assignment's input names. */
const assigned = ({ input }: Variables): string[] =>
  (input as { assigneeIds: string[] }).assigneeIds.map((id) => id.slice(2));
const COLLABORATOR = {
  repository: {
    collaborators: {
      edges: [{ permission: "WRITE", node: { login: "writer" } }],
    },
  },
};

class World {
  readonly writes: string[] = [];
  readonly comments: Array<Record<string, unknown>>;
  #labels: string[];
  #logins: string[];
  readonly #race: string | undefined;
  readonly #extra: WorldOptions;
  #failedReads = 0;

  constructor(
    labels: string[],
    logins: string[],
    race: string | undefined,
    extra: WorldOptions,
  ) {
    this.#labels = labels;
    this.#logins = logins;
    this.#race = race;
    this.#extra = extra;
    this.comments = [...(extra.comments ?? [])];
  }

  state = () => ({ labels: this.#labels, logins: this.#logins });

  /** GitHub's answer to one request. */
  answer = async (request: {
    query: string;
    variables: Variables;
  }): Promise<Response> => {
    const { query, variables } = request;
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    await this.#extra.beforeReply?.(op);
    if (op === "TrackerIssue" && this.#unavailable(variables))
      return new Response("unavailable", { status: 503 });
    if (op !== undefined) this.#extra.seen?.push(op);
    const data = this.#operations[op ?? ""]?.(variables);
    return Response.json(
      data === undefined
        ? { errors: [{ message: `unhandled ${op}` }] }
        : { data },
    );
  };

  /** Whether this read of an issue fails at the transport. */
  #unavailable({ number }: Variables): boolean {
    const { inaccessible, failReadAfterTransition } = this.#extra;
    if (number === inaccessible) return true;
    const failing =
      failReadAfterTransition === true ||
      this.#failedReads < (this.#extra.failReadAfterTransitionCount ?? 0);
    if (!failing || !this.writes.includes("TrackerAddLabels")) return false;
    this.#failedReads += 1;
    return true;
  }

  /** What each operation answers; one that is missing or answers nothing is an error GitHub names. */
  readonly #operations: Record<string, (variables: Variables) => unknown> = {
    TrackerRepository: () => ({ repository: { id: "R_1" } }),
    TrackerViewer: () => ({ viewer: user("factory") }),
    TrackerUser: ({ login }) => ({ user: user(String(login)) }),
    TrackerCollaborator: () => COLLABORATOR,
    TrackerIssue: (variables) => oneIssue(this.#issue(variables)),
    TrackerAssignees: () => ({
      repository: {
        issue: {
          id: "I_5",
          assignees: {
            totalCount: this.#logins.length,
            nodes: this.#logins.map(user),
          },
        },
      },
    }),
    TrackerAssignedBy: () =>
      oneIssue({
        assignees: { nodes: this.#logins.map(user) },
        timelineItems: {
          pageInfo: { hasPreviousPage: false },
          nodes: this.#logins.map((login) => ({
            createdAt: currentIso(),
            actor: { login: "writer" },
            assignee: { login },
          })),
        },
      }),
    TrackerLabels: () => ({
      repository: {
        labels: conn([
          { id: "LA_ip", name: "In Progress" },
          ...(this.#extra.repoLabels ?? []).map((name) => ({
            id: `LA_${btoa(name)}`,
            name,
          })),
        ]),
      },
    }),
    TrackerComments: () =>
      this.#extra.failCommentsRead === true
        ? undefined
        : {
            repository: {
              issue: { id: "I_5", comments: conn(this.comments) },
            },
          },
    TrackerAddAssignee: (variables) => {
      this.#logins = assigned(variables);
      this.writes.push("TrackerAddAssignee");
      const cost = this.#extra.assignmentCost;
      return {
        addAssigneesToAssignable: { assignable: { __typename: "Issue" } },
        ...(cost === undefined ? {} : { rateLimit: { cost } }),
      };
    },
    TrackerAssign: (variables) => {
      this.#logins = assigned(variables);
      this.writes.push("TrackerAssign");
      return { updateIssue: { issue: { id: "I_5" } } };
    },
    TrackerAddLabels: ({ labelIds }) => {
      // Any label but In Progress: a label the claim adds besides its state's.
      const others = ((labelIds as string[] | undefined) ?? [])
        .filter((id) => id !== "LA_ip")
        .map((id) => atob(id.slice("LA_".length)));
      const moves = others.length === 0;
      this.writes.push(["TrackerAddLabels", others.join(",")].join(" ").trim());
      this.#labels = [...this.#labels, ...(moves ? ["In Progress"] : others)];
      if (moves && this.#race !== undefined) this.#logins = [this.#race];
      return { addLabelsToLabelable: { clientMutationId: null } };
    },
    TrackerComment: ({ body }) => {
      const { failComment, failCommentAfterWrite } = this.#extra;
      if (failComment === true && failCommentAfterWrite !== true)
        return undefined;
      this.writes.push(`TrackerComment ${String(body)}`);
      this.comments.push({
        id: `IC_${this.comments.length + 1}`,
        body: String(body),
        createdAt: currentIso(),
        authorAssociation: "NONE",
        viewerDidAuthor: true,
      });
      return failCommentAfterWrite === true
        ? undefined
        : { addComment: { clientMutationId: null } };
    },
    TrackerDeleteComment: ({ id }) => {
      this.writes.push(`TrackerDeleteComment ${String(id)}`);
      const at = this.comments.findIndex((comment) => comment.id === id);
      if (at >= 0) this.comments.splice(at, 1);
      return { deleteIssueComment: { clientMutationId: null } };
    },
  };

  /** Issue #5 itself, or a blocker of it. */
  #issue({ owner = "acme", name = "app", number }: Variables) {
    const { blockers = [], subIssues = [] } = this.#extra;
    const slug = `${String(owner)}/${String(name)}`.toLowerCase();
    if (number !== 5 || slug !== "acme/app")
      return blockerNode(blockers, String(owner), String(name), Number(number));
    return issueNode({
      number: 5,
      labels: this.#labels,
      assignee: this.#logins[0] ?? null,
      extra: {
        subIssues: conn(
          subIssues.map((s) => ({
            id: `I_${s.number}`,
            state: s.state ?? "OPEN",
          })),
        ),
        ...relationsOf(blockers),
      },
    });
  }
}

/** Issue #5 with `labels`, assigned to `logins`; a claim that moves its state finds it assigned to `race` when given. */
export const trackerWorld = (
  labels: string[],
  logins: string[],
  race?: string,
  extra: WorldOptions = {},
): World => new World(labels, logins, race, extra);
