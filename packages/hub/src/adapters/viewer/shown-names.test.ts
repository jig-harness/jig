// Scope: what somebody who sees only a team's machines reads of the accounts
// and runners behind the work: that something is held back, and never a name.
import { expect, test } from "bun:test";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { WorkItem } from "../../storage/index.ts";
import { withoutNames } from "./shown-names.ts";
import { workRows } from "./work-rows.ts";

const X = "sample/widgets";
const Y = "sample/secrets";
const HOST = "host";
const rows = workRows({
  storage: {
    linkedItems: () => ({ links: [], unseenBlocker: false, published: [] }),
  } as never,
  repositories: [
    { repositoryId: "1", repoId: X },
    { repositoryId: "2", repoId: Y },
  ] as never,
});
const part = (fleetScope: string, ...repositories: string[]) => ({
  repositories,
  capabilities: ["work.read", "fleet.read"],
  visibleHostIds: [HOST],
  fleetScope,
});
const seenBy = (...parts: ReturnType<typeof part>[]) =>
  ({ ...part("all", X, Y), parts }) as unknown as ViewerAccess;
const team = seenBy(part("team-scoped", X, Y));
const everybodyElse = {
  administrator: seenBy(part("all", X, Y)),
  "the front with its own machine": part("owned", X, Y),
  "the front with every machine": part("all", X, Y),
  "one team beside the whole fleet": seenBy(
    part("team-scoped", X),
    part("all", X),
  ),
} as unknown as Record<string, ViewerAccess>;

const NAMES = /Cedar|birch/;
const work = (more: object, repositoryId = "1") =>
  ({
    workId: `issue:forge:${repositoryId}:7`,
    item: {
      kind: "issue",
      partition: `repo:forge:${repositoryId}`,
      repositoryId,
      state: "open",
      presence: {},
      title: "Widgets",
      labels: [],
      evidenceRevision: 1,
      verification: "current",
    },
    open: true,
    changedAtMs: 0,
    controls: [],
    ...more,
  }) as unknown as WorkItem;
const attempt = (more: object) => ({
  attempt: {
    number: 1,
    hostId: HOST,
    terminal: null,
    leaseExpiresAtMs: 1_900_000_000_000,
    launchNames: ["birch", "Cedar"],
    ...more,
  },
});
const running = attempt({
  model: "sample-model",
  runnerChoice: "Chose birch for pickup by list order (oak has weight 0).",
  agentRun: { startedAtMs: 1, model: "sample-model", account: "Cedar" },
});
const offered = (more: object) => ({
  offeredUntilMs: 1_800_000_300_000,
  offeredTo: { hostId: HOST, skipped: [], ...more },
});
const rowFor = (access: ViewerAccess, more: object, repositoryId?: string) =>
  rows.rowOf(work(more, repositoryId), access, 2);

test("a team's member reads which model ran, and neither the account nor the runner", () => {
  const row = rowFor(team, running);
  expect(row).toMatchObject({ hostId: HOST, agentModel: "sample-model" });
  expect(row).not.toHaveProperty("agentAccount");
  expect(JSON.stringify(row)).not.toMatch(/Cedar|birch|oak/);
  for (const access of Object.values(everybodyElse)) {
    const whole = rowFor(access, running);
    expect(whole).toMatchObject({ agentAccount: "Cedar" });
    expect(whole?.reason).toContain("Chose birch for pickup by list order");
  }
});

test("the names go with the repository whose part shows every machine", () => {
  const mixed = seenBy(part("team-scoped", X), part("all", Y));
  expect(JSON.stringify(rowFor(mixed, running, "1"))).not.toMatch(NAMES);
  expect(rowFor(mixed, running, "2")).toMatchObject({ agentAccount: "Cedar" });
});

