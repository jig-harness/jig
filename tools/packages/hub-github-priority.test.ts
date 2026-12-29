import { expect, test } from "bun:test";
import { createIssueLister } from "../../packages/hub/src/intake/index.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import {
  FORGE,
  ISSUE_PARTITION,
  OWNER_ID,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import {
  baseAnswer,
  issueData,
  list,
  openReads,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";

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

/** What GitHub says of a configuration it can't show. */
const noPolicy = (type: "NOT_FOUND" | "FORBIDDEN") =>
  success(
    {
      repository: {
        databaseId: REPO_ID,
        nameWithOwner: "example-owner/sample",
        owner: { databaseId: OWNER_ID },
        priorityPolicy: null,
        issue: issueData({ issueFieldValues: list([]) }),
      },
    },
    [{ type, path: ["repository", "priorityPolicy"] }],
  );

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

test("a read tells a priority without a rank from none, and from one it could not see", async () => {
  using reads = await openReads();
  const gap = async (reply: ReturnType<typeof answer>) => {
    reads.answer("JigIssue", () => reply);
    const found = await reads.github.read(TARGET, AbortSignal.timeout(5_000));
    return found.ok && found.value.kind === "found"
      ? [found.value.priorityGap, JSON.stringify(found.value)]
      : undefined;
  };
  const named = (value: string) => list([field("Priority", value)]);
  for (const values of [named("High"), list([])])
    expect((await gap(answer("issue", values, NATIVE)))?.[0]).toBeNull();
  const unlisted = await gap(answer("issue", named("Zora"), NATIVE));
  expect(unlisted?.[0]).toBe("unlisted");
  expect(unlisted?.[1]).not.toContain("Zora");
  // GitHub did not show the field, or its name could not be read.
  for (const reply of [
    answer("issue", null, NATIVE),
    answer("issue", null, NATIVE, true),
    answer("issue", list([], "extra-values"), NATIVE),
    noPolicy("FORBIDDEN"),
    answer("issue", named("High"), "issue_tracker: {"),
    answer(
      "issue",
      named("High"),
      "issue_tracker: { facets: { priority: { store: field } } }",
    ),
  ])
    expect((await gap(reply))?.[0]).toBe("unread");
  // The configuration was read, and the priority isn't kept in a field.
  for (const policy of [
    "issue_tracker: {}",
    "issue_tracker: { facets: { priority: { store: label } } }",
  ])
    expect((await gap(answer("issue", named("High"), policy)))?.[0]).toBe(
      "no-field",
    );
  // So a field that GitHub refuses to show hides nothing there.
  expect(
    (await gap(answer("issue", null, "issue_tracker: {}", true)))?.[0],
  ).toBe("no-field");
  expect((await gap(noPolicy("NOT_FOUND")))?.[0]).toBe("no-field");
});

test("a listing leaves standing what the base's configuration said", async () => {
  using reads = await openReads();
  const text =
    "{issue_tracker: {labels: {epic: initiative}}, work_batch: {sizes: [m]}}";
  reads.answer("JigBase", () =>
    baseAnswer(undefined, { isTruncated: false, text }),
  );
  reads.answer("JigOpenIssues", () => answer("issues", list([]), text));
  const known = () => reads.github.knownPolicy?.(REPOSITORY);
  expect(known()).toBeUndefined();
  expect((await reads.github.base(REPOSITORY)).ok).toBe(true);
  await reads.github.openIssues(NAMESPACE, null);
  expect(known()?.pickupMarks.epic).toBe("initiative");
  expect([...(known()?.listed.size.keys() ?? [])]).toEqual(["m"]);
});

test("of two overlapping reads of a base the one that began later is kept", async () => {
  const clock = { ms: 1_800_000_000_000 };
  using reads = await openReads({ nowMs: () => clock.ms });
  const sized = (size: string) =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: `{work_batch: {sizes: [${size}]}}`,
    });
  const slow = Promise.withResolvers<ReturnType<typeof sized>>();
  const known = () => [
    ...(reads.github.knownPolicy?.(REPOSITORY)?.listed.size.keys() ?? []),
  ];
  reads.answer("JigBase", () => slow.promise);
  const first = reads.github.base(REPOSITORY);
  while (reads.requests.length === 0) await Bun.sleep(1);
  clock.ms += 1_000;
  reads.answer("JigBase", () => sized("newer"));
  expect((await reads.github.base(REPOSITORY)).ok).toBe(true);
  expect(known()).toEqual(["newer"]);
  slow.resolve(sized("older"));
  expect((await first).ok).toBe(true);
  expect(known()).toEqual(["newer"]);
  // One that begins after both is kept again.
  clock.ms += 1_000;
  reads.answer("JigBase", () => sized("newest"));
  expect((await reads.github.base(REPOSITORY)).ok).toBe(true);
  expect(known()).toEqual(["newest"]);
});
