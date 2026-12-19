import { expect, test } from "bun:test";
import { dispatchSection } from "../../../dispatch/lib/section.ts";
import { readPickups } from "../../../dispatch/lib/sources/tracker.ts";
import { readServedPickups } from "../../../dispatch/lib/sources/served.ts";
import { isoFromMs, parseMs } from "../../../shared/time.ts";
import { parseTrackerConfig } from "../../../shared/tracker/config.ts";
import { linearTracker } from "../../../shared/tracker/linear.ts";
import { startForLine } from "../../../shared/tracker/start-for-line.ts";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
  repoLabels,
  writes as githubWrites,
} from "./github-fixtures.ts";
import {
  assignable,
  FACTORY,
  issue as jiraIssue,
  jira,
  MEMBER,
  page,
  routes,
  writes as jiraWrites,
} from "./jira-fixtures.ts";

const options = { states: ["todo"] as const, wait: true };
const created = "2026-01-01T00:00:00.000Z";
const recorded = "2026-01-02T00:00:00.000Z";
const states = { backlog: "Backlog", todo: "Todo", in_progress: "In Progress" };

function githubStart(
  status = "Backlog",
  owner: string | null = null,
  fault: "assign" | "verify" | null = null,
) {
  const labelNames = ["Backlog", "Todo", "In Progress", "In Review"];
  const labels = new Set([status]);
  let assignee = owner;
  const node = () =>
    issueNode({
      number: 5,
      createdAt: created,
      labels: [...labels],
      extra: { subIssues: conn([]), blockedBy: conn([]), blocking: conn([]) },
      assignee,
      state: status === "closed" ? "CLOSED" : "OPEN",
    });
  return gitHub(
    ({ op, variables }) => {
      switch (op) {
        case "TrackerDispatchQueue":
          return {
            repository: {
              issues: conn(assignee === variables.identity ? [node()] : []),
            },
          };
        case "TrackerIssue":
          return oneIssue(node());
        case "TrackerAssignees":
          if (fault === "verify" && assignee !== null) {
            fault = null;
            return new Error("assignment verification interrupted");
          }
          return oneIssue({
            ...node(),
            assignees: {
              totalCount: assignee === null ? 0 : 1,
              nodes:
                assignee === null
                  ? []
                  : [{ id: `U_${assignee}`, login: assignee }],
            },
          });
        case "TrackerUser":
          return {
            user: { id: `U_${variables.login}`, login: variables.login },
          };
        case "TrackerLabels":
          return repoLabels(...labelNames);
        case "TrackerAddLabels": {
          const ids = variables.labelIds as string[];
          for (const [index, name] of labelNames.entries())
            if (ids.includes(`LA_${index}_${name}`)) labels.add(name);
          return { addLabelsToLabelable: { clientMutationId: null } };
        }
        case "TrackerRemoveLabels":
          labels.delete("Backlog");
          return { removeLabelsFromLabelable: { clientMutationId: null } };
        case "TrackerAddAssignee": {
          if (fault === "assign") {
            fault = null;
            return new Error("assignment interrupted");
          }
          const input = variables.input as { assigneeIds: string[] };
          assignee = input.assigneeIds[0]?.slice(2) ?? null;
          return {
            addAssigneesToAssignable: { assignable: { __typename: "Issue" } },
          };
        }
        case "TrackerAssignedBy":
          return oneIssue({
            assignees: { nodes: [{ login: assignee }] },
            timelineItems: {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  createdAt: recorded,
                  actor: { login: "writer" },
                  assignee: { login: assignee },
                },
              ],
            },
          });
        case "TrackerCollaborator":
          return {
            repository: {
              collaborators: {
                edges: [{ permission: "WRITE", node: { login: "writer" } }],
              },
            },
          };
        default:
          return new Error(`unexpected GitHub operation ${op}`);
      }
    },
    { issue_tracker: { states } },
  );
}

