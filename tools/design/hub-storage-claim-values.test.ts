// A label and a native type are free text, and the row of a claim outlives
// them. So the claim keeps a value only if the configuration of the item's
// repository lists it, and says of the others that there was one.
import { expect, test } from "bun:test";
import {
  enrolledFixture,
  LISTING,
  rows,
  rulesOf,
} from "./hub-claim-facts-fixture.ts";
import { TOOL_IDS } from "../../packages/harness/src/tools.ts";
import {
  ALPHA,
  type Delivery,
  digest,
  helpersOf,
  startedHub,
} from "./hub-measurement-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { onPostgres } from "./hub-storage-fixture.ts";
import type { issueRead } from "./hub-storage-read-fixture.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import { strict as assert } from "node:assert";
import type { TrustedReadCommit } from "../../packages/hub/src/storage/index.ts";

const NAME = "Zora Quillfeather";
const NOT_LISTED = { listed: false };
const NOT_KNOWN = { listed: null };
const LEFT_OUT = "Left out";
const JIRA = { issue_tracker: { jira: { priorities: { urgent: "Blocker" } } } };
const NATIVE = { facets: { priority: { store: "native" } } };

type Facts = Parameters<typeof issueRead>[0];
interface Case {
  readonly name: string;
  readonly config?: object;
  readonly issue: Facts;
  readonly rest?: Partial<TrustedReadCommit>;
  readonly kept: object;
}
const none = { type: null, size: null, areas: [], priority: null };
const byName = {
  issueLabels: ["type", "size", "area", "priority"].map(
    (field) => `${field}:${NAME}`,
  ),
};
const CASES: readonly Case[] = [
  {
    name: "a listed value stays, in the configuration's spelling",
    config: {
      issue_tracker: { ...NATIVE, types: { bug: ["type:bug"] } },
      review: { taxonomy: { sizes: ["Small"] } },
      do_item: { agents: { codearea_areas: { "area:hub": "hub" } } },
    },
    issue: { issueLabels: ["size/SMALL", "Area:Hub"], priority: 2 },
    rest: { issueType: "Bug" },
    kept: { type: "bug", size: "Small", areas: ["hub"], priority: 2 },
  },
  {
    name: "a listed value stays beside others, which are not told apart",
    config: {
      issue_tracker: { types: { bug: ["bug"] } },
      do_item: { agents: { codearea_areas: { "area:hub": "hub" } } },
    },
    issue: {
      issueLabels: [`area:${NAME}`, "area:hub", `area:${NAME} 2`, "type:bug"],
      priority: null,
    },
    rest: { issueType: null },
    kept: { ...none, type: "bug", areas: ["hub", NOT_LISTED] },
  },
  {
    name: "a repository that lists nothing",
    config: {},
    issue: byName,
    rest: { issueType: NAME },
    kept: {
      type: NOT_LISTED,
      size: NOT_LISTED,
      areas: [NOT_LISTED],
      priority: NOT_LISTED,
    },
  },
  {
    name: "a configuration that is not known",
    issue: byName,
    rest: { issueType: NAME },
    kept: {
      type: NOT_KNOWN,
      size: NOT_KNOWN,
      areas: [NOT_KNOWN],
      priority: NOT_KNOWN,
    },
  },
  {
    name: "a rank stays where the configuration lists no priority",
    config: { issue_tracker: { facets: { type: { store: "native" } } } },
    issue: { issueLabels: [`priority:${NAME}`], priority: 2 },
    rest: { issueType: null },
    kept: { ...none, priority: 2 },
  },
  {
    name: "a rank stays where the configuration is not known",
    issue: { issueLabels: [], priority: 4 },
    rest: { issueType: null },
    kept: { ...none, priority: 4 },
  },
  {
    name: "a priority of a site's own that the configuration listed at the read",
    config: JIRA,
    issue: { issueLabels: [], priority: null },
    rest: { issueType: null, priorityGap: "listed:Blocker" },
    kept: { ...none, priority: "Blocker" },
  },
  {
    name: "a priority that the configuration listed at the read and no longer",
    config: { issue_tracker: NATIVE },
    issue: { issueLabels: [], priority: null },
    rest: { issueType: null, priorityGap: `listed:${LEFT_OUT}` },
    kept: { ...none, priority: NOT_LISTED },
  },
  {
    name: "a priority that no configuration could be asked about at the read",
    config: JIRA,
    issue: { issueLabels: [], priority: null },
    rest: { issueType: null, priorityGap: "unchecked" },
    kept: { ...none, priority: NOT_KNOWN },
  },
  {
    name: "a native priority that has no rank is no none",
    config: { issue_tracker: NATIVE },
    issue: { issueLabels: [], priority: null },
    rest: { issueType: null, priorityGap: "unlisted" },
    kept: { ...none, priority: NOT_LISTED },
  },
  {
    name: "a repository without a priority field leaves the word to a label",
    config: {
      issue_tracker: { github: { priority_labels: { high: "priority: P1" } } },
    },
    issue: { issueLabels: ["priority:p1"], priority: null },
    rest: { issueType: null, priorityGap: "no-field" },
    kept: { ...none, priority: "P1" },
  },
  {
    name: "a repository without a priority field, and no label",
    config: {},
    issue: { issueLabels: ["ready"], priority: null },
    rest: { issueType: null, priorityGap: "no-field" },
    kept: none,
  },
  {
    name: "a repository without a priority field, and labels that nobody read",
    config: {},
    issue: { priority: null },
    rest: { issueType: null, priorityGap: "no-field" },
    kept: {},
  },
  {
    name: "no label stands in for a native field that could not be read",
    config: {
      issue_tracker: { ...NATIVE, types: { bug: ["bug"] } },
    },
    issue: { issueLabels: ["priority:low", "type:bug"], priority: null },
    rest: { issueTypeUnread: true, priorityGap: "unread" },
    kept: { size: null, areas: [] },
  },
  {
    name: "a rank of an earlier read says nothing once the field can't be read",
    config: { issue_tracker: NATIVE },
    issue: { issueLabels: [], priority: 2 },
    rest: { issueType: null, priorityGap: "unread" },
    kept: { type: null, size: null, areas: [] },
  },
  {
    name: "a priority field that nobody read, and no label",
    config: { issue_tracker: NATIVE },
    issue: { issueLabels: [], priority: null },
    rest: { issueType: null, priorityGap: "unread" },
    kept: { type: null, size: null, areas: [] },
  },
  {
    name: "none of all of them",
    config: { issue_tracker: NATIVE },
    issue: { issueLabels: ["other"], priority: null },
    rest: { issueType: null },
    kept: none,
  },
  { name: "nobody read any of them", config: {}, issue: {}, kept: {} },
  {
    name: "a native type that the read could not see",
    config: {},
    issue: { issueLabels: [] },
    rest: { issueTypeUnread: true },
    kept: { size: null, areas: [] },
  },
];

