// Scope: what a listing of a Jira project makes the Hub read again, on SQLite
// and PostgreSQL. An issue's own time does not move when an issue that blocks
// it closes or when its project gets another key, so the listing has to show
// both, and an issue that did not change has to cost no read of its own.
import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  readSourceSecrets,
  readSources,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  blockedBy,
  JIRA_PARTITION,
  JIRA_TOKEN,
  jiraConfig,
  jiraIssue,
  PROJECT_ID,
  startStandInJira,
  status,
} from "../packages/hub-jira-fixture.ts";
import { REPO } from "../packages/hub-linear-fixture.ts";
import { withoutRegistry } from "../packages/hub-sources-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import { initial, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

// A busy machine takes longer to answer over the loopback.
setDefaultTimeout(120_000);

const NOW_MS = 1_760_000_000_000;
const MINUTE = 60_000;
/** Older than what each sweep takes because it changed in the last day. */
const LONG_AGO = NOW_MS - 3 * 24 * 60 * MINUTE;
const OUTSIDE = blockedBy("30001", "OUT-1");
type Fields = NonNullable<Parameters<typeof jiraIssue>[2]>;

/** A Hub that reads one Jira project with these issues, after the first pass. */
async function openListing(...issues: readonly Fields[]) {
  const stack = new AsyncDisposableStack();
  const f = stack.use(recoveryFixture());
  const jira = stack.use(startStandInJira({ pageSize: 100 }));
  const clock = createScriptedClock({ wallMs: NOW_MS });
  jira.state.nowMs = clock.wallMs;
  const tokenFile = join(f.dir, "jira-token");
  writeFileSync(tokenFile, `${JIRA_TOKEN}\n`, { mode: 0o600 });
  const { github } = withoutRegistry(f.dir);
  const config = readSources({ github, jira: jiraConfig(tokenFile) });
  const { hub } = stack.use(await startOutbound(f, clock));
  await hub.addPartition(JIRA_PARTITION);
  const intake = connectSources({
    config,
    secrets: readSourceSecrets(config),
    instanceId: initial.instanceId,
    storage: hub,
    clock,
    async fetch(url, init) {
      const { hostname, pathname, search } = new URL(url);
      return hostname === "api.atlassian.com"
        ? await fetch(new URL(pathname + search, jira.url), init)
        : new Response("{}", { status: 404 });
    },
    onDefect: () => undefined,
  });
  await intake.bindings.bind(PROJECT_ID, "operator", REPO);
  jira.put(
    ...issues.map((fields, index) => jiraIssue(index + 1, LONG_AGO, fields)),
  );
  stack.use(intake.start());

  const itemOf = (number: number) =>
    hub.sourceItem(
      JIRA_PARTITION,
      issueTarget(PROJECT_ID, String(20_000 + number)),
    );
  const checkedAt = () =>
    hub.linearListingProgress(JIRA_PARTITION, PROJECT_ID).changes?.throughMs ??
    0;
  async function until(what: string, check: () => boolean) {
    for (let second = 0; !check(); second += 1) {
      if (second > 12 * 60) throw new Error(`no ${what} in twelve minutes`);
      await clock.advance(1_000);
      // The stand-in answers over the loopback, in real time.
      await Bun.sleep(1);
    }
  }
  /** Two whole listings: the second begins after the first one ended. Answers
   * with the issues that were read by themselves. */
  async function listings(): Promise<readonly string[]> {
    const from = jira.requests.length;
    for (let round = 0; round < 2; round += 1) {
      const before = checkedAt();
      await until("listing", () => checkedAt() > before);
    }
    return jira.requests.slice(from).flatMap(({ item }) => item || []);
  }
  await until("first read", () =>
    issues.every((_, index) => itemOf(index + 1) !== undefined),
  );
  await listings();
  return {
    itemOf,
    listings,
    change: (
      number: number,
      fields: Fields,
      rest?: Parameters<typeof jiraIssue>[3],
    ) => jira.put(jiraIssue(number, LONG_AGO, fields, rest)),
    blockers: () =>
      f.db
        .query("SELECT peer FROM item_edge WHERE relation='blocked-by'")
        .values()
        .flat(),
    faults: jira.faults,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

test("an issue whose blocker closes in a project that the Hub does not serve is read again, once", async () => {
  await using world = await openListing({ issuelinks: [OUTSIDE] }, {});
  expect(world.blockers()).toEqual([issueTarget("OUT", "30001")]);

  world.change(1, { issuelinks: [blockedBy("30001", "OUT-1", "done")] });
  expect(await world.listings()).toEqual(["20001"]);
  expect(world.blockers()).toEqual([]);
  expect(await world.listings()).toEqual([]);

  // Opened again, it blocks again.
  world.change(1, { issuelinks: [OUTSIDE] });
  expect(await world.listings()).toEqual(["20001"]);
  expect(world.blockers()).toEqual([issueTarget("OUT", "30001")]);
  expect(world.faults).toEqual([]);
});

test("an issue gets the new key of its project though its time stays", async () => {
  await using world = await openListing({});
  expect(world.itemOf(1)?.issueKey).toBe("PROJ-1");
  world.change(1, {}, { key: "NEW-1" });
  expect(await world.listings()).toEqual(["20001"]);
  expect(world.itemOf(1)?.issueKey).toBe("NEW-1");
  expect(await world.listings()).toEqual([]);
  expect(world.faults).toEqual([]);
});

test("whatever an unchanged issue holds, a listing costs no read of it", async () => {
  await using world = await openListing(
    { issuelinks: [OUTSIDE, blockedBy("20003", "PROJ-3")] },
    { issuelinks: [{ ...OUTSIDE, type: { id: "9", name: "Relates" } }] },
    { status: status("indeterminate"), priority: null },
    { priority: { id: "9", name: "Expedite" }, labels: [] },
    { assignee: { accountId: "a-1", displayName: "Ada" } },
    { labels: Array.from({ length: 70 }, (_, index) => `label-${index}`) },
    { summary: "x".repeat(300), parent: { id: "20001" } },
    { status: { id: "9", name: "Odd", statusCategory: { key: "undefined" } } },
  );
  expect(await world.listings()).toEqual([]);
  expect(world.faults).toEqual([]);
});

for (const [what, fields] of Object.entries({
  labels: { labels: ["other"] },
  priority: { priority: { id: "1", name: "Highest" } },
  type: { issuetype: { id: "9", name: "Bug", subtask: false } },
  title: { summary: "Another title" },
  assignee: { assignee: { accountId: "a-1", displayName: "Ada" } },
  parent: { parent: { id: "20009" } },
  "status in the same category": { status: { ...status("new"), name: "Next" } },
  "category under the same status name": {
    status: { ...status("indeterminate"), name: "To Do" },
  },
}))
  test(`an issue with another ${what} at the same time is read again, once`, async () => {
    await using world = await openListing({}, {});
    world.change(1, fields);
    expect(await world.listings()).toEqual(["20001"]);
    expect(await world.listings()).toEqual([]);
    expect(world.faults).toEqual([]);
  });
