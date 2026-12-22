// Scope: scoped Linear GraphQL client for pickup reads, idempotent claim writes,
// and post-merge settlement (comment with PR link and workflow state transition).
// Every query checks organization.id and team.id so an issue of another team or
// organization is always refused. Credentials are never logged.
import {
  formatPublicationRefusal,
  type PublicationRefusalCode,
} from "@jig/protocol/publication-preview";
import { MAX_SNAPSHOT_COMMENTS } from "@jig/protocol/snapshot-comments";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import { createHash } from "node:crypto";
import { clip, CUT, IssueIneligible } from "../host/issue.ts";
import { ProgramFailed } from "../host/process.ts";
import type {
  LinearOrgSettings,
  LinearSettings,
  LinearTeamSettings,
} from "./linear-settings.ts";
import { LinearRateLimited, person, Unanswered } from "./problem.ts";
import { linearFollowupOperations } from "./linear-followup.ts";
import type { Written } from "./tracker.ts";

type SnapshotTracker = NonNullable<WorkerSnapshotFile["tracker"]>;
type SnapshotComment = NonNullable<SnapshotTracker["comments"]>[number];
type SnapshotLink = NonNullable<SnapshotTracker["links"]>[number];
type SnapshotAttachment = NonNullable<SnapshotTracker["attachments"]>[number];
type Json = Readonly<Record<string, unknown>>;

const DEADLINE_MS = 20_000;
const UNDO_READ_MS = 5_000;
const ANSWER_BYTES = 4 << 20;
const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;
const COMMENT_LIMIT = 8_192;
const LABEL_LIMIT = 64;
const MAX_COMMENT_PAGES = 20;
const HOLD_LABEL = "jig:hold";
const OPEN_TYPES = new Set(["triage", "backlog", "unstarted", "started"]);
const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);

export interface LinearWorkId {
  readonly organizationId: string;
  readonly teamId: string;
  readonly itemId: string;
}

