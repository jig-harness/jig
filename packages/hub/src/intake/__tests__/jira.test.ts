// Scope: what the Hub makes of one Jira issue, and how it writes the time that
// a search for changes begins at.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createHarness, TRACKER } from "../../core/__tests__/harness.ts";
import { type ListedValues, listedValuesOf } from "../../core/listed-values.ts";
import { type JiraContext, jiraFacts } from "../jira-facts.ts";
import { createJiraReader, jiraSearchTime } from "../jira-reader.ts";

const PROJECT = { projectId: "10001", key: "PROJ", repositoryId: "1001" };
const CONTEXT: JiraContext = {
  sourceInstanceId: "jira.example-cloud",
  projects: [
    PROJECT,
    { projectId: "10002", key: "OTHER", repositoryId: "1002" },
  ],
};
const UPDATED = "2026-12-16T10:00:00.000+0000";
const at = (time: string) => Temporal.Instant.from(time).epochMilliseconds;

function factsOf(
  fields: Readonly<Record<string, unknown>>,
  listedValues?: JiraContext["listedValues"],
) {
  const found = jiraFacts(
    {
      id: "20001",
      key: "PROJ-1",
      fields: { updated: UPDATED, status: status("new"), ...fields },
    },
    PROJECT,
    at(UPDATED),
    { ...CONTEXT, listedValues },
  );
  const [read] = found?.reads ?? [];
  if (read?.kind !== "tracker") throw new TypeError("no facts of the issue");
  return { ...found, observation: read.observation };
}
const status = (key: string, name = key) => ({ name, statusCategory: { key } });

test("a status counts by its category, and a closed issue by its resolution", () => {
  const stateOf = (fields: Readonly<Record<string, unknown>>) => {
    const { workflowState, closedAtMs } = factsOf(fields).observation;
    return [workflowState, closedAtMs];
  };
  const closed = {
    status: status("done"),
    resolutiondate: "2026-12-15T09:00:00.000+0100",
  };
  const closedAtMs = at("2026-12-15T08:00:00Z");
  expect(stateOf({ status: status("new", "Backlog") })).toEqual([
    "queued",
    null,
  ]);
  expect(stateOf({ status: status("indeterminate", "Review") })).toEqual([
    "in-progress",
    null,
  ]);
  expect(stateOf(closed)).toEqual(["done", closedAtMs]);
  expect(stateOf({ ...closed, resolution: { name: "Done" } })).toEqual([
    "done",
    closedAtMs,
  ]);
  for (const name of ["Won't Do", "Duplicate"])
    expect(stateOf({ ...closed, resolution: { name } })).toEqual([
      "cancelled",
      closedAtMs,
    ]);
  // A site can close an issue without a resolution.
  expect(
    stateOf({
      status: status("done"),
      resolutiondate: null,
      statuscategorychangedate: "2026-12-15T08:00:00.000+0000",
    }),
  ).toEqual(["done", closedAtMs]);
  expect(stateOf({ status: status("undefined") })).toEqual([
    undefined,
    undefined,
  ]);
});

test("a priority counts by Jira's own name for it", () => {
  const priorityOf = (priority: unknown) =>
    factsOf({ priority }).observation.priority;
  expect(
    ["Highest", "High", "Medium", "Low", "Lowest", "highest"].map((name) =>
      priorityOf({ name }),
    ),
  ).toEqual([1, 2, 3, 4, 4, 1]);
  expect(priorityOf(null)).toBeNull();
  // A site's own name clears a previously stored rank; missing or blank says nothing.
  expect(priorityOf({ name: "Expedite" })).toBeNull();
  expect(priorityOf({})).toBeUndefined();
  expect(priorityOf({ name: "   " })).toBeUndefined();
  expect("priority" in factsOf({}).observation).toBe(false);
});

