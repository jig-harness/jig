// Scope: what the Hub remembers while merges wait for unread tracker issues:
// the keys that a site's reads gave, the time of Linear's answer, a Jira key
// behind a Linear key, how often it asks, and which sites' stored issues count.
import { expect, test } from "bun:test";
import type {
  AwaitedUpdate,
  TrackerKeys,
} from "../../storage/awaited-issue.ts";
import type { KeyPlace } from "../../storage/source-items.ts";
import { createAwaitedIssues, trackerKeysFor } from "../awaited-issues.ts";
import type { IssueSource } from "../issue-offers.ts";

const REPO = "1001";
const repository = { repositoryId: REPO };
const never = new AbortController().signal;
const linear = (issueNumbered: (...args: unknown[]) => Promise<object>) => ({
  organizationId: "workspace-1",
  teams: [{ teamId: "team-1", repository }],
  issueNumbered,
});
const jiraOf = (
  teams: readonly object[],
  projectKey = async (_id: string): Promise<string | undefined> => "PROJ",
) => ({
  organizationId: "jira.site-1",
  teams,
  issueNumbered: async () => ({ teamKey: "PROJ" }),
  projectKey,
});
const jira = jiraOf([{ teamId: "10001", repository, key: "PROJ" }]);
const sourceOf = (trackers: object) =>
  ({
    forgeId: "forge-1",
    refresher: { refresh: async () => ({ kind: "unread" }) },
    ...trackers,
  }) as unknown as IssueSource;

interface Read {
  readonly atMs: number;
  readonly project: string;
  readonly key: string;
}

function opened(history: Read[] = [], stepSize = 2) {
  const clock = { ms: 1_000_000 };
  const updates: AwaitedUpdate[] = [];
  const begun: number[] = [];
  const awaited = createAwaitedIssues(
    {
      issueKeysRead(partition, after: KeyPlace) {
        expect(partition).toBe("tracker:jira.site-1");
        begun.push(after.atMs);
        // The revision of a place counts the reads of its moment here.
        const left = history
          .map((read, n) => ({ ...read, n: n + 1 }))
          .filter((r) => r.atMs >= after.atMs && r.n > after.revision);
        const page = left.slice(0, stepSize);
        const last = page.at(-1);
        return {
          keys: page.map(({ project, key }) => ({
            item: JSON.stringify([project, `id of ${key}`]),
            key,
          })),
          ...(last && left.length > page.length
            ? { next: { atMs: last.atMs, eventId: "e", revision: last.n } }
            : {}),
        };
      },
      syncAwaitedIssues: async (_forge, _repo, _keep, given) => {
        updates.push(...given);
        return true;
      },
    },
    () => clock.ms,
    () => undefined,
    new Map<string, TrackerKeys>(),
  );
  const settle = (
    source: IssueSource,
    keys: readonly string[],
    signal = never,
    otherKey?: true,
  ) =>
    awaited.settle(
      source,
      REPO,
      () => ({
        awaiting: keys.length ? [{ number: 7, keys, mergedAtMs: 900 }] : [],
        toAdopt: [],
        ...(otherKey ? { otherKey } : {}),
      }),
      signal,
    );
  const prefixes = (source: IssueSource) => [
    ...awaited.trackerKeys(source, REPO).prefixes,
  ];
  return { clock, updates, begun, awaited, settle, prefixes };
}

test("the history of a site is read once, and later only what came since", async () => {
  const history = [
    { atMs: 10, project: "10001", key: "OLD-1" },
    { atMs: 20, project: "10001", key: "PROJ-1" },
    { atMs: 30, project: "10001", key: "MY_OLD-1" },
  ];
  const on = opened(history);
  const source = sourceOf({ jira });
  await on.settle(source, []);
  expect(on.begun).toEqual([0, 20]);
  expect(on.prefixes(source)).toEqual(["PROJ", "OLD", "MY_OLD"]);
  // A project renamed twice within a minute: no look saw the first name.
  on.clock.ms += 60_000;
  history.push({ atMs: on.clock.ms - 9, project: "10001", key: "MID-1" });
  history.push({ atMs: on.clock.ms - 5, project: "10001", key: "LAST-1" });
  await on.settle(source, []);
  expect(on.begun.slice(2)).toEqual([880_000]);
  expect(on.prefixes(source)).toEqual(["PROJ", "OLD", "MY_OLD", "MID", "LAST"]);
});

test("reads from before a clock was set back are not missed", async () => {
  const history = [{ atMs: 10, project: "10001", key: "OLD-1" }];
  const on = opened(history);
  const source = sourceOf({ jira });
  await on.settle(source, []);
  on.clock.ms -= 500_000;
  history.push({ atMs: on.clock.ms, project: "10001", key: "LATE-1" });
  await on.settle(source, []);
  expect(on.prefixes(source)).toContain("LATE");
});

test("a look that was cut short begins again and decides nothing", async () => {
  const on = opened(
    [1, 2, 3, 4, 5].map((n) => ({ atMs: n, project: "10001", key: `K${n}-1` })),
  );
  const source = sourceOf({ jira });
  const stopping = new AbortController();
  const settling = on.settle(source, ["PROJ-9"], stopping.signal);
  stopping.abort();
  expect(await settling).toEqual({ awaiting: [], toAdopt: [] });
  expect(on.updates).toEqual([]);
  await on.settle(source, []);
  expect(on.prefixes(source)).toContain("K5");
});

