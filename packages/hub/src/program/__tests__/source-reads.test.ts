// Scope: what Health says of the reads of each configured source (#4245).
import { expect, test } from "bun:test";
import { type ConfiguredSource, configuredSource } from "../../intake/index.ts";
import { createCredentialRefusals } from "../credential-refusals.ts";
import { createSourceReads } from "../source-reads.ts";

const MINUTE = 60_000;
const NOW = 100 * MINUTE;
const target = (repoId: string) => ({
  forgeId: "github.com",
  ownerId: "10",
  repoId,
});
const tracker = (instance: string, namespace: string, repoId?: string) =>
  configuredSource(
    {
      kind: "tracker",
      trackerInstanceId: instance,
      trackerNamespace: namespace,
    },
    repoId === undefined ? undefined : [target(repoId)],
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
    },
    refusals,
    short: () => hub.short,
    readAt: (source) => hub.read.get(source),
    deliveries: { lastHour: () => undefined },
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