const work: Delivery = {
  ...ALPHA,
  workId: "issue:tracker:team:12",
  issue: { ...ALPHA.issue, target: '["team","12"]' },
  leaseId: "c".repeat(32),
};

/** One Hub that claims one issue, and what its row and its log say of it. */
async function claimedWith(
  { config, issue, rest }: Case,
  damage?: (f: Fixture) => void,
) {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const { claimWork } = hub;
  const rules = config && rulesOf(config);
  Object.assign(hub, {
    claimWork: (request: Parameters<typeof claimWork>[0]) =>
      claimWork(request, undefined, rules),
  });
  const claiming = helpersOf(hub, m.clock);
  await claiming.readIssue(work, { itemId: "12", ...issue }, rest);
  damage?.(f);
  // It expects the grant, which none of these facts can refuse.
  await claiming.startAttempt(work, 1, [work.issue]);
  const [row] = rows(f, "claim-facts").filter(
    ({ entity }) => entity === work.workId,
  );
  return {
    row,
    images: await imagesOf(f, hub.fence, "work", ["claim-facts", work.workId]),
  };
}

/** Every image in the recovery log of the rows that hold these words. */
async function imagesOf(
  f: Fixture,
  fence: RecoveryFence,
  partition: string,
  words: readonly string[],
) {
  const tail = await f.anchor.readTail({
    ...fence,
    partition,
    localHead: EMPTY_RECOVERY_CHECKPOINT,
  });
  assert(tail.ok, "expected the whole log");
  const decoder = new TextDecoder();
  return tail.value.entries
    .map(({ payload }) => decoder.decode(payload))
    .flatMap((text) => JSON.parse(text) as unknown[])
    .map((change) => JSON.stringify(change))
    .filter((change) => words.every((word) => change.includes(word)));
}

test.each(CASES)("$name", async (each) => {
  const { row, images } = await claimedWith(each);
  expect(row?.body).toEqual({ version: 1, ...each.kept });
  // The indexes of the table hold its own columns and nothing else.
  expect(JSON.stringify(row)).not.toContain(NAME);
  expect(images).toHaveLength(1);
  expect(images.join()).not.toContain(NAME);
});