test("a priority of a site's own is no none, and its name stays out", () => {
  const gapOf = (priority: unknown) => factsOf({ priority }).priorityGap;
  expect(gapOf({ name: "Zora" })).toBe("unchecked");
  expect(gapOf({ name: "High" })).toBeNull();
  expect(gapOf(null)).toBeNull();
  expect(gapOf({})).toBeUndefined();
});

test("a priority that the configuration maps is kept in its spelling", () => {
  const { priorities } = { priorities: { urgent: ["Blocker"], low: "Zora" } };
  const listed = listedValuesOf({ issue_tracker: { jira: { priorities } } });
  const asked: string[] = [];
  const gapOf = (name: string, known: ListedValues | undefined) =>
    factsOf({ priority: { name } }, (repositoryId) => {
      asked.push(repositoryId);
      return known;
    }).priorityGap;
  expect(gapOf("BLOCKER", listed)).toBe("listed:Blocker");
  expect(gapOf("Quillfeather", listed)).toBe("unlisted");
  // Nobody could say whether it is listed.
  expect(gapOf("Blocker", undefined)).toBe("unchecked");
  expect(gapOf("High", undefined)).toBeNull();
  expect(new Set(asked)).toEqual(new Set([PROJECT.repositoryId]));
});

const link = (
  id: string,
  key: string,
  { type = "Blocks", side = "inwardIssue", category = "new" } = {},
) => ({
  type: { name: type },
  [side]: { id, key, fields: { status: status(category) } },
});

test("only a link that blocks the issue makes a blocker, named by its project", () => {
  const { observation, coverage } = factsOf({
    labels: [],
    issuelinks: [
      link("1", "PROJ-2"),
      link("2", "OTHER-3", { category: "done" }),
      link("3", "ELSE-4"),
      link("4", "ELSE-5", { category: "done" }),
      link("5", "PROJ-6", { side: "outwardIssue" }),
      link("6", "PROJ-7", { type: "Relates" }),
    ],
  });
  const ref = (namespace: string, issueId: string, issueKey: string) => ({
    trackerInstanceId: "jira.example-cloud",
    namespace,
    issueId,
    issueKey,
  });
  expect(observation.blockedBy).toEqual([
    ref("10001", "1", "PROJ-2"),
    // The Hub reads this project itself, and learns there that it is closed.
    ref("10002", "2", "OTHER-3"),
    // It never reads this one, so only the link can say it is closed.
    ref("ELSE", "3", "ELSE-4"),
  ]);
  expect(coverage).toBe("complete");
});

test("a list of links or labels that is missing or not whole is no empty list", () => {
  for (const issuelinks of [
    undefined,
    [link("1", "no key")],
    [{ type: { name: "Blocks" } }],
    [{ type: { name: "Blocks" }, inwardIssue: "PROJ-2" }],
    [{ inwardIssue: { id: "1", key: "PROJ-2" } }],
  ]) {
    const { observation, coverage } = factsOf({ labels: [], issuelinks });
    expect("blockedBy" in observation).toBe(false);
    expect(coverage).toBe("partial");
  }
  const { observation, coverage } = factsOf({
    issuelinks: [],
    labels: ["ready", "x".repeat(65)],
  });
  expect("issueLabels" in observation).toBe(false);
  expect(coverage).toBe("partial");
});

const MINUTE = 60_000;
/** Every moment that a clock in this zone shows as `written`. */
const momentsOf = (written: string, zone: string) =>
  (["earlier", "later"] as const).map(
    (disambiguation) =>
      Temporal.PlainDateTime.from(written.replace(" ", "T")).toZonedDateTime(
        zone,
        { disambiguation },
      ).epochMilliseconds,
  );