test.each(["served", "factory"])(
  "GitHub starts a backlog item for %s",
  async (identity) => {
    const { t, calls } = githubStart();
    const result = await startForLine(t, "#5", identity, options);
    expect(result).toMatchObject({
      outcome: "started",
      moved: true,
      assigned: true,
    });
    expect(githubWrites(calls)).toEqual([
      "TrackerRemoveLabels",
      "TrackerAddAssignee",
    ]);
    expect(await t.assignedBy("#5", identity)).toEqual({
      id: "writer",
      name: "writer",
      trusted: true,
    });
    const queued = await t.poolIssue("#5");
    expect(queued?.state.name).toBe("Todo");
    expect(queued?.assignee?.name).toBe(identity);

    if (identity === "served") {
      const read = await readServedPickups(
        t,
        [{ name: "Served", forge: [], tracker: { github: identity } }],
        {
          cache: { get: () => null, set: () => undefined },
          nowMs: parseMs(recorded),
          headroom: true,
        },
      );
      expect(read).toMatchObject({ wanted: [{ key: "#5" }], unplaced: [] });
    } else {
      const section = dispatchSection({ dispatch: { identity } });
      if (!section.ok) throw new Error(section.failure.reason);
      const read = await readPickups(() => t, section.value, undefined, {
        people: [],
        cache: { get: () => null, set: () => undefined },
        nowMs: parseMs(recorded),
        headroom: true,
      });
      expect(read).toMatchObject({ wanted: [{ key: "#5" }], unplaced: [] });
    }
  },
);

test("factory start can retry a failed assignment into a configured review lane", async () => {
  const { t } = githubStart("Backlog", null, "assign");
  const parked = { ...options, factory: true, states: ["in_review"] as const };
  expect(await startForLine(t, "#5", "factory", parked)).toMatchObject({
    outcome: "failed",
    moved: false,
    assigned: false,
    state: "Backlog",
  });
  expect(await startForLine(t, "#5", "factory", parked)).toMatchObject({
    outcome: "started",
    moved: true,
    assigned: true,
    state: "In Review",
  });
});

test("retry finishes an interrupted assignment without repeating the move", async () => {
  const { t, calls } = githubStart("Backlog", null, "assign");
  expect(await startForLine(t, "#5", "served", options)).toMatchObject({
    outcome: "failed",
    assigned: false,
    moved: true,
    state: "Todo",
  });
  expect(await startForLine(t, "#5", "served", options)).toMatchObject({
    outcome: "started",
    assigned: true,
    moved: false,
    state: "Todo",
    assignedBy: "writer",
  });
  expect(githubWrites(calls)).toEqual([
    "TrackerRemoveLabels",
    "TrackerAddAssignee",
    "TrackerAddAssignee",
  ]);
});

test("reports a possible write when the assignment verification read fails", async () => {
  const { t, calls } = githubStart("Todo", null, "verify");
  expect(await startForLine(t, "#5", "served", options)).toMatchObject({
    outcome: "failed",
    assigned: false,
    moved: false,
    sent: true,
  });
  expect((await t.poolIssue("#5"))?.assignee?.name).toBe("served");
  expect(githubWrites(calls)).toEqual(["TrackerAddAssignee"]);
});

test.each([
  ["closed", null],
  ["In Progress", null],
  ["Backlog", "other"],
] as const)(
  "GitHub refuses %s with assignee %s before any write",
  async (state, assignee) => {
    const { t, calls } = githubStart(state, assignee);
    expect(await startForLine(t, "#5", "served", options)).toMatchObject({
      outcome: "refused",
    });
    expect(githubWrites(calls)).toEqual([]);
  },
);

