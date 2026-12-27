// Scope: what Health says of the reads of each configured source (#4245).
import { expect, test } from "bun:test";
import { type ConfiguredSource, configuredSource } from "../../intake/index.ts";
import { createCredentialRefusals } from "../credential-refusals.ts";
import type { DeliveryTimes } from "../delivery-times.ts";
import { canonicalJson, trackerPartition } from "../../storage/records.ts";
import { createSourceReads } from "../source-reads.ts";

const MINUTE = 60_000;
const NOW = 100 * MINUTE;
const target = (repoId: string) => ({
  forgeId: "github.com",
  ownerId: "10",
  repoId,
});
const tracker = (instance: string, namespace: string, ...repoIds: string[]) =>
  configuredSource(
    {
      kind: "tracker",
      trackerInstanceId: instance,
      trackerNamespace: namespace,
    },
    repoIds.length === 0 ? undefined : repoIds.map(target),
  );
const repository = (repoId: string) =>
  configuredSource({ kind: "repository", ...target(repoId) });
const WIDGETS = repository("101");
const TEAM = tracker("workspace-1", "team-1", "101");

function open(sources: readonly ConfiguredSource[] = [WIDGETS, TEAM]) {
  const hub = {
    now: NOW,
    short: [] as ConfiguredSource[],
    read: new Map<ConfiguredSource, number>(),
    scanned: undefined as number | undefined,
    asked: 0,
    unreadAsked: 0,
    took: undefined as DeliveryTimes | undefined,
    unread: new Map<string, number>(),
  };
  const refusals = createCredentialRefusals({ nowMs: () => hub.now });
  const reads = createSourceReads({
    config: {
      github: {
        repositories: ["widgets", "gadgets"].map((name, index) => ({
          owner: "sample",
          ownerId: "10",
          name,
          repositoryId: String(101 + index),
        })),
      },
    } as unknown as Parameters<typeof createSourceReads>[0]["config"],
    sources,
    storage: {
      lastScannedAtMs() {
        hub.asked += 1;
        return hub.scanned;
      },
      unreadIssues: () => {
        hub.unreadAsked += 1;
        return hub.unread;
      },
    },
    refusals,
    short: () => hub.short,
    readAt: (source) => hub.read.get(source),
    deliveries: { lastHour: () => hub.took },
    nowMs: () => hub.now,
  });
  return { hub, refusals, of: (...ids: string[]) => reads(new Set(ids)) };
}

test("names each source with its state, its age and what to do", () => {
  const { hub, refusals, of } = open();
  const names = () =>
    of("101").map(({ source, name, state, readAtMs }) => [
      source,
      name,
      state,
      readAtMs,
    ]);
  expect(names()).toEqual([
    ["github", "sample/widgets", "waiting", null],
    ["linear", "sample/widgets", "waiting", null],
  ]);
  hub.read.set(WIDGETS, NOW - MINUTE).set(TEAM, NOW - 2 * MINUTE);
  expect(names()).toEqual([
    ["github", "sample/widgets", "ok", NOW - MINUTE],
    ["linear", "sample/widgets", "ok", NOW - 2 * MINUTE],
  ]);
  // The age stays that of the last read that came through.
  hub.short = [WIDGETS];
  expect(names()[0]).toEqual([
    "github",
    "sample/widgets",
    "failing",
    NOW - MINUTE,
  ]);
  refusals.of("linear")("refused");
  const [worst] = of("101");
  expect(worst).toMatchObject({ source: "linear", state: "refused" });
  expect(worst?.reason).toMatch(/Linear refuses.*Replace the Linear token/);
  expect(of("102")).toEqual([]);
  expect(of()).toEqual([]);
});

test("a kind of tracker nothing here names is shown like the others", () => {
  const JIRA = tracker("jira.site-1", "10000", "102");
  const LOOSE = tracker("workspace-1", "team-2");
  const { hub, refusals, of } = open([JIRA, LOOSE]);
  hub.read.set(JIRA, NOW).set(LOOSE, NOW);
  refusals.of("jira")("refused");
  const [jira, loose] = of("102");
  expect(jira).toMatchObject({
    source: "jira",
    name: "sample/gadgets",
    state: "refused",
  });
  expect(jira?.reason).toContain("Jira refuses the key");
  // A team that goes to no repository is everybody's.
  expect(loose).toMatchObject({ source: "linear", name: "no-repository" });
  expect(of("101")).toEqual([loose as NonNullable<typeof loose>]);
});

test("after a restart the age is that of the last scan, asked for once", () => {
  const { hub, of } = open([WIDGETS]);
  hub.scanned = NOW - 30 * MINUTE;
  expect(of("101")).toMatchObject([
    { state: "ok", readAtMs: NOW - 30 * MINUTE },
  ]);
  const { asked } = hub;
  hub.now += 5 * MINUTE;
  of("101");
  expect(hub.asked).toBe(asked);
  // A listing that then fails leaves the age at that scan's own end.
  hub.short = [WIDGETS];
  expect(of("101")).toMatchObject([
    { state: "failing", readAtMs: NOW - 30 * MINUTE },
  ]);
});

