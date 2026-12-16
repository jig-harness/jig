import { expect, test } from "bun:test";
import { dispatchSection } from "../../../dispatch/lib/section.ts";
import { readPoolPickups } from "../../../dispatch/lib/sources/ready-pool.ts";
import {
  facetInputs,
  parseTrackerConfig,
} from "../scripts/lib/tracker/config.ts";
import { resolveFacets } from "../scripts/lib/tracker/facets/config.ts";
import { JiraApiError } from "../scripts/lib/tracker/jira/transport.ts";
import {
  type LinearTransport,
  linearTracker,
} from "../scripts/lib/tracker/linear.ts";
import type { PoolQuery, Tracker } from "../scripts/lib/tracker/port.ts";
import { conn, gitHub, issueNode } from "./github-fixtures.ts";
import {
  type Call,
  issue,
  jira,
  jqlOf,
  page,
  routes,
} from "./jira-fixtures.ts";

const taxonomy = { types: ["bug", "feature"], sizes: null };
const nativeType = {
  type: { store: "native", values: { bug: "Defect", feature: "Feature" } },
};
const types: PoolQuery = {
  withSomeOf: [],
  facets: { oneOf: { type: ["bug"] } },
};

function readReady(tracker: Tracker, labels: Record<string, string[]> = {}) {
  const parsed = dispatchSection({
    do_item: { claim_marker: true },
    dispatch: {
      identity: "factory",
      pool: {
        states: ["todo"],
        allow_implicit_todo: true,
        types: ["bug"],
        ...labels,
      },
    },
  });
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  const factory = async () => ({ id: "factory", name: "factory" });
  return readPoolPickups(
    {
      ...tracker,
      user: factory,
      viewer: factory,
      listRelations: async () => [],
      stateChangedBy: async () => ({ id: "user", name: "User", trusted: true }),
    },
    parsed.value,
  );
}