test.each([
  [
    "No agent is available for complex pickup because birch has no free slot, oak has weight 0.",
    "No agent is available for complex pickup.",
  ],
  ["No agent is available for repair.", "No agent is available for repair."],
  [
    "birch: The account has reached its daily spend cap. No agent",
    "None of its agents takes this work now.",
  ],
  [
    "The issue pins birch, but birch does not serve pickup",
    "None of its agents takes this work now.",
  ],
  [
    "No agent is available for birch because of Cedar.",
    "None of its agents takes this work now.",
  ],
])("a team's member reads of %p only %p", (unplaced, told) => {
  const more = offered({ unplaced });
  const { reason = "" } = rowFor(team, more) ?? {};
  expect(reason).toContain(` ${told}`);
  expect(reason).not.toMatch(/birch|oak|Cedar/);
  for (const access of Object.values(everybodyElse))
    expect(rowFor(access, more)?.reason).toContain(unplaced);
});

test("a team's member reads until when runners are passed over, each wait once", () => {
  const more = offered({
    skipped: [
      { name: "birch", untilMs: 1_800_000_000_000 },
      { name: "oak", untilMs: 1_800_000_000_000 },
      { name: "elm", untilMs: null },
    ],
  });
  const { reason = "" } = rowFor(team, more) ?? {};
  expect(reason).toEndWith(
    " Its machine skips an agent until 2027-01-15T08:00:00Z: the limit is reached. Its machine skips an agent: the sign-in failed.",
  );
  for (const access of Object.values(everybodyElse)) {
    const whole = rowFor(access, more)?.reason;
    // The row has no room for the third.
    for (const name of ["birch until", "oak until"])
      expect(whole).toContain(`Its machine skips ${name}`);
  }
});

test("what a host says of an attempt keeps its words without the names it ran under", () => {
  const said =
    "outside-scope: account Cedar of birch may not write (birch-wood)";
  const told =
    "outside-scope: account [name not shown] of [name not shown] may not write (birch-wood)";
  const failed = attempt({ terminal: "failed", attemptDecline: said });
  expect(rowFor(team, failed)).toMatchObject({ attemptDecline: told });
  const refused = attempt({ terminal: "failed", refusal: said });
  expect(rowFor(team, refused)?.reason).toContain(told);
  const followed = attempt({ terminal: "completed", followupSummary: said });
  expect(rowFor(team, followed)?.reason).toContain(told);
  for (const access of Object.values(everybodyElse)) {
    expect(rowFor(access, failed)).toMatchObject({ attemptDecline: said });
    expect(rowFor(access, refused)?.reason).toContain(said);
    expect(rowFor(access, followed)?.reason).toContain(said);
  }
});

test.each([
  ["a longer name before the one it begins with", "Cedar 7 and Cedar"],
  ["a name in other letters", "CEDAR 7 and cedar"],
])("what a host says of an attempt hides %s", (_what, names) => {
  const failed = attempt({
    terminal: "failed",
    launchNames: ["Cedar", "Cedar 7 "],
    attemptDecline: `outside-scope: ${names}`,
  });
  expect(rowFor(team, failed)).toMatchObject({
    attemptDecline: "outside-scope: [name not shown] and [name not shown]",
  });
});

test("a name with signs of a search pattern is hidden as it is written", () => {
  const failed = attempt({
    terminal: "failed",
    launchNames: ["ops+eu", "team.a"],
    attemptDecline: "outside-scope: ops+eu and team.a, not opsseu or teamXa",
  });
  expect(rowFor(team, failed)).toMatchObject({
    attemptDecline:
      "outside-scope: [name not shown] and [name not shown], not opsseu or teamXa",
  });
});

test("a text without its names still fits the contract, and the Hub's own words stay", () => {
  const long = `effect-forbidden: ${"a ".repeat(247)}`;
  const shown = (more: object) =>
    withoutNames(work(attempt({ launchNames: ["a"], ...more })), team, X)
      .attempt;
  const { attemptDecline = "" } =
    shown({ terminal: "failed", attemptDecline: long }) ?? {};
  expect(attemptDecline?.length).toBe(512);
  expect(attemptDecline).not.toMatch(/ a /);
  const own = "Jig refused a change of this kind.";
  expect(shown({ refusal: own, publicationRefusal: own })).toMatchObject({
    refusal: own,
    publicationRefusal: own,
  });
});

test("whoever is in no team gets the very work that was read", () => {
  const whole = work({ ...running, ...offered({ unplaced: "birch" }) });
  for (const access of Object.values(everybodyElse))
    expect(withoutNames(whole, access, X)).toBe(whole);
});