for (const [change, zone, time] of [
  ["back an hour", "Europe/Amsterdam", "2026-10-25T01:00:00Z"],
  ["ahead an hour", "Europe/Amsterdam", "2027-03-28T01:00:00Z"],
  ["back an hour", "America/New_York", "2026-11-01T06:00:00Z"],
  ["back half an hour", "Australia/Lord_Howe", "2027-04-03T15:00:00Z"],
] as const)
  test(`where clocks in ${zone} go ${change}, a search begins at or before its moment, however Jira reads it`, () => {
    const changeMs = at(time);
    for (let minute = -240; minute <= 240; minute += 1) {
      const sinceMs = changeMs + minute * MINUTE + 30_000;
      const written = jiraSearchTime(sinceMs, zone);
      expect(written).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
      for (const readMs of momentsOf(written, zone)) {
        expect(readMs).toBeLessThanOrEqual(sinceMs);
        expect(sinceMs - readMs).toBeLessThan(121 * MINUTE);
      }
    }
  });

test("away from a clock change a search begins in the minute of its moment", () => {
  expect(jiraSearchTime(at("2026-12-16T10:00:59Z"), "Asia/Tokyo")).toBe(
    "2026-12-16 19:00",
  );
  expect(jiraSearchTime(at("2026-07-01T10:00:00Z"), "America/New_York")).toBe(
    "2026-07-01 06:00",
  );
});

const inProject = (id: string, key: string) => ({
  id: "20042",
  fields: { project: { id, key } },
});
const VISIBLE = { id: "10001", key: "PROJ" };
for (const [what, issue, project, expected] of [
  [
    "names it and the project's key",
    inProject("10001", "PROJ"),
    undefined,
    { teamKey: "PROJ", itemId: "20042" },
  ],
  [
    "names the new key after a rename",
    inProject("10001", "New"),
    undefined,
    { teamKey: "NEW", itemId: "20042" },
  ],
  [
    "says there is none when the project is visible",
    undefined,
    VISIBLE,
    { teamKey: "PROJ" },
  ],
  [
    "reports elsewhere when it moved to another project",
    inProject("10002", "OTHER"),
    VISIBLE,
    { teamKey: "PROJ", itemId: "20042", elsewhere: "10002" },
  ],
  [
    "says nothing when Jira hides the project too",
    undefined,
    undefined,
    undefined,
  ],
  [
    "says nothing when the answer names no project",
    { id: "20042" },
    VISIBLE,
    undefined,
  ],
] as const)
  test(`the number of an issue: Jira ${what}`, async () => {
    const answers = new Map<string, object | undefined>([
      ["/rest/api/3/issue/PROJ-42", issue],
      ["/rest/api/3/project/10001", project],
    ]);
    const reader = createJiraReader({
      ...CONTEXT,
      key: TRACKER,
      governed: createHarness(),
      siteRead: () => () => undefined,
      requestId: randomUUID,
      scope: {
        async check() {
          return { kind: "served", authorityGeneration: 1 };
        },
      },
      async transport({ path }) {
        const data = answers.get(path);
        return data
          ? { kind: "success", value: { data } }
          : { kind: "refused", code: "access-missing" };
      },
    });
    const { signal } = new AbortController();
    expect(await reader.issueNumbered("10001", 42, signal)).toEqual(expected);
    expect(await reader.issueNumbered("10003", 42, signal)).toBeUndefined();
  });

test("single issue reads are isolated, and a fault checks the site", async () => {
  const seen: { path: string; isolated: boolean | undefined }[] = [];
  let profileFails = false;
  const harness = createHarness();
  const reader = createJiraReader({
    ...CONTEXT,
    key: TRACKER,
    governed: harness,
    siteRead: () => () => undefined,
    requestId: randomUUID,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 };
      },
    },
    async transport({ path, isolated }) {
      seen.push({ path, isolated });
      if (path === "/rest/api/3/myself")
        return profileFails
          ? { kind: "remote-failure", cause: "server-fault", exhausted: true }
          : {
              kind: "success",
              value: { data: { timeZone: "UTC" } },
            };
      return {
        kind: "remote-failure",
        cause: "server-fault",
        exhausted: !isolated,
      };
    },
  });
  const target = {
    partition: "tracker:jira.example-cloud",
    target: JSON.stringify(["10001", "20001"]),
  };
  const { signal } = new AbortController();
  // A single-issue fault triggers a non-isolated site check; a healthy site stays closed.
  const first = await reader.read(target, signal, "poll");
  expect(first).toMatchObject({ ok: false, failure: { code: "server-fault" } });
  expect(seen).toEqual([
    { path: "/rest/api/3/issue/20001", isolated: true },
    { path: "/rest/api/3/myself", isolated: undefined },
  ]);

  // When the site check also fails, it opens the breaker and returns breaker-open immediately.
  profileFails = true;
  const second = await reader.read(target, signal, "poll");
  expect(second).toMatchObject({
    ok: false,
    failure: { code: "breaker-open" },
  });
});

