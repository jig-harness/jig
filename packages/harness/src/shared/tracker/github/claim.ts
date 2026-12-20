/**
 * What claiming an issue reads and writes on GitHub: the login the token
 * acts as, every assignee of an issue, an assignment that replaces them, and
 * the user a login names. A user is named by its node id, compared exactly,
 * and its login.
 */

import {
  type Tracker,
  TrackerRequestError,
  type TrackerUser,
} from "../../../../../../plugin/shared/tracker/port.ts";
import type { Client } from "./client.ts";
import type { IssueRef } from "../../../../../../plugin/shared/tracker/github/refs.ts";
import { record, str } from "./read.ts";
import { GitHubApiError } from "./transport.ts";

/** The most assignees GitHub lets an issue have. */
const MAX_ASSIGNEES = 10;

const VIEWER = `query TrackerViewer { viewer { id login } }`;

const ASSIGNEES = `
query TrackerAssignees($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      id
      assignees(first: ${MAX_ASSIGNEES}) { totalCount nodes { id login } }
    }
  }
}`;

const USER = `query TrackerUser($login: String!) { user(login: $login) { id login } }`;

const ASSIGN = `mutation TrackerAssign($input: UpdateIssueInput!) {
  updateIssue(input: $input) { issue { id } }
}`;

function userOf(value: unknown, where: string): TrackerUser {
  const node = record(value, where);
  return { id: str(node.id, `${where}.id`), name: str(node.login, where) };
}

export function claimOperations(
  client: Client,
): Pick<
  Tracker,
  "viewer" | "assignees" | "assign" | "user" | "assignUnassigned"
> {
  /** The issue's node id and every assignee; throws when the issue is absent or the list is cut. */
  async function read(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; users: TrackerUser[]; ref: IssueRef }> {
    const ref = client.ref(key);
    const data = record(
      await client.transport(
        ASSIGNEES,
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
    const issue = record(data.repository, "repository").issue;
    if (issue === null || issue === undefined)
      throw new GitHubApiError(`issue ${key} does not exist`);
    const found = record(issue, `issue ${key}`);
    const list = record(found.assignees, `issue ${key}.assignees`);
    if (!Array.isArray(list.nodes))
      throw new GitHubApiError(`issue ${key}.assignees: nodes missing`);
    const users = list.nodes.map((n, i) =>
      userOf(n, `issue ${key}.assignees[${i}]`),
    );
    if (typeof list.totalCount !== "number" || list.totalCount > users.length)
      throw new GitHubApiError(
        `issue ${key}: its assignees could not be read in full`,
      );
    return { id: str(found.id, `issue ${key}.id`), users, ref };
  }

  return {
    async viewer(signal) {
      const data = record(
        await client.transport(VIEWER, {}, signal, true),
        "data",
      );
      return userOf(data.viewer, "viewer");
    },
    async assignees(key, signal) {
      return (await read(key, signal)).users;
    },
    async assign(key, user) {
      const { id, ref } = await read(key);
      await client.mutate(
        ASSIGN,
        { input: { id, assigneeIds: [user.id] } },
        undefined,
        ref,
      );
    },
    async assignUnassigned(key, user) {
      const before = await read(key);
      if (before.users.length !== 0) return { assigned: false, reason: "race" };
      await client.mutate(
        `mutation TrackerAddAssignee($input: AddAssigneesToAssignableInput!) {
        addAssigneesToAssignable(input: $input) { assignable { __typename } }
      }`,
        { input: { assignableId: before.id, assigneeIds: [user.id] } },
        undefined,
        before.ref,
      );
      const after = await read(key);
      return after.users.length === 1 && after.users[0]?.id === user.id
        ? { assigned: true }
        : { assigned: false, reason: "race" };
    },
    async user(identity, signal) {
      const login = identity.trim();
      const data = record(
        await client.transport(USER, { login }, signal, true),
        "data",
      );
      if (data.user === null || data.user === undefined)
        throw new TrackerRequestError(
          "unresolved",
          `GitHub has no user ${JSON.stringify(login)}`,
        );
      return userOf(data.user, `user ${login}`);
    },
  };
}
