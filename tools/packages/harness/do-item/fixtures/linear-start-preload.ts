/**
 * Preloaded into `tracker.ts start`: Linear answering in the process, with one
 * backlog item assigned to `factory-bot`. Each request is appended to
 * `LINEAR_SEEN` as `<credential> <operation>`.
 */
import { appendFileSync } from "node:fs";
import { conn } from "../../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";

const person = { id: "u1", name: "factory-bot", displayName: "factory-bot" };
const writer = {
  id: "u2",
  name: "writer",
  guest: false,
  teams: conn([{ key: "ENG" }]),
};
const at = "2026-01-01T00:00:00.000Z";
let status = "Backlog";

const answers: Record<string, () => unknown> = {
  LinearAppTeamVisible: () => ({ teams: { nodes: [{ id: "team" }] } }),
  TrackerUsers: () => ({ users: { nodes: [person] } }),
  TrackerPoolIssue: () => ({
    issue: {
      identifier: "ENG-5",
      title: "Test",
      url: "https://linear.app/example/issue/ENG-5",
      createdAt: at,
      updatedAt: at,
      priority: 2,
      state: {
        id: status,
        name: status,
        type: status === "Backlog" ? "backlog" : "unstarted",
      },
      assignee: person,
      labels: conn([]),
      allChildren: conn([]),
      children: conn([]),
    },
  }),
  TrackerIssueId: () => ({
    issue: { id: "item", team: { id: "team", key: "ENG" } },
  }),
  TrackerStates: () => ({
    team: {
      states: conn([
        { id: "todo", name: "Todo" },
        { id: "host", name: "Host Todo" },
      ]),
    },
  }),
  TrackerAssignee: () => ({ issue: { id: "item", assignee: person } }),
  TrackerAssignmentHistory: () => ({
    issue: {
      assignee: person,
      creator: writer,
      history: conn([
        { id: "change", createdAt: at, toAssignee: person, actor: writer },
      ]),
    },
  }),
};

const seen = (line: string) =>
  appendFileSync(process.env.LINEAR_SEEN ?? "", `${line}\n`);

globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).endsWith("/oauth/token"))
    return Response.json({
      access_token: "app-token-abcdefgh",
      token_type: "Bearer",
      expires_in: 86_400,
      scope: "read",
    });
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const { query, variables } = JSON.parse(String(init?.body)) as {
    query: string;
    variables: { input?: { stateId?: string } };
  };
  const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
  const by = auth.startsWith("Bearer ") ? "application" : "personal";
  if (operation === "TrackerUpdate") {
    status = variables.input?.stateId === "todo" ? "Todo" : "Host Todo";
    seen(`${by} ${operation} ${status}`);
    return Response.json({ data: { issueUpdate: { success: true } } });
  }
  seen(`${by} ${operation}`);
  const answer = answers[operation];
  return Response.json(
    answer === undefined
      ? { errors: [{ message: `unexpected ${operation}` }] }
      : { data: answer() },
  );
}) as typeof fetch;