test("issue reads and numbered lookups do not fall back to the project across a binding change", async () => {
  let generation = 1;
  let projectReads = 0;
  const reader = createJiraReader({
    ...CONTEXT,
    key: TRACKER,
    governed: createHarness(),
    siteRead: () => () => undefined,
    requestId: randomUUID,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: generation };
      },
    },
    async transport({ path }) {
      if (path === "/rest/api/3/project/10001") {
        projectReads += 1;
        return {
          kind: "success",
          value: { data: { id: "10001", key: "PROJ" } },
        };
      }
      generation += 1;
      return { kind: "refused", code: "access-missing" };
    },
  });
  const { signal } = new AbortController();
  const result = await reader.read(
    {
      partition: "tracker:jira.example-cloud",
      target: JSON.stringify(["10001", "20042"]),
    },
    signal,
    "poll",
  );
  expect(result).toMatchObject({
    ok: false,
    failure: { code: "outside-scope" },
  });
  expect(await reader.issueNumbered("10001", 42, signal)).toBeUndefined();
  expect(projectReads).toBe(0);
});

test("a credential refusal on an issue read never queries the project or reports absent", async () => {
  const asked: string[] = [];
  const reader = createJiraReader({
    ...CONTEXT,
    key: TRACKER,
    governed: createHarness(),
    siteRead: () => () => undefined,
    requestId: randomUUID,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 };
      },
    },
    async transport({ path }) {
      asked.push(path);
      return path === "/rest/api/3/project/10001"
        ? { kind: "success", value: { data: { id: "10001", key: "PROJ" } } }
        : { kind: "refused", code: "access-missing", credentialRefused: true };
    },
  });
  const { signal } = new AbortController();
  const read = await reader.read(
    {
      partition: "tracker:jira.example-cloud",
      target: JSON.stringify(["10001", "20042"]),
    },
    signal,
  );
  expect(read.ok).toBe(false);
  if (!read.ok) {
    expect(read.failure.code).toBe("access-missing");
    expect(read.failure.credentialRefused).toBe(true);
  }
  expect(await reader.issueNumbered("10001", 42, signal)).toBeUndefined();
  expect(asked).toEqual([
    "/rest/api/3/issue/20042",
    "/rest/api/3/issue/PROJ-42",
  ]);
});