test("GitHub narrows the ready listing by native type and preserves reserved labels", async () => {
  const { t, calls } = gitHub(
    ({ query, variables }) => {
      if (!query.includes("subIssues(")) {
        expect(query).toMatch(/nodes\s*\{\s*id\s+assignees/);
        expect(query).not.toContain("title");
        return {
          repository: {
            issues: conn([
              issueNode({ number: 1 }),
              issueNode({ number: 2 }),
              issueNode({ number: 3, assignee: "factory" }),
              issueNode({ number: 4, labels: ["In Progress"] }),
            ]),
          },
        };
      }
      const filter = variables.filterBy as { type?: string };
      return {
        repository: {
          issues: conn(
            [
              issueNode({
                number: 1,
                issueType: "Defect",
                labels: ["priority: urgent"],
                extra: { subIssues: conn([]) },
              }),
              issueNode({
                number: 2,
                issueType: "Feature",
                extra: { subIssues: conn([]) },
              }),
            ].filter(
              (node) =>
                filter.type === undefined ||
                (node.issueType as { name: string }).name === filter.type,
            ),
          ),
        },
      };
    },
    { taxonomy, issue_tracker: { facets: nativeType } },
  );
  const read = await readReady(t);
  expect(calls[0]?.variables.filterBy).toEqual({
    assignee: null,
    type: "Defect",
  });
  expect(read.wanted.map(({ key }) => key)).toEqual(["#1"]);
  expect(read.wanted[0]?.queueIssue?.hiddenLabels).toContain(
    "priority: urgent",
  );
  expect(read.excluded).toBe(1);
});

for (const [count, requests] of [
  [4, 4],
  [5, 1],
] as const)
  test(`GitHub turns ${count} selector alternatives into ${requests} listing(s)`, async () => {
    const labels = ["one", "two", "three", "four", "five"].slice(0, count);
    const { t, calls } = gitHub(
      ({ query }) => {
        if (!query.includes("subIssues("))
          return { repository: { issues: conn([]) } };
        return {
          repository: {
            issues: conn([
              issueNode({
                number: 1,
                labels: ["three"],
                extra: { subIssues: conn([]) },
              }),
            ]),
          },
        };
      },
      { taxonomy },
    );
    const read = await t.unassignedIssues?.(["todo"], undefined, {
      withSomeOf: [labels],
    });
    const listings = calls.filter(({ query }) => query.includes("subIssues("));
    expect(listings).toHaveLength(requests);
    const filters = listings.map(
      ({ variables }) =>
        variables.filterBy as { assignee: null; labels?: string[] },
    );
    expect(filters.every((filter) => filter.assignee === null)).toBe(true);
    if (requests === 1) expect(filters[0]?.labels).toBeUndefined();
    else expect(filters.map((filter) => filter.labels?.[0])).toEqual(labels);
    expect(read?.map(({ identifier }) => identifier)).toEqual(["#1"]);
  });

test("Linear pushes down the type's label aliases and explicit label selectors", async () => {
  const config = parseTrackerConfig({
    issue_tracker: {
      adapter: "linear",
      team: "ENG",
      facets: { type: { store: "label", labels: { bug: ["bug", "defect"] } } },
    },
  });
  const clauses = {
    and: [
      { assignee: { null: true } },
      { state: { type: { nin: ["completed", "canceled", "duplicate"] } } },
      { labels: { some: { or: [{ name: { eqIgnoreCase: "quality" } }] } } },
      {
        labels: {
          some: {
            or: [
              { name: { eqIgnoreCase: "bug" } },
              { name: { eqIgnoreCase: "defect" } },
            ],
          },
        },
      },
      { labels: { every: { name: { neqIgnoreCase: "human-ops" } } } },
    ],
  };
  const filter = (candidate: { and: unknown[] }) => ({
    and: [
      { team: { key: { eq: "ENG" } } },
      candidate,
      { state: { name: { in: ["Todo"] } } },
    ],
  });
  const node = (n: number, labels: string[]) => ({
    identifier: `ENG-${n}`,
    title: "Work",
    priority: 2,
    createdAt: "2026-01-01T00:00:00Z",
    state: { id: "s", name: "Todo", type: "unstarted" },
    assignee: null,
    labels: conn(labels.map((name) => ({ name }))),
    allChildren: { nodes: [] },
    children: conn([]),
  });
  const transport: LinearTransport = async (query, variables) => {
    if (query.includes("TrackerUnassignedCount")) {
      expect(query).toContain("nodes { id }");
      expect(variables.filter).toEqual(
        filter({ and: clauses.and.slice(0, 2) }),
      );
      return { issues: conn([{ id: "1" }, { id: "2" }]) };
    }
    const narrowed =
      JSON.stringify(variables.filter) === JSON.stringify(filter(clauses));
    expect(narrowed).toBe(true);
    const bug = node(1, ["Defect", "Quality"]);
    return {
      issues: conn(narrowed ? [bug] : [bug, node(2, ["feature", "Quality"])]),
    };
  };
  const t = linearTracker({
    team: "ENG",
    states: config.states,
    transport,
    facets: resolveFacets(facetInputs(config), {
      path: "label-taxonomy.yaml",
      ...taxonomy,
    }),
  });
  const read = await readReady(t, {
    include_labels: ["quality"],
    exclude_labels: ["human-ops"],
  });
  expect(read.wanted.map(({ key }) => key)).toEqual(["ENG-1"]);
  expect(read.excluded).toBe(1);
});

test("Jira narrows the ready listing by native type and explicit labels", async () => {
  const { t, calls } = jira(
    routes({
      "GET issue/createmeta/ENG/issuetypes": {
        issueTypes: [
          { id: "1001", name: "Defect", subtask: false },
          { id: "1002", name: "Feature", subtask: false },
        ],
        isLast: true,
        total: 2,
      },
      "POST search/jql": (call: Call) => {
        const jql = jqlOf(call);
        if (!jql.includes("assignee is EMPTY")) return page();
        const bug = issue({
          key: "ENG-1",
          type: "Defect",
          status: "Todo",
          labels: ["quality"],
        });
        if (!(call.body.fields as string[]).includes("summary")) {
          expect(call.body.fields).toEqual([
            "status",
            "issuetype",
            "resolution",
            "created",
            "updated",
          ]);
          return page(
            bug,
            issue({ key: "ENG-2", type: "Feature", status: "Todo" }),
          );
        }
        return jql.includes("issuetype in (1001)")
          ? page(bug)
          : page(bug, issue({ key: "ENG-2", type: "Feature", status: "Todo" }));
      },
    }),
    { taxonomy, issue_tracker: { facets: nativeType } },
  );
  const read = await readReady(t, {
    include_labels: ["quality", "maintenance"],
    exclude_labels: ["human-ops"],
  });
  expect(read.wanted.map(({ key }) => key)).toEqual(["ENG-1"]);
  const searches = calls
    .map(jqlOf)
    .filter((jql) => jql.includes("assignee is EMPTY"));
  expect(searches).toHaveLength(2);
  expect(searches[0]).toContain("issuetype in (1001)");
  expect(searches[0]).toContain('labels in ("quality", "maintenance")');
  expect(searches[0]).toContain(
    'labels not in ("human-ops") OR labels is EMPTY',
  );
  expect(read.excluded).toBe(1);
});

for (const status of [403, 404] as const)
  test(`Jira reads native type locally and reports a ${status} metadata fallback`, async () => {
    const { t } = jira(
      routes({
        "GET issue/createmeta/ENG/issuetypes": new JiraApiError("Denied", {
          status,
        }),
        "POST search/jql": (call: Call) => {
          const jql = jqlOf(call);
          if (!jql.includes("assignee is EMPTY")) return page();
          expect(jql).not.toContain("issuetype in");
          return page(issue({ key: "ENG-1", type: "Defect", status: "Todo" }));
        },
      }),
      { taxonomy, issue_tracker: { facets: nativeType } },
    );
    const warnings: string[] = [];
    const read = await t.unassignedIssues?.(
      ["todo"],
      {
        onWarning: (message) => warnings.push(message),
      },
      types,
    );
    expect(read?.[0]?.type).toBe("bug");
    expect(warnings.join(" ")).toContain(`HTTP ${status}`);
    expect(warnings.join(" ")).toContain("broader issue listing");
  });

test("Jira reports the metadata fallback even when the broader listing is empty", async () => {
  const { t } = jira(
    routes({
      "GET issue/createmeta/ENG/issuetypes": new JiraApiError("Denied", {
        status: 403,
      }),
      "POST search/jql": () => page(),
    }),
    { taxonomy, issue_tracker: { facets: nativeType } },
  );
  const read = await readReady(t);
  expect(read.read).toBe(0);
  expect(read.readWarnings).toHaveLength(1);
  expect(read.readWarnings?.[0]).toContain("HTTP 403");
});
