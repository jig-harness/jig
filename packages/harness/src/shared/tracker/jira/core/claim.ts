/**
 * What claiming an issue reads and writes on Jira: the account the
 * credential acts as (`myself`), the issue's assignee (a Jira issue has at
 * most one), an assignment by account id, the assignment of an unassigned
 * issue verified against the issue's changelog (`assign-verified.ts`: Jira
 * offers no conditional write), and the account an identity names. A user
 * is named by its account id, compared exactly, and its display name.
 */

import { assignVerified } from "../../assign-verified.ts";
import type {
  Tracker,
  TrackerUser,
} from "../../../../../../../plugin/shared/tracker/port.ts";
import type { Client } from "./client.ts";
import { JiraApiError } from "./error.ts";

export function claimOperations(
  client: Client,
): Pick<
  Tracker,
  "viewer" | "assignees" | "assign" | "user" | "assignUnassigned"
> {
  async function assignId(
    key: string,
    accountId: string | null,
  ): Promise<void> {
    const issue = await client.mustIssue(key);
    await assignIssue(issue.key, accountId);
  }

  async function assignIssue(
    key: string,
    accountId: string | null,
  ): Promise<void> {
    await client.transport({
      method: "PUT",
      path: `issue/${encodeURIComponent(key)}/assignee`,
      body: { accountId },
    });
  }

  return {
    async viewer(signal) {
      const me = await client.transport(
        { method: "GET", path: "myself" },
        signal,
      );
      const id =
        typeof me === "object" && me !== null
          ? (me as Record<string, unknown>).accountId
          : undefined;
      if (typeof id !== "string" || id === "")
        throw new JiraApiError("myself: the answer names no account id");
      const name = (me as Record<string, unknown>).displayName;
      return { id, name: typeof name === "string" && name !== "" ? name : id };
    },
    async assignees(key, signal) {
      const issue = await client.mustIssue(key, signal);
      return issue.assignee === null
        ? []
        : [
            {
              id: issue.assignee.accountId,
              name: issue.assignee.displayName || issue.assignee.accountId,
            } satisfies TrackerUser,
          ];
    },
    async assign(key, user) {
      await assignId(key, user.id);
    },
    async assignUnassigned(key, user) {
      return assignVerified(
        {
          assignee: async () =>
            (await client.mustIssue(key)).assignee?.accountId ?? null,
          assign: (id) => assignId(key, id),
          async assignIfCurrent(expected, id) {
            const issue = await client.mustIssue(key);
            const current = issue.assignee?.accountId ?? null;
            if (current !== expected) return false;
            await assignIssue(issue.key, id);
            return true;
          },
          history: async () =>
            (await client.changelog(key)).flatMap((e) =>
              e.items
                .filter((i) => i.fieldId === "assignee")
                .map((i) => {
                  if (!i.explicit)
                    throw new JiraApiError(
                      `changelog of ${key}: an assignee change at ${e.createdAt} omits a side`,
                    );
                  return { from: i.from, to: i.to, at: e.createdAt };
                }),
            ),
        },
        user.id,
      );
    },
    async user(identity, signal) {
      // The account id resolves as the dispatcher's assigned-issues read resolves it.
      return {
        id: await client.accountId(identity, signal),
        name: identity.trim(),
      };
    },
  };
}
