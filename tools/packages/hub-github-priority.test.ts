import { expect, test } from "bun:test";
import { createIssueLister } from "../../packages/hub/src/intake/index.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import {
  FORGE,
  ISSUE_PARTITION,
  OWNER_ID,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import { issueData, list, openReads, success } from "./hub-read-fixture.ts";

const NAMESPACE = String(REPO_ID);
const TARGET = {
  partition: ISSUE_PARTITION,
  target: issueTarget(NAMESPACE, "12"),
};
const NATIVE = "issue_tracker: { facets: { priority: { store: native } } }";
const CUSTOM =
  "issue_tracker: { facets: { priority: { store: field, field: Severity, values: { urgent: [P0, Critical] } } } }";
const field = (name: string, value: string) => ({
  field: { name },
  name: value,
});

function answer(
  key: "issue" | "issues",
  values: unknown,
  text?: string,
  denied = false,
) {
  const issue = issueData({ issueFieldValues: values });
  const errors = denied
    ? [
        {
          type: "FORBIDDEN",
          path:
            key === "issue"
              ? ["repository", "issue", "issueFieldValues"]
              : ["repository", "issues", "nodes", 0, "issueFieldValues"],
        },
      ]
    : undefined;
  return success(
    {
      repository: {
        databaseId: REPO_ID,
        nameWithOwner: "example-owner/sample",
        owner: { databaseId: OWNER_ID },
        ...(text === undefined
          ? {}
          : { priorityPolicy: { text, isTruncated: false } }),
        [key]: key === "issue" ? issue : list([issue]),
      },
    },
    errors,
  );
}

test.each([
  ["Urgent", 1],
  ["High", 2],
  ["Medium", 3],
  ["Low", 4],
] as const)(
  "reads native %s priority in the existing issue query",
  async (name, priority) => {
    using reads = await openReads({ capacity: 1 });
    reads.answer("JigIssue", () =>
      answer("issue", list([field("Priority", name)]), NATIVE),
    );
    await reads.refresher.refresh(TARGET);
    expect(
      reads.storage.sourceItem(TARGET.partition, TARGET.target)?.priority,
    ).toBe(priority);
    expect(reads.requests.map(({ operation }) => operation)).toEqual([
      "JigIssue",
    ]);
    expect(reads.requests[0]?.query).toContain("issueFieldValues(first: 25)");
    expect(reads.requests[0]?.variables.policy).toBe("HEAD:.config/jig.yaml");
  },
);

test("uses the configured field and options and clears priority when it is inaccessible", async () => {
  using reads = await openReads();
  reads.answer("JigIssue", () =>
    answer(
      "issue",
      list([field("Priority", "Low"), field("Severity", "Critical")]),
      CUSTOM,
    ),
  );
  await reads.refresher.refresh(TARGET);
  expect(
    reads.storage.sourceItem(TARGET.partition, TARGET.target)?.priority,
  ).toBe(1);
  reads.answer("JigIssue", () => answer("issue", null, CUSTOM, true));
  await reads.refresher.refresh(TARGET);
  expect(
    reads.storage.sourceItem(TARGET.partition, TARGET.target),
  ).toMatchObject({
    priority: null,
    state: "open",
    title: "Sample issue",
  });
});

test("the budgeted open-issue scan backfills, changes and clears priority at the same source timestamp", async () => {
  using reads = await openReads({ capacity: 8 });
  reads.answer("JigIssue", () => answer("issue", undefined));
  await reads.refresher.refresh(TARGET);
  const stored = () =>
    reads.storage.sourceItem(TARGET.partition, TARGET.target);
  expect(stored()?.presence.priority).toBe("absent");
  const lister = createIssueLister({
    forgeId: FORGE,
    reader: reads.github,
    storage: reads.storage,
    refresher: reads.refresher,
    nowMs: () => reads.clock.wallMs(),
    onDefect: (defect) => reads.defects.push(defect),
  });
  const signal = new AbortController().signal;
  for (const [value, priority] of [
    ["High", 2],
    ["Urgent", 1],
    [null, null],
  ] as const) {
    const values = list(value === null ? [] : [field("Priority", value)]);
    reads.answer("JigOpenIssues", () => answer("issues", values, NATIVE));
    reads.answer("JigIssue", () => answer("issue", values, NATIVE));
    expect((await lister.list(NAMESPACE, signal)).read).toBe(1);
    expect(stored()?.priority).toBe(priority);
  }
  reads.answer("JigOpenIssues", () => answer("issues", null, NATIVE, true));
  expect(await lister.list(NAMESPACE, signal)).toEqual({
    read: 0,
    holdUntilAtMs: null,
  });
  expect(reads.requests.map(({ operation }) => operation)).toEqual([
    "JigIssue",
    "JigOpenIssues",
    "JigIssue",
    "JigOpenIssues",
    "JigIssue",
    "JigOpenIssues",
    "JigIssue",
    "JigOpenIssues",
  ]);
});

test("a numeric configured option can be ranked on a partial field page", async () => {
  using reads = await openReads();
  const policy =
    "issue_tracker: { facets: { priority: { store: field, field: Severity, values: { urgent: 1 } } } }";
  reads.answer("JigIssue", () =>
    answer(
      "issue",
      list([{ field: { name: "Severity" }, value: 1 }], "extra-values"),
      policy,
    ),
  );
  await reads.refresher.refresh(TARGET);
  expect(
    reads.storage.sourceItem(TARGET.partition, TARGET.target)?.priority,
  ).toBe(1);
  reads.answer("JigIssue", () =>
    answer("issue", list([], "extra-values"), policy),
  );
  await reads.refresher.refresh(TARGET);
  expect(
    reads.storage.sourceItem(TARGET.partition, TARGET.target)?.priority,
  ).toBe(1);
});