test("the ages change once a minute at most, a state at once", () => {
  const { hub, of } = open([WIDGETS]);
  hub.read.set(WIDGETS, NOW);
  const first = of("101");
  hub.now += 30_000;
  hub.read.set(WIDGETS, hub.now);
  expect(of("101")).toEqual(first);
  hub.short = [WIDGETS];
  expect(of("101")).toMatchObject([
    { state: "failing", readAtMs: NOW + 30_000 },
  ]);
});

test("deliveries are counted only for a viewer who sees every repository they go to", () => {
  const SHARED = tracker("workspace-1", "team-1", "101", "102");
  const LOOSE = tracker("jira.site-1", "private-team");
  const { hub, of } = open([WIDGETS, SHARED, LOOSE]);
  hub.took = { count: 3, averageMs: 5, slowestMs: 9 };
  const counted = (...ids: string[]) =>
    of(...ids).map(({ source, name, deliveries }) => [
      source,
      name,
      deliveries?.count,
    ]);
  // The team's count would tell of the other repository's issues.
  expect(counted("101")).toEqual([
    ["jira", "no-repository", undefined],
    ["github", "sample/widgets", 3],
    ["linear", "sample/widgets", undefined],
  ]);
  expect(counted("101", "102")).toEqual([
    ["jira", "no-repository", undefined],
    ["linear", "sample/gadgets", 3],
    ["github", "sample/widgets", 3],
    ["linear", "sample/widgets", 3],
  ]);
  // A team that goes to no repository is not named to anybody.
  expect(JSON.stringify(of("101", "102"))).not.toContain("private-team");
});

test("without Jira configured, Linear Health gets no unread-issue reason and unreadIssues is not queried", () => {
  const { hub, of } = open([WIDGETS, TEAM]);
  hub.read.set(WIDGETS, NOW).set(TEAM, NOW);
  const linearKey = canonicalJson([trackerPartition("workspace-1"), "team-1"]);
  hub.unread.set(linearKey, 2);
  expect(of("101")).toEqual([
    {
      source: "github",
      name: "sample/widgets",
      state: "ok",
      readAtMs: NOW,
      reason: null,
    },
    {
      source: "linear",
      name: "sample/widgets",
      state: "ok",
      readAtMs: NOW,
      reason: null,
    },
  ]);
  expect(hub.unreadAsked).toBe(0);
});

test("names how many Jira issues could not be read while the listing works, hides cross-repo counts, and leaves Linear unchanged", () => {
  const JIRA = tracker("jira.site-1", "10001", "101");
  const SHARED_JIRA = tracker("jira.site-1", "10002", "101", "102");
  const { hub, of } = open([JIRA, SHARED_JIRA, TEAM]);
  hub.read.set(JIRA, NOW).set(SHARED_JIRA, NOW).set(TEAM, NOW);
  const jiraKey = canonicalJson([trackerPartition("jira.site-1"), "10001"]);
  const sharedJiraKey = canonicalJson([
    trackerPartition("jira.site-1"),
    "10002",
  ]);
  const linearKey = canonicalJson([trackerPartition("workspace-1"), "team-1"]);

  hub.unread.set(jiraKey, 1).set(sharedJiraKey, 3).set(linearKey, 2);
  // Both Jira projects feed sample/widgets (1+3 = 4), hidden from a viewer who
  // does not see every repository the shared project feeds.
  expect(
    of("101").find(
      ({ source, name }) => source === "jira" && name === "sample/widgets",
    ),
  ).toMatchObject({
    source: "jira",
    state: "ok",
    reason: null,
  });
  expect(
    of("101", "102").find(
      ({ source, name }) => source === "jira" && name === "sample/widgets",
    ),
  ).toMatchObject({
    source: "jira",
    state: "ok",
    reason: "4 issues could not be read. The Hub tries again by itself.",
  });
  expect(
    of("101", "102").find(
      ({ source, name }) => source === "jira" && name === "sample/gadgets",
    ),
  ).toMatchObject({
    source: "jira",
    state: "ok",
    reason: "3 issues could not be read. The Hub tries again by itself.",
  });
  // Linear Health never gains an unread-issue reason even when Jira is configured.
  expect(of("101").find(({ source }) => source === "linear")).toMatchObject({
    source: "linear",
    state: "ok",
    reason: null,
  });

  // Single-repository Jira project updates immediately without waiting for the next minute.
  const single = open([JIRA]);
  single.hub.read.set(JIRA, NOW);
  single.hub.unread.set(jiraKey, 1);
  expect(single.of("101")[0]?.reason).toBe(
    "1 issue could not be read. The Hub tries again by itself.",
  );
  single.hub.unread.set(jiraKey, 10);
  expect(single.of("101")[0]?.reason).toBe(
    "10 issues could not be read. The Hub tries again by itself.",
  );
  single.hub.unread.delete(jiraKey);
  expect(single.of("101")[0]?.reason).toBeNull();
});