test("200 projects of a site are learned in one pass, each with its own keys", async () => {
  const ids = Array.from({ length: 200 }, (_, n) => String(20_000 + n));
  const on = opened(
    ids.map((project, n) => ({ atMs: n, project, key: `P${n}-1` })),
    1_000,
  );
  const source = sourceOf({
    jira: jiraOf(
      ids.map((teamId, n) => ({
        teamId,
        repository: { repositoryId: n === 7 ? REPO : `other-${n}` },
        key: "NOW",
      })),
    ),
  });
  await on.settle(source, []);
  expect(on.begun).toEqual([0]);
  expect(on.prefixes(source)).toEqual(["NOW", "P7"]);
});

test("a Hub without Jira reads no history", async () => {
  const on = opened([{ atMs: 1, project: "10001", key: "OLD-1" }]);
  const ordinary = linear(async () => ({ teamKey: "ENG" }));
  await on.settle(sourceOf({ linear: ordinary }), ["ENG-1"]);
  expect(on.begun).toEqual([]);
  expect(on.updates).toEqual([]);
});

test("projects are asked for their present keys side by side, each at most once in ten minutes", async () => {
  const waiting = new Set<string>();
  const bothAsked = Promise.withResolvers<void>();
  let asked = 0;
  const source = sourceOf({
    jira: jiraOf(
      ["10001", "10002"].map((teamId) => ({ teamId, repository, key: "PROJ" })),
      async (id) => {
        asked += 1;
        waiting.add(id);
        if (waiting.size === 2) bothAsked.resolve();
        await bothAsked.promise;
        return `KEY${id}`;
      },
    ),
  });
  const on = opened();
  await on.settle(source, [], never, true);
  expect(on.prefixes(source)).toEqual(["PROJ", "KEY10001", "KEY10002"]);
  on.clock.ms += 599_999;
  await on.settle(source, [], never, true);
  expect(asked).toBe(2);
  on.clock.ms += 1;
  await on.settle(source, [], never, true);
  expect(asked).toBe(4);
});

test("a merge that lands while Linear answers can still name a newer key", async () => {
  const on = opened();
  const source = sourceOf({
    linear: linear(async () => {
      on.clock.ms += 120_000;
      return { teamKey: "ENG" };
    }),
  });
  await on.settle(source, ["UTF-8"]);
  expect(on.awaited.trackerKeys(source, REPO).saidAtMs).toBe(1_000_000);
});

test("a Jira key that waits behind a Linear key is recorded, once for each answer", async () => {
  const on = opened();
  const source = sourceOf({
    jira,
    linear: linear(async () => ({ teamKey: "ENG" })),
  });
  await on.settle(source, ["ENG-999", "PROJ-999"]);
  await on.settle(source, ["ENG-999", "PROJ-999"]);
  expect(on.updates.map(({ record }) => [record.key, record.result])).toEqual([
    ["PROJ-999", "absent"],
  ]);
});

test("the record goes back to a key that was recorded before, once it is the first again", async () => {
  const on = opened();
  const source = sourceOf({ jira });
  await on.settle(source, ["PROJ-2"]);
  await on.settle(source, ["PROJ-1", "PROJ-2"]);
  await on.settle(source, ["PROJ-2"]);
  await on.settle(source, ["PROJ-2"]);
  expect(on.updates.map(({ record }) => record.key)).toEqual([
    "PROJ-2",
    "PROJ-1",
    "PROJ-2",
  ]);
});

test("the keys that wait are looked for in the whole history once, and later only in what came since", async () => {
  const history = [
    { atMs: 10, project: "10001", key: "PROJ-1" },
    { atMs: 20, project: "10001", key: "PROJ-2" },
    { atMs: 30, project: "10001", key: "PROJ-3" },
  ];
  const on = opened(history);
  const source = sourceOf({ jira });
  const fromTheStart = () => on.begun.filter((atMs) => atMs === 0).length;
  await on.settle(source, ["PROJ-7", "PROJ-8", "PROJ-9"]);
  // Once for what the keys begin with, and once for all three.
  expect(fromTheStart()).toBe(2);
  expect(on.updates.map(({ record }) => record.result)).toEqual(["absent"]);
  on.clock.ms += 600_001;
  history.push({ atMs: on.clock.ms - 1, project: "10001", key: "PROJ-7" });
  await on.settle(source, ["PROJ-7", "PROJ-8", "PROJ-9"]);
  expect(fromTheStart()).toBe(2);
  // The issue that had the key meanwhile is found, and read again by its ID.
  expect(on.updates.at(-1)?.record).toMatchObject({
    key: "PROJ-7",
    result: "unanswered",
  });
});

test("a merge that waited, went on and waits again is asked about at once", async () => {
  let asked = 0;
  const on = opened();
  const source = sourceOf({
    linear: linear(async () => {
      asked += 1;
      return { teamKey: "ENG" };
    }),
  });
  await on.settle(source, ["ENG-1"]);
  await on.settle(source, ["ENG-1"]);
  expect(asked).toBe(1);
  await on.settle(source, []);
  await on.settle(source, ["ENG-1"]);
  expect(asked).toBe(2);
});

test("a key that another project's issue once had says nothing here", async () => {
  const on = opened([{ atMs: 10, project: "10002", key: "PROJ-9" }]);
  await on.settle(sourceOf({ jira }), ["PROJ-9"]);
  expect(on.updates.map(({ record }) => record.result)).toEqual(["absent"]);
});

test("only Jira sites that no longer serve the repository are left out", () => {
  const sites = (source: IssueSource) =>
    trackerKeysFor(source, REPO, new Map()).jiraSites;
  expect(sites(sourceOf({}))).toEqual([]);
  expect(sites(sourceOf({ jira }))).toEqual(["tracker:jira.site-1"]);
});