test("issueNumbered asks only the exact key, reports elsewhere, and projectKey reads live key", async () => {
  type Ans =
    | { readonly ok: object }
    | { readonly code: "access-missing"; readonly credentialRefused?: true };
  const openReader = (answers: ReadonlyMap<string, Ans>, asked: string[]) =>
    createJiraReader({
      ...CONTEXT,
      key: TRACKER,
      governed: createHarness(),
      siteRead: () => () => undefined,
      requestId: randomUUID,
      scope: {
        async check() {
          return { kind: "served", authorityGeneration: 1 };
        },
      },
      async transport({ path }) {
        asked.push(path);
        const a = answers.get(path);
        if (a && "ok" in a) return { kind: "success", value: { data: a.ok } };
        return {
          kind: "refused",
          code: "access-missing",
          ...(a?.credentialRefused ? { credentialRefused: true } : {}),
        };
      },
    });
  const { signal } = new AbortController();
  const LIVE = [
    "/rest/api/3/project/10001",
    { ok: { id: "10001", key: "NEW" } },
  ] as const;
  const NEW_42 = [
    "/rest/api/3/issue/NEW-42",
    { ok: inProject("10001", "NEW") },
  ] as const;
  const EXACT = "/rest/api/3/issue/PROJ-42";
  for (const { answers, prefix = "PROJ", expected, requests } of [
    {
      answers: [NEW_42],
      prefix: "NEW",
      expected: { teamKey: "NEW", itemId: "20042" },
      requests: ["/rest/api/3/issue/NEW-42"],
    },
    {
      answers: [[EXACT, { ok: inProject("10001", "NEW") }]],
      expected: { teamKey: "NEW", itemId: "20042" },
      requests: [EXACT],
    },
    {
      answers: [LIVE, NEW_42],
      expected: { teamKey: "NEW" },
      requests: [EXACT, LIVE[0]],
    },
    {
      answers: [[EXACT, { ok: inProject("10002", "OTHER") }], LIVE, NEW_42],
      expected: { teamKey: "NEW", itemId: "20042", elsewhere: "10002" },
      requests: [EXACT, LIVE[0]],
    },
    {
      answers: [
        [EXACT, { code: "access-missing", credentialRefused: true }],
        LIVE,
        NEW_42,
      ],
      expected: undefined,
      requests: [EXACT],
    },
  ] as const) {
    const asked: string[] = [];
    const reader = openReader(new Map<string, Ans>(answers), asked);
    expect(await reader.issueNumbered("10001", 42, signal, prefix)).toEqual(
      expected,
    );
    expect(asked).toEqual([...requests]);
  }
  const askedKey: string[] = [];
  const reader = openReader(new Map<string, Ans>([LIVE]), askedKey);
  expect(await reader.projectKey?.("10001", signal)).toBe("NEW");
  expect(askedKey).toEqual([LIVE[0]]);
});

test("a merge waits a few seconds at most for the key of a project, and takes no other project's", async () => {
  const sent: { singleAttempt: boolean | undefined; leftMs: number }[] = [];
  let id = "10001";
  const reader = createJiraReader({
    ...CONTEXT,
    key: TRACKER,
    governed: createHarness(),
    siteRead: () => () => undefined,
    requestId: randomUUID,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 };
      },
    },
    async transport({ singleAttempt, deadline }) {
      sent.push({ singleAttempt, leftMs: deadline.remainingMs() });
      return { kind: "success", value: { data: { id, key: "NEW" } } };
    },
  });
  const { signal } = new AbortController();
  expect(await reader.projectKey?.("10001", signal)).toBe("NEW");
  expect(sent).toEqual([{ singleAttempt: true, leftMs: 4_000 }]);
  id = "10002";
  expect(await reader.projectKey?.("10001", signal)).toBeUndefined();
});

test("openIssues leaves out what the answer does not say and supplies the project repository", async () => {
  const reader = createJiraReader({
    ...CONTEXT,
    key: TRACKER,
    governed: createHarness(),
    siteRead: () => () => undefined,
    requestId: randomUUID,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 };
      },
    },
    async transport() {
      return {
        kind: "success",
        value: {
          data: {
            isLast: true,
            issues: [
              {
                id: "20001",
                fields: {
                  project: { id: "10001" },
                  status: status("new"),
                  updated: UPDATED,
                },
              },
            ],
          },
        },
      };
    },
  });
  const page = await reader.openIssues("10001", null);
  expect(page.ok).toBe(true);
  if (page.ok) {
    expect(page.value.issues).toEqual([
      {
        itemId: "20001",
        updatedAtMs: at(UPDATED),
        state: status("new").name,
        workflowState: "queued",
        parentIssueId: null,
        closed: false,
        expectedRepositoryId: PROJECT.repositoryId,
      },
    ]);
  }
});