test.each([
  ["0", 0],
  ["4", 4],
  ["5", NOT_LISTED],
  ["-1", NOT_LISTED],
  ["1.5", NOT_LISTED],
  [`'${NAME}'`, NOT_LISTED],
])(
  "a stored rank of %s is kept only on the scale from 0 to 4",
  async (stored, priority) => {
    const { row, images } = await claimedWith(
      {
        name: "",
        config: { issue_tracker: NATIVE },
        issue: { issueLabels: [], priority: 2 },
        rest: { issueType: null },
        kept: {},
      },
      (f) => {
        // Neither database takes such a rank as long as its table is whole.
        if (onPostgres) {
          f.db.run(
            "ALTER TABLE source_item DROP CONSTRAINT source_item_priority_check",
          );
          if (!/^-?\d+$/.test(stored))
            f.db.run(
              `ALTER TABLE source_item ALTER COLUMN priority TYPE ${stored.startsWith("'") ? "text" : "double precision"}`,
            );
        } else f.db.run("PRAGMA ignore_check_constraints=ON");
        f.db.run(
          `UPDATE source_item SET priority=${stored} WHERE item='["team","12"]'`,
        );
      },
    );
    expect(row?.body).toEqual({ version: 1, ...none, priority });
    expect(images.join()).not.toContain(NAME);
  },
);

/** A name in the only form that a hello lets through. */
const SAID_NAME = "zora-quillfeather";
const everyTool = Object.fromEntries(TOOL_IDS.map((id) => [id, digest("3")]));
interface Hello {
  readonly name: string;
  readonly platform: string;
  readonly plugins: Readonly<Record<string, string>>;
  readonly kept: object;
}
const HELLOS: readonly Hello[] = [
  {
    name: "a person's name as platform and as tool",
    platform: SAID_NAME,
    plugins: { [SAID_NAME]: digest("1"), codex: digest("2") },
    kept: { platform: "other", plugins: { codex: digest("2"), other: true } },
  },
  {
    name: "several unknown tools, one of them a word that every object has",
    platform: "darwin-arm64",
    plugins: { [SAID_NAME]: digest("1"), constructor: digest("2") },
    kept: { platform: "darwin-arm64", plugins: { other: true } },
  },
  {
    name: "every tool that Jig starts",
    platform: "linux-arm64",
    plugins: everyTool,
    kept: { platform: "linux-arm64", plugins: everyTool },
  },
];
test.each(HELLOS)(
  "the packages of a hello keep $name",
  async ({ platform, plugins, kept }) => {
    using f = enrolledFixture();
    const { hub } = await startedHub(f);
    using _hub = hub;
    const said = { dispatcher: digest("4"), harness: digest("5") };
    expect(
      await hub.advanceIncarnation(runner.hostId, runner.boot, undefined, {
        ...said,
        platform,
        plugins,
      }),
    ).toMatchObject({ ok: true });
    const found = rows(f, "host-packages");
    expect(found.map(({ body }) => body)).toEqual([
      { version: 1, packages: { ...said, ...kept } },
    ]);
    const images = await imagesOf(f, hub.fence, "directory", ["host-packages"]);
    expect(images).toHaveLength(1);
    for (const text of [JSON.stringify(found), images.join()])
      expect(text).not.toContain(SAID_NAME);
  },
);

test.each([
  {
    name: "none where its labels state none",
    labels: ["unrelated", "size:m", "area:hub"],
    kept: { type: null, size: "m", areas: ["hub"], priority: null },
  },
  {
    name: "what its labels state",
    labels: ["type:bug", "priority:p1"],
    kept: { type: "bug", size: null, areas: [], priority: "p1" },
  },
  { name: "nothing where nobody read its labels", labels: undefined, kept: {} },
])(
  "a claim on a pull request, which has no native fields, keeps $name",
  async ({ labels, kept }) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using hub = m.hub;
    const { claimWork } = hub;
    Object.assign(hub, {
      claimWork: (request: Parameters<typeof claimWork>[0]) =>
        claimWork(request, undefined, rulesOf(LISTING)),
    });
    const claiming = helpersOf(hub, m.clock);
    const pull = { ...work, workId: "pull:forge:repository:7" };
    await claiming.readPull(pull, labels && { pullLabels: [...labels] });
    await claiming.startAttempt(pull, 1, [pull.pull]);
    const row = rows(f, "claim-facts").find(
      ({ entity }) => entity === pull.workId,
    );
    expect(row?.body).toEqual({ version: 1, ...kept });
  },
);