export interface LinearWorkflowState {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

export const isOpenLinearState = ({ type }: LinearWorkflowState): boolean =>
  OPEN_TYPES.has(type);

interface ReadLinearIssue {
  readonly issue: SnapshotTracker;
  readonly issueKey: string;
  readonly fullBody: string;
  readonly fullLabels: readonly string[];
  readonly labelsIncomplete: boolean;
  readonly stateId: string;
  readonly stateName: string;
  readonly stateType: string;
  readonly isClosed: boolean;
  readonly assigneeId: string | null;
  readonly assigneeDisplayName: string | null;
  readonly updatedAtMs: number;
  readonly viewerId: string | null;
  readonly viewerDisplayName: string | null;
  readonly teamStates: readonly LinearWorkflowState[];
  readonly comments: readonly {
    readonly id: string;
    readonly body: string;
    readonly updatedAtMs: number;
  }[];
  readonly commentsPageInfo: {
    readonly hasNextPage: boolean;
    readonly endCursor: string | null;
  };
}

/** What a claim may change of an issue. */
export type ClaimedFields = Pick<ReadLinearIssue, "stateId" | "assigneeId">;

/** Why a pickup may not claim the issue as Linear shows it now. The Hub offered
 * what it last read, so a person may have acted on the issue since. */
export function claimRefusal(
  read: ReadLinearIssue,
  target: {
    readonly stateId?: string;
    readonly assigneeId?: string;
    /** The claim has moved the issue to `stateId` already. */
    readonly isMoved?: boolean;
  },
): string | undefined {
  if (read.isClosed) return "The Linear issue is closed or trashed";
  if (read.issue.labels.includes(HOLD_LABEL))
    return `The Linear issue has the label ${HOLD_LABEL}`;
  if (
    target.assigneeId !== undefined &&
    read.assigneeId !== null &&
    read.assigneeId !== target.assigneeId
  )
    return "The Linear issue is assigned to someone else";
  if (
    target.stateId !== undefined &&
    (read.stateType === "started" || target.isMoved) &&
    read.stateId !== target.stateId
  )
    return `The Linear issue is already in ${read.stateName}`;
  return undefined;
}

/** The ID a marked comment is created under. Linear takes the ID from its
 * caller and makes one comment for it, so the comment is found, and never made
 * twice, also when Linear does not keep the hidden mark in the text. */
function commentIdOf(mark: string): string {
  const hex = createHash("sha256").update(mark).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface LinearRoute {
  readonly work: LinearWorkId;
  readonly org: LinearOrgSettings;
  readonly team: LinearTeamSettings;
}

/** Parse a non-GitHub `issue:<orgId>:<teamId>:<itemId>` work ID. */
export function parseLinearWorkId(workId: string): LinearWorkId | undefined {
  const parts = workId.split(":");
  if (parts.length !== 4 || parts[0] !== "issue") return undefined;
  const [, organizationId, teamId, itemId] = parts;
  if (!organizationId || organizationId === "github.com" || !teamId || !itemId)
    return undefined;
  return { organizationId, teamId, itemId };
}

/** Resolve the configured Linear org + team for `workId` and verify `repo`. */
export function linearRoute(
  linear: LinearSettings | undefined,
  workId: string,
  repo: string,
):
  | { readonly route: LinearRoute }
  | {
      readonly refusal: string;
      readonly code: PublicationRefusalCode;
      readonly detail?: string;
    } {
  const refuseRoute = (code: PublicationRefusalCode, detail?: string) => ({
    code,
    ...(detail ? { detail } : {}),
    refusal: formatPublicationRefusal(code, detail),
  });
  const work = parseLinearWorkId(workId);
  if (!work) return refuseRoute("linear-work-invalid");
  const org = linear?.[work.organizationId];
  if (!org)
    return refuseRoute(
      "linear-token-missing",
      `This host has no Linear token configured for organization ${work.organizationId}`,
    );
  const team = org.teams[work.teamId];
  if (!team)
    return refuseRoute(
      "linear-team-unserved",
      `This host does not serve Linear team ${work.teamId}`,
    );
  if (team.repository !== repo)
    return refuseRoute(
      "linear-team-mismatch",
      `Linear team ${work.teamId} maps to ${team.repository}, not ${repo}`,
    );
  return { route: { work, org, team } };
}

/** Personal API keys (`lin_api_...`) are sent bare; OAuth tokens use Bearer. */
const linearAuthHeader = (token: string): string =>
  token.startsWith("lin_api_") ? token : `Bearer ${token}`;

/** Ensure the verified Linear issue key appears in a PR/commit title. */
export function withIssueKey(title: string, issueKey: string): string {
  const trimmed = title.trim();
  const clipped = clip(trimmed, TITLE_LIMIT);
  const escaped = issueKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:^|[^A-Za-z0-9])${escaped}(?:$|[^A-Za-z0-9])`,
    "i",
  );
  if (pattern.test(clipped)) return clipped;
  return clip(`${issueKey}: ${trimmed}`, TITLE_LIMIT);
}

const HOST_ISSUE_QUERY = `query JigHostLinearIssue($team: String!, $issue: ID!) {
  organization { id }
  viewer { id displayName }
  team(id: $team) {
    id
    states(first: 64) { nodes { id name type } }
    issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
      nodes {
        id
        identifier
        title
        description
        url
        trashed
        updatedAt
        state { id name type }
        assignee { id displayName }
        labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
        comments(first: ${MAX_SNAPSHOT_COMMENTS}) {
          nodes { id body createdAt updatedAt user { displayName name } }
          pageInfo { hasNextPage endCursor }
        }
        attachments(first: 32) {
          nodes { id title subtitle url }
        }
        relations(first: 32) {
          nodes { type relatedIssue { id identifier title url } }
        }
        inverseRelations(first: 32) {
          nodes { type issue { id identifier title url } }
        }
      }
    }
  }
}`;

const HOST_COMMENTS_QUERY = `query JigHostLinearComments($team: String!, $issue: ID!, $after: String) {
  organization { id }
  team(id: $team) {
    id
    issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
      nodes {
        id
        comments(first: ${MAX_SNAPSHOT_COMMENTS}, after: $after) {
          nodes { id body createdAt updatedAt user { displayName name } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

/** Linear lists the newest first. */
const HOST_HISTORY_QUERY = `query JigHostLinearHistory($team: String!, $issue: ID!) {
  organization { id }
  team(id: $team) {
    id
    issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
      nodes {
        id
        state { type }
        history(first: 50) {
          nodes { createdAt fromState { type } toState { type } }
          pageInfo { hasNextPage }
        }
      }
    }
  }
}`;

const HOST_USER_QUERY = `query JigHostLinearUser($id: String!) {
  organization { id }
  user(id: $id) { id displayName }
}`;

const UPDATE_STATE_MUTATION = `mutation JigLinearUpdateState($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) {
    success
    issue { id updatedAt }
  }
}`;

const ASSIGN_MUTATION = `mutation JigLinearAssign($id: String!, $assigneeId: String!) {
  issueUpdate(id: $id, input: { assigneeId: $assigneeId }) {
    success
    issue { id updatedAt }
  }
}`;

const UNDO_MUTATION = `mutation JigLinearUndoClaim($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue { id updatedAt }
  }
}`;

const COMMENT_MUTATION = `mutation JigLinearComment($id: String!, $issueId: String!, $body: String!) {
  commentCreate(input: { id: $id, issueId: $issueId, body: $body }) {
    success
    comment { id updatedAt }
  }
}`;

const obj = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const nodesOf = (value: unknown): readonly Json[] => {
  const nodes = obj(value).nodes;
  return Array.isArray(nodes) ? nodes.map(obj) : [];
};
const str = (value: unknown): string =>
  typeof value === "string" ? value : "";

function epochMs(value: unknown): number {
  try {
    return Temporal.Instant.from(str(value)).epochMilliseconds;
  } catch {
    throw new Unanswered("Linear did not report a valid timestamp");
  }
}

function parseStates(value: unknown): LinearWorkflowState[] {
  return nodesOf(value).flatMap((node) => {
    const id = str(node.id);
    const name = str(node.name);
    const type = str(node.type);
    return id && name && type ? [{ id, name, type }] : [];
  });
}

function parseComments(value: unknown): {
  snapshot: SnapshotComment[];
  raw: { id: string; body: string; updatedAtMs: number }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
} {
  const snapshot: SnapshotComment[] = [];
  const raw: { id: string; body: string; updatedAtMs: number }[] = [];
  for (const node of nodesOf(value).slice(0, MAX_SNAPSHOT_COMMENTS)) {
    const id = str(node.id);
    const body = str(node.body);
    const user = obj(node.user);
    const author = str(user.displayName) || str(user.name) || "unknown";
    const createdAtMs = epochMs(node.createdAt ?? node.updatedAt);
    const updatedAtMs = epochMs(node.updatedAt ?? node.createdAt);
    raw.push({ id, body, updatedAtMs });
    snapshot.push({
      author: clip(author, 128) || "unknown",
      body: clip(body.trim(), COMMENT_LIMIT, CUT) || "(no text)",
      createdAtMs,
    });
  }
  const rawPage = obj(obj(value).pageInfo);
  const hasNextPage = rawPage.hasNextPage === true;
  const endCursor = str(rawPage.endCursor).trim() || null;
  return { snapshot, raw, pageInfo: { hasNextPage, endCursor } };
}

function parseAttachments(value: unknown): SnapshotAttachment[] {
  const out: SnapshotAttachment[] = [];
  for (const node of nodesOf(value).slice(0, 64)) {
    const url = str(node.url).trim();
    if (!url) continue;
    const title = str(node.title).trim();
    const subtitle = str(node.subtitle).trim();
    out.push({
      ...(title ? { title: clip(title, TITLE_LIMIT) } : {}),
      ...(subtitle ? { subtitle: clip(subtitle, TITLE_LIMIT) } : {}),
      url: clip(url, 512),
    });
  }
  return out;
}

function linkEntry(relation: string, peer: Json): SnapshotLink | undefined {
  const issueKey = str(peer.identifier).trim();
  const title = str(peer.title).trim();
  const url = str(peer.url).trim();
  if (!issueKey && !title && !url) return undefined;
  return {
    relation: clip(relation, 64),
    ...(issueKey ? { issueKey: clip(issueKey, 64) } : {}),
    ...(title ? { title: clip(title, TITLE_LIMIT) } : {}),
    ...(url ? { url: clip(url, 512) } : {}),
  };
}

function parseLinks(
  relations: unknown,
  inverseRelations: unknown,
): SnapshotLink[] {
  const out: SnapshotLink[] = [];
  for (const node of nodesOf(relations)) {
    const type = str(node.type).trim();
    if (!type) continue;
    const entry = linkEntry(type, obj(node.relatedIssue));
    if (entry) out.push(entry);
  }
  for (const node of nodesOf(inverseRelations)) {
    const type = str(node.type).trim();
    if (!type) continue;
    const label = type === "blocks" ? "blocked-by" : `inverse:${type}`;
    const entry = linkEntry(label, obj(node.issue));
    if (entry) out.push(entry);
  }
  return out.slice(0, 64);
}

/** Resolve a configured Linear workflow state (by ID or exact name), or the
 * sole `completed` state when `configured` is omitted for settlement. */
export function resolveLinearState(
  states: readonly LinearWorkflowState[],
  configured?: string,
): LinearWorkflowState {
  if (configured !== undefined) {
    const found = states.filter(
      (state) => state.id === configured || state.name === configured,
    );
    if (found.length === 1 && found[0]) return found[0];
    throw person(
      "linear-state-ambiguous",
      `Linear team has no unique workflow state named "${configured}"`,
    );
  }
  const completed = states.filter((state) => state.type === "completed");
  if (completed.length === 1 && completed[0]) return completed[0];
  throw person("linear-state-missing");
}

async function readBoundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_BYTES) throw new Unanswered("Linear answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("Retry-After");
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const ms = Number(value) * 1_000;
  return Number.isSafeInteger(ms) ? ms : undefined;
}

function parseGraphqlReply(response: Response, raw: string) {
  const { status, headers } = response;
  if (status >= 500 || status === 408)
    throw new Unanswered(`Linear answered ${status}`);
  const rawJson: unknown = raw ? JSON.parse(raw) : {};
  const parsed = obj(rawJson);
  const hasErrors = Array.isArray(parsed.errors) && parsed.errors.length > 0;
  const data =
    typeof parsed.data === "object" && parsed.data !== null
      ? obj(parsed.data)
      : undefined;
  const rateErrors = Array.isArray(parsed.errors)
    ? parsed.errors.map((error) => obj(obj(error).extensions).code)
    : [];
  if (rateErrors.includes("RATELIMITED")) {
    // Linear documents 400 as the former status for the same rate refusal.
    if (
      (status === 200 || status === 400) &&
      (parsed.data === undefined || parsed.data === null) &&
      rateErrors.every((code) => code === "RATELIMITED")
    )
      throw new LinearRateLimited(retryAfter(headers));
    throw new Unanswered("Linear mutation answer included other results");
  }
  return { status, ...(data ? { data } : {}), hasErrors };
}

export function linearClient(
  organizationId: string,
  endpoint: string,
  token: () => string,
) {
  let rateHoldUntil = 0;
  async function graphql(
    query: string,
    variables: Record<string, unknown>,
    limits?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<{
    readonly status: number;
    readonly data?: Json;
    readonly hasErrors: boolean;
  }> {
    const remaining = rateHoldUntil - performance.now();
    if (remaining > 0) throw new LinearRateLimited(remaining);
    const auth = linearAuthHeader(token());
    const timeout = AbortSignal.timeout(limits?.timeoutMs ?? DEADLINE_MS);
    const signal = limits?.signal
      ? AbortSignal.any([limits.signal, timeout])
      : timeout;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: auth,
          "Content-Type": "application/json",
          "User-Agent": "jig-dispatcher",
        },
        body: JSON.stringify({ query, variables }),
        redirect: "manual",
        signal,
      });
      // Status alone proves refusal, even if the body is missing or damaged.
      if (response.status === 429) {
        void response.body?.cancel().catch(() => undefined);
        throw new LinearRateLimited(retryAfter(response.headers));
      }
      return parseGraphqlReply(response, await readBoundedText(response));
    } catch (error) {
      if (
        error instanceof LinearRateLimited &&
        error.retryAfterMs !== undefined
      )
        rateHoldUntil = Math.max(
          rateHoldUntil,
          performance.now() + error.retryAfterMs,
        );
      if (error instanceof Unanswered) throw error;
      throw new Unanswered("Linear did not answer");
    }
  }

  function verifiedTeamNode(
    answer: {
      readonly status: number;
      readonly data?: Json;
      readonly hasErrors: boolean;
    },
    teamId: string,
    itemId: string,
  ) {
    if (answer.status !== 200 || answer.hasErrors || !answer.data)
      throw new ProgramFailed(
        `Linear refused to read issue ${itemId} (status ${answer.status})`,
      );
    if (str(obj(answer.data.organization).id) !== organizationId)
      throw new ProgramFailed(
        "The Linear token belongs to another organization",
      );
    const team = obj(answer.data.team);
    if (str(team.id) !== teamId)
      throw new ProgramFailed(
        `Linear team ${teamId} is not visible in organization ${organizationId}`,
      );
    const node = nodesOf(team.issues)[0];
    if (!node || str(node.id) !== itemId)
      throw new ProgramFailed(
        `Linear issue ${itemId} does not belong to team ${teamId}`,
      );
    return { team, node, viewer: obj(answer.data.viewer) };
  }

  function buildSnapshotIssue(
    node: Json,
    itemId: string,
    stateName: string,
    comments: SnapshotComment[],
    fullLabels: readonly string[],
  ): { readonly issue: SnapshotTracker; readonly issueKey: string } {
    const issueKey = str(node.identifier).trim() || itemId;
    const labels = fullLabels
      .map((name) => clip(name, LABEL_LIMIT))
      .sort((a, b) => (a < b ? -1 : 1))
      .slice(0, 64);
    const attachments = parseAttachments(node.attachments);
    const links = parseLinks(node.relations, node.inverseRelations);
    const url = str(node.url).trim();
    return {
      issueKey,
      issue: {
        sourceInstanceId: organizationId.slice(0, 128),
        itemId,
        issueKey: clip(issueKey, 64),
        ...(url ? { url: clip(url, 512) } : {}),
        state: clip(stateName, 64),
        labels,
        title: clip(str(node.title), TITLE_LIMIT) || "(no title)",
        body: clip(str(node.description), BODY_LIMIT, CUT),
        ...(comments.length ? { comments } : {}),
        ...(links.length ? { links } : {}),
        ...(attachments.length ? { attachments } : {}),
      },
    };
  }

  async function readIssue(
    teamId: string,
    itemId: string,
    options: {
      readonly openOnly: boolean;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<ReadLinearIssue> {
    const answer = await graphql(
      HOST_ISSUE_QUERY,
      { team: teamId, issue: itemId },
      options,
    );
    const { team, node, viewer } = verifiedTeamNode(answer, teamId, itemId);
    const state = obj(node.state);
    const stateId = str(state.id);
    const stateName = str(state.name);
    const stateType = str(state.type);
    if (!stateId || !stateName || !stateType)
      throw new ProgramFailed("Linear issue has no workflow state");
    const isClosed = node.trashed === true || !OPEN_TYPES.has(stateType);
    if (options.openOnly && isClosed)
      throw new IssueIneligible("The Linear issue is closed or trashed");
    const {
      snapshot: comments,
      raw: rawComments,
      pageInfo: commentsPageInfo,
    } = parseComments(node.comments);
    const labelPage = obj(node.labels);
    const labelNodes = nodesOf(labelPage);
    const fullLabels = labelNodes
      .map((l) => str(l.name).trim())
      .filter(Boolean);
    const { issue, issueKey } = buildSnapshotIssue(
      node,
      itemId,
      stateName,
      comments,
      fullLabels,
    );
    const assignee = obj(node.assignee);
    return {
      issue,
      issueKey,
      fullBody: str(node.description),
      fullLabels,
      labelsIncomplete:
        !Array.isArray(labelPage.nodes) ||
        labelPage.nodes.length !== fullLabels.length ||
        obj(labelPage.pageInfo).hasNextPage !== false,
      stateId,
      stateName,
      stateType,
      isClosed,
      assigneeId: str(assignee.id) || null,
      assigneeDisplayName: str(assignee.displayName) || null,
      updatedAtMs: epochMs(node.updatedAt),
      viewerId: str(viewer.id) || null,
      viewerDisplayName: str(viewer.displayName) || null,
      teamStates: parseStates(team.states),
      comments: rawComments,
      commentsPageInfo,
    };
  }

  async function resolveAssigneeDetails(
    read: ReadLinearIssue,
    configured: string,
    signal?: AbortSignal,
  ): Promise<{ readonly id: string; readonly displayName: string }> {
    if (configured === "viewer") {
      if (!read.viewerId) throw person("linear-viewer-missing");
      return {
        id: read.viewerId,
        displayName: read.viewerDisplayName || read.viewerId,
      };
    }
    const answer = await graphql(
      HOST_USER_QUERY,
      { id: configured },
      signal && { signal },
    );
    if (answer.status !== 200 || answer.hasErrors || !answer.data)
      throw person(
        "linear-assignee-unconfirmed",
        `Linear did not confirm assignee ${configured}`,
      );
    if (str(obj(answer.data.organization).id) !== organizationId)
      throw new ProgramFailed(
        "The Linear token belongs to another organization",
      );
    const user = obj(answer.data.user);
    if (str(user.id) !== configured)
      throw person(
        "linear-assignee-hidden",
        `Linear assignee ${configured} is not visible in organization ${organizationId}`,
      );
    return {
      id: configured,
      displayName: str(user.displayName) || configured,
    };
  }

  async function nextCommentPage(
    teamId: string,
    itemId: string,
    cursor: string,
  ) {
    const answer = await graphql(HOST_COMMENTS_QUERY, {
      team: teamId,
      issue: itemId,
      after: cursor,
    });
    const { node } = verifiedTeamNode(answer, teamId, itemId);
    return parseComments(node.comments);
  }

  async function mutate(
    query: string,
    variables: Record<string, unknown>,
    field: "issueUpdate" | "commentCreate",
    nested: "issue" | "comment",
    signal?: AbortSignal,
  ): Promise<Written> {
    if (signal?.aborted)
      throw new ProgramFailed("Stopped before the Linear write");
    // A stop waits for the answer: a write cut off under way may have happened,
    // and only a person could settle it.
    const answer = await graphql(query, variables);
    if (answer.status >= 400 && answer.status < 500 && answer.status !== 408)
      return { refused: answer.status };
    if (answer.status !== 200 || answer.hasErrors || !answer.data)
      throw new Unanswered(
        `Linear mutation answer was ambiguous (status ${answer.status})`,
      );
    const result = obj(answer.data[field]);
    if (result.success === false) return { refused: 400 };
    if (result.success !== true)
      throw new Unanswered("Linear mutation did not confirm success");
    const record = obj(result[nested]);
    return { revision: epochMs(record.updatedAt) };
  }

  const followup = linearFollowupOperations({
    organizationId,
    graphql,
    readIssue,
  });

  return {
    readIssue,
    filed: followup.filed,
    createFollowup: followup.createFollowup,

    async canPark(teamId: string, itemId: string, state: string) {
      const read = await readIssue(teamId, itemId, { openOnly: false });
      return (
        !read.isClosed &&
        isOpenLinearState(resolveLinearState(read.teamStates, state))
      );
    },

    async isClosed(
      teamId: string,
      itemId: string,
      settleState?: string,
      signal?: AbortSignal,
    ) {
      const read = await readIssue(teamId, itemId, {
        openOnly: false,
        ...(signal && { signal }),
      });
      const target = resolveLinearState(read.teamStates, settleState);
      return {
        isClosed: read.isClosed,
        inTargetState: read.stateId === target.id,
        targetStateName: target.name,
        revision: read.updatedAtMs,
        url: read.issue.url,
        issueKey: read.issueKey,
        labels: read.fullLabels,
        body: read.fullBody,
        labelsIncomplete: read.labelsIncomplete,
      };
    },

    /** Whether somebody reopened the issue since, and it is still open. When
     * more has happened since than one page shows, it counts as reopened. */
    async reopened(teamId: string, itemId: string, sinceMs: number) {
      const answer = await graphql(HOST_HISTORY_QUERY, {
        team: teamId,
        issue: itemId,
      });
      const { node } = verifiedTeamNode(answer, teamId, itemId);
      const isClosed = (state: unknown) =>
        CLOSED_TYPES.has(str(obj(state).type));
      if (isClosed(node.state)) return false;
      const since = nodesOf(node.history).filter(
        ({ createdAt }) => epochMs(createdAt) >= sinceMs,
      );
      return (
        since.some(
          ({ fromState, toState }) =>
            isClosed(fromState) && OPEN_TYPES.has(str(obj(toState).type)),
        ) ||
        (since.length === nodesOf(node.history).length &&
          obj(obj(node.history).pageInfo).hasNextPage === true)
      );
    },

    async observeState(teamId: string, itemId: string, targetState: string) {
      const read = await readIssue(teamId, itemId, { openOnly: false });
      const target = resolveLinearState(read.teamStates, targetState);
      return read.stateId === target.id ? read.updatedAtMs : undefined;
    },

    async applyState(
      teamId: string,
      itemId: string,
      targetState: string,
      refusal?: (read: ReadLinearIssue) => string | undefined,
      signal?: AbortSignal,
    ): Promise<Written> {
      const read = await readIssue(teamId, itemId, {
        openOnly: false,
        ...(signal && { signal }),
      });
      const reason = refusal?.(read);
      if (reason) throw new ProgramFailed(reason);
      const target = resolveLinearState(read.teamStates, targetState);
      if (read.stateId === target.id) return { revision: read.updatedAtMs };
      return await mutate(
        UPDATE_STATE_MUTATION,
        { id: itemId, stateId: target.id },
        "issueUpdate",
        "issue",
        signal,
      );
    },

    async resolveAssignee(
      teamId: string,
      itemId: string,
      configured: string,
      signal?: AbortSignal,
    ): Promise<{ readonly id: string; readonly displayName: string }> {
      const read = await readIssue(teamId, itemId, {
        openOnly: false,
        ...(signal && { signal }),
      });
      return await resolveAssigneeDetails(read, configured, signal);
    },

    async observeAssign(
      teamId: string,
      itemId: string,
      targetAssigneeId: string,
    ) {
      const read = await readIssue(teamId, itemId, { openOnly: false });
      return read.assigneeId === targetAssigneeId
        ? read.updatedAtMs
        : undefined;
    },

    async applyAssign(
      teamId: string,
      itemId: string,
      configured: string,
      refusal?: (read: ReadLinearIssue) => string | undefined,
      signal?: AbortSignal,
    ): Promise<Written> {
      const read = await readIssue(teamId, itemId, {
        openOnly: false,
        ...(signal && { signal }),
      });
      const reason = refusal?.(read);
      if (reason) throw new ProgramFailed(reason);
      const target = await resolveAssigneeDetails(read, configured, signal);
      if (read.assigneeId === target.id) return { revision: read.updatedAtMs };
      return await mutate(
        ASSIGN_MUTATION,
        { id: itemId, assigneeId: target.id },
        "issueUpdate",
        "issue",
        signal,
      );
    },

    /** Give an issue the state and assignee it had, if nobody has changed it
     * since the claim's last write, at `revision`. Linear's answer to that
     * write can carry a later change, so the claimed fields are compared too.
     * Returns what the issue shows when it was not done. */
    async undoClaim(
      teamId: string,
      itemId: string,
      before: ClaimedFields,
      claimed: Partial<ClaimedFields>,
      revision: number,
      mayWrite: () => boolean | Promise<boolean>,
      mayStillWrite: () => boolean = () => true,
    ): Promise<"undone" | ReadLinearIssue> {
      const { stateId, assigneeId } = before;
      const compare = (read: ReadLinearIssue) => {
        if (
          read.stateId === before.stateId &&
          read.assigneeId === before.assigneeId
        )
          return "undone" as const;
        const isOurs =
          [stateId, claimed.stateId].includes(read.stateId) &&
          [assigneeId, claimed.assigneeId].includes(read.assigneeId);
        return !isOurs || read.updatedAtMs !== revision ? read : undefined;
      };
      const first = compare(
        await readIssue(teamId, itemId, {
          openOnly: false,
          timeoutMs: UNDO_READ_MS,
        }),
      );
      if (first !== undefined) return first;
      if (!(await mayWrite()))
        throw new ProgramFailed("The attempt no longer holds the issue");
      // A person may have changed the issue while the Hub answered. Compare
      // Linear once more before the lease is asked about again.
      const next = compare(
        await readIssue(teamId, itemId, {
          openOnly: false,
          timeoutMs: UNDO_READ_MS,
        }),
      );
      if (next !== undefined) return next;
      // The lease may have run out while the issue was read. Ask the Hub
      // again, and read the issue once more, so a person's change during that
      // answer still stops the write.
      if (!(await mayWrite()))
        throw new ProgramFailed("The attempt no longer holds the issue");
      const last = compare(
        await readIssue(teamId, itemId, {
          openOnly: false,
          timeoutMs: UNDO_READ_MS,
        }),
      );
      if (last !== undefined) return last;
      if (!mayStillWrite())
        throw new ProgramFailed("The attempt no longer holds the issue");
      const written = await mutate(
        UNDO_MUTATION,
        { id: itemId, input: { stateId, assigneeId } },
        "issueUpdate",
        "issue",
      );
      if ("revision" in written) return "undone";
      throw new ProgramFailed("Linear refused to take the claim back");
    },

    async commented(teamId: string, itemId: string, mark: string) {
      const read = await readIssue(teamId, itemId, { openOnly: false });
      const id = commentIdOf(mark);
      const isMarked = (c: { id: string; body: string }) =>
        c.id === id || c.body.includes(mark);
      const firstHit = read.comments.find(isMarked);
      const receipt = ({
        id,
        updatedAtMs,
      }: {
        id: string;
        updatedAtMs: number;
      }) => ({
        revision: updatedAtMs,
        ...(read.issue.url ? { url: `${read.issue.url}#comment-${id}` } : {}),
      });
      if (firstHit) return receipt(firstHit);
      let page = read.commentsPageInfo;
      const seenCursors = new Set<string>();
      for (let count = 1; page.hasNextPage; count += 1) {
        if (count >= MAX_COMMENT_PAGES)
          throw new Unanswered(
            "Linear issue has more comment pages than this host can scan",
          );
        if (!page.endCursor || seenCursors.has(page.endCursor))
          throw new Unanswered(
            "Linear comment pagination did not advance with a valid cursor",
          );
        seenCursors.add(page.endCursor);
        const next = await nextCommentPage(teamId, itemId, page.endCursor);
        const hit = next.raw.find(isMarked);
        if (hit) return receipt(hit);
        page = next.pageInfo;
      }
      return undefined;
    },

    async comment(
      teamId: string,
      itemId: string,
      body: string,
      mark: string,
    ): Promise<Written> {
      // Confirm org & team scope before posting.
      const { issue } = await readIssue(teamId, itemId, { openOnly: false });
      const id = commentIdOf(mark);
      const result = await mutate(
        COMMENT_MUTATION,
        { id, issueId: itemId, body },
        "commentCreate",
        "comment",
      );
      return "revision" in result && issue.url
        ? { ...result, url: `${issue.url}#comment-${id}` }
        : result;
    },
  };
}