test.each(["served@example.invalid", "factory@example.invalid"])(
  "Linear starts a backlog item after its creation window for %s",
  async (identity) => {
    let now = parseMs(created);
    let status = "Backlog";
    let assignee: { id: string; name: string; email: string } | null = null;
    const target = { id: "target", name: "Target", email: identity };
    const writer = {
      id: "writer",
      name: "Writer",
      guest: false,
      teams: { nodes: [{ key: "ENG" }] },
    };
    const events: string[] = [];
    const t = linearTracker({
      team: "ENG",
      states: parseTrackerConfig({ issue_tracker: { states } }).states,
      transport: async (query, variables) => {
        if (query.includes("TrackerPoolIssue"))
          return {
            issue: {
              identifier: "ENG-5",
              title: "Test",
              url: "https://linear.app/example/issue/ENG-5",
              createdAt: created,
              updatedAt: created,
              priority: 2,
              state: {
                id: status,
                name: status,
                type: status === "Todo" ? "unstarted" : "backlog",
              },
              assignee,
              labels: conn([]),
              allChildren: conn([]),
              children: conn([]),
            },
          };
        if (query.includes("TrackerUsers"))
          return { users: { nodes: [target] } };
        if (query.includes("TrackerIssueId"))
          return { issue: { id: "item", team: { id: "team", key: "ENG" } } };
        if (query.includes("TrackerStates"))
          return { team: { states: conn([{ id: "todo", name: "Todo" }]) } };
        if (query.includes("TrackerUpdate")) {
          events.push("move");
          status = "Todo";
          return { issueUpdate: { success: true } };
        }
        if (query.includes("TrackerAssigneeHistory"))
          return {
            issue: {
              history: conn(
                assignee === null
                  ? []
                  : [
                      {
                        id: "change",
                        createdAt: isoFromMs(now),
                        fromAssignee: null,
                        toAssignee: assignee,
                      },
                    ],
              ),
            },
          };
        if (query.includes("TrackerAssignmentHistory"))
          return {
            issue: {
              assignee,
              creator: writer,
              history: conn([
                {
                  id: "change",
                  createdAt: isoFromMs(now),
                  toAssignee: assignee,
                  actor: writer,
                },
              ]),
            },
          };
        if (query.includes("TrackerAssignee"))
          return { issue: { id: "item", assignee } };
        if (query.includes("TrackerAssign")) {
          expect(variables.input).toEqual({ assigneeId: target.id });
          expect(now - parseMs(created)).toBeGreaterThanOrEqual(180_000);
          events.push("assign");
          assignee = target;
          return { issueUpdate: { success: true } };
        }
        throw new Error(`unexpected Linear request ${query}`);
      },
    });
    const result = await startForLine(t, "ENG-5", identity, {
      ...options,
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          events.push("wait");
        },
      },
    });
    expect(result).toMatchObject({
      outcome: "started",
      moved: true,
      assigned: true,
    });
    expect(events).toEqual(["wait", "move", "assign"]);
    expect(await t.assignedBy("ENG-5", identity)).toEqual({
      id: "writer",
      name: "Writer",
      trusted: true,
    });
  },
);

test.each([MEMBER, FACTORY])(
  "Jira starts a backlog item for $displayName",
  async (target) => {
    let status = "Backlog";
    let assignee: typeof target | null = null;
    const node = () =>
      jiraIssue({
        key: "ENG-5",
        status,
        assignee,
        fields: { creator: MEMBER },
      });
    const { t, calls } = jira(
      routes({
        "GET issue/ENG-5": node,
        "POST search/jql": () => page(node()),
        "GET user/assignable/search": assignable(
          target.accountId,
          MEMBER.accountId,
        ),
        "GET user": target,
        "GET issue/ENG-5/transitions": {
          transitions: [{ id: "move", name: "Ready", to: { name: "Todo" } }],
        },
        "POST issue/ENG-5/transitions": () => {
          status = "Todo";
          return null;
        },
        "PUT issue/ENG-5/assignee": ({ body }: { body: unknown }) => {
          expect(body).toEqual({ accountId: target.accountId });
          assignee = target;
          return null;
        },
        "GET issue/ENG-5/changelog": () => ({
          values:
            assignee === null
              ? []
              : [
                  {
                    id: "1",
                    author: MEMBER,
                    created: recorded,
                    items: [
                      {
                        field: "assignee",
                        fieldId: "assignee",
                        from: null,
                        to: target.accountId,
                      },
                    ],
                  },
                ],
          isLast: true,
        }),
      }),
      { issue_tracker: { states } },
    );
    expect(
      await startForLine(t, "ENG-5", target.accountId, options),
    ).toMatchObject({
      outcome: "started",
      moved: true,
      assigned: true,
    });
    expect(jiraWrites(calls)).toEqual([
      "POST issue/ENG-5/transitions",
      "PUT issue/ENG-5/assignee",
    ]);
    expect((await t.assignedBy("ENG-5", target.accountId)).trusted).toBe(true);
  },
);
