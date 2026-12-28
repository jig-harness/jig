// Scope: which record governs which repository, where an issue stands under it,
// and that the week's starts follow the declared shares. The individual record
// here has the shape of one that a person used for months, with neutral names.
import { describe, expect, test } from "bun:test";
import {
  type RankCandidate,
  rankItems,
  type WeekCharge,
} from "../../core/eligibility/index.ts";
import type { PrioritiesFile } from "../../intake/index.ts";
import type { PriorityFacts } from "../../storage/index.ts";
import {
  allObjectives,
  individualRecord,
  ownerWeights,
  placeOf,
  priorityRecords,
} from "../priority-records.ts";
import { openingDebt, startsWaited, weekStart } from "../priorities.ts";
import { createPrioritiesCommand } from "../priorities-command.ts";

const SHOP = "example-owner/shop";
const SITE = "example-owner/site";
const LABS = "example-owner/labs";

const objective = (id: string, lane: string, rest: string) => `
  - id: ${id}
    class: ${lane}
    purpose: the purpose of ${id}
    endState: the end state of ${id}
    owner: maintainers
    ${rest}`;
const ref = (id: string) =>
  `refs: [{ level: repository, scope: ${SHOP}, id: ${id} }]`;
const keys = (...names: string[]) =>
  `epics: [{ scope: ${SHOP}, keys: [${names.join(", ")}] }]`;

const INDIVIDUAL = `# A person's own order.
format: priorities/v1
level: individual
scope: owner
revision: 8
objectives:${[
  objective("checks", "core", `share: 0.3\n    ${keys("KEY-500")}`),
  objective("pilot", "core", ref("pilot")),
  objective("nightly", "core", `share: 0.15\n    ${ref("nightly")}`),
  objective("matching", "core", keys("KEY-10", "KEY-20", "KEY-30", "KEY-40")),
  objective("ready", "core", keys("KEY-50", "KEY-60")),
  objective("agent", "core", ref("agent")),
  objective("audit", "core", ref("audit")),
  objective("certificate", "tactical", ref("certificate")),
  objective("tooling", "tactical", keys("KEY-70")),
  objective(
    "models",
    "tactical",
    `epics: [{ scope: ${SHOP}, keys: [KEY-80] }, { scope: ${LABS}, keys: [KEY-80] }]`,
  ),
].join("")}
`;

const repository = (scope: string, ...objectives: string[]) => ({
  kind: "text" as const,
  text: `format: priorities/v1
level: repository
scope: ${scope}
revision: 6
objectives:${objectives.join("")}
`,
});
const SHOP_FILE = repository(
  SHOP,
  objective("pilot", "core", keys("KEY-100")),
  objective("nightly", "core", keys("KEY-200")),
  objective("agent", "core", keys("KEY-300")),
  objective("audit", "core", keys("KEY-400")),
  objective(
    "certificate",
    "tactical",
    `epics: [{ scope: ${SHOP}, labels: [certificate] }]`,
  ),
);
const SITE_FILE = repository(
  SITE,
  objective(
    "upstream",
    "core",
    `share: 0.5\n    epics: [{ scope: ${SITE}, labels: ["source:upstream"] }]`,
  ),
  objective(
    "headless",
    "core",
    `share: 0.5\n    epics: [{ scope: ${SITE}, keys: ["#7", "#9"] }]`,
  ),
);
const FILES = new Map<string, PrioritiesFile>([
  [SHOP, SHOP_FILE],
  [SITE, SITE_FILE],
]);
const WEIGHTS = `lanes: { bug-other: 0 }
accounts: { first: 10 }
repositories:
  ${SITE}: { unallocated: hold, hold_bug_other: true }
  ${SHOP}:
    unallocated: { labels: [safety, quality], priority: high }
    objective_bugs: true
`;

const setting = (record = INDIVIDUAL, weights: string | null = null) => ({
  revision: 8,
  record: JSON.stringify(individualRecord(record)),
  weights: weights && JSON.stringify(ownerWeights(weights)),
  actor: "operator",
  keptAtMs: 1,
});
const facts = (
  key: string,
  above: readonly string[] = [],
  more: Partial<PriorityFacts> = {},
): PriorityFacts => ({
  key,
  labels: [],
  priority: 3,
  assigned: false,
  above: above.map((name) => ({ key: name, labels: [] })),
  parentUnread: false,
  ...more,
});
const inObjective = (id: string) =>
  expect.objectContaining({ objectiveId: id });

describe("the records in force", () => {
  test("the individual record governs the repository it names, and another one keeps its own", () => {
    const { governing, problems } = priorityRecords(setting(), FILES);
    expect(problems).toEqual([]);
    expect(governing.get(SHOP)).toMatchObject({
      level: "individual",
      revision: 8,
    });
    expect(governing.get(SITE)).toMatchObject({
      level: "repository",
      revision: 6,
    });
  });

  test("without a setting each repository keeps its own record", () => {
    const { governing } = priorityRecords(undefined, FILES);
    expect(governing.get(SHOP)).toMatchObject({ level: "repository" });
  });

  test("a broken or missing record is named and only its own objectives fall out", () => {
    const broken = { kind: "text" as const, text: "format: [" };
    const records = priorityRecords(
      setting(),
      new Map<string, PrioritiesFile>([
        [SHOP, broken],
        [SITE, { kind: "unread" as const, why: "too large" }],
        [LABS, { kind: "missing" as const }],
      ]),
    );
    expect(records.problems).toContainEqual(
      expect.stringContaining(`${SHOP}: its record is not YAML`),
    );
    expect(records.problems).toContain(`${SITE}: too large`);
    // Named also where the individual record governs.
    expect(records.problems).toContain(
      `${LABS}: it has no priorities record, so only the individual record places its issues`,
    );
    const alone = priorityRecords(
      undefined,
      new Map<string, PrioritiesFile>([
        [SITE, SITE_FILE],
        [LABS, { kind: "missing" as const }],
      ]),
    );
    expect(alone.problems).toEqual([
      `${LABS}: it has no priorities record, so none of its issues is in an objective`,
    ]);
    expect(records.problems).toContainEqual(
      expect.stringContaining("individual objective pilot references"),
    );
    expect(records.governing.has(SITE)).toBe(false);
    expect(placeOf(facts("KEY-1", ["KEY-500"]), SHOP, records)).toEqual(
      inObjective("individual:owner:checks"),
    );
    expect(placeOf(facts("KEY-1", ["KEY-100"]), SHOP, records)).toEqual({
      lane: "unallocated",
    });
  });

  test("a setting that cannot be read leaves the repositories' records and the default weights", () => {
    const damaged = { ...setting(), record: "{}", weights: "[]" };
    const { governing, problems, lanes } = priorityRecords(damaged, FILES);
    expect(governing.get(SHOP)).toMatchObject({ level: "repository" });
    expect(problems).toHaveLength(2);
    expect(lanes["bug-other"]).toBe(15);
  });

  test("over all repositories each record in force has an equal part of a lane", () => {
    const records = priorityRecords(setting(), FILES);
    const core = allObjectives(records).filter(({ lane }) => lane === "core");
    const share = (id: string) =>
      core.find((objective) => objective.id === id)?.share;
    // The individual record and the site's own one share the core lane.
    expect(share("individual:owner:checks")).toBeCloseTo(0.15);
    expect(share("repository:example-owner/site:upstream")).toBeCloseTo(0.25);
    expect(core.reduce((sum, o) => sum + (o.share ?? 0), 0)).toBeCloseTo(1);
  });

  test("the view gives each objective the part of its lane that the order gives it", async () => {
    const owner = setting();
    const records = priorityRecords(owner, FILES);
    const show = createPrioritiesCommand({
      storage: {
        ownerPriorities: () => owner,
        enrollments: () => [],
      } as never,
      clock: { wallMs: () => 0 },
      priorities: {
        state: () => ({ records, weekStartMs: 0, charges: [] }),
        withoutParent: () => [],
      },
    });
    const view = await show({ actor: "operator" });
    const shareOf = (name: string) =>
      view.records
        .flatMap(({ objectives }) => objectives)
        .find((o) => o.name === name)?.share;
    // Two records share the core lane: half of one record is a quarter of it.
    expect(shareOf("upstream")).toBe(0.25);
    expect(shareOf("checks")).toBe(0.15);
  });

  test("a record for another repository does not count", () => {
    const { governing, problems } = priorityRecords(
      undefined,
      new Map([[SITE, SHOP_FILE]]),
    );
    expect(governing.size).toBe(0);
    expect(problems).toEqual([
      `${SITE}: its record is for repository ${SHOP}, not for this repository`,
    ]);
  });
});

describe("what an owner may hand over", () => {
  test("a record is checked with its own rules", () => {
    for (const [text, why] of [
      [INDIVIDUAL.replace("share: 0.3", "share: 0.9"), "above one"],
      [INDIVIDUAL.replace("level: individual", "level: repository"), "level"],
      [INDIVIDUAL.replace("id: pilot\n", "id: checks\n"), "duplicate"],
      [
        INDIVIDUAL.replace(
          keys("KEY-70"),
          "refs: [{ level: individual, scope: owner, id: gone }]",
        ),
        "gone",
      ],
      ["not a record", "not a mapping"],
    ] as const)
      expect(() => individualRecord(text)).toThrow(why);
  });

  test("weights keep each repository's holds, name what only an earlier dispatcher used, and refuse a mistake", () => {
    expect(ownerWeights(WEIGHTS)).toEqual({
      lanes: expect.objectContaining({ core: 50, "bug-other": 0 }),
      objectiveBugs: [SHOP],
      holds: {
        [SITE]: { unallocated: "hold", otherBugs: true },
        [SHOP]: {
          unallocated: { labels: ["safety", "quality"], priority: 2 },
          otherBugs: false,
        },
      },
      unused: ["accounts"],
    });
    // The holds are kept with the setting and read back with it.
    expect(priorityRecords(setting(INDIVIDUAL, WEIGHTS), FILES).holds).toEqual(
      ownerWeights(WEIGHTS).holds,
    );
    for (const [text, why] of [
      ["lanes: { core: 101 }", "0 to 100"],
      ["lanes: { other: 1 }", "unknown lane"],
      ["repositories: 3", "not a mapping"],
      [`repositories: { ${SHOP}: { objective_bugs: 1 } }`, "true or false"],
      [`repositories: { ${SHOP}: { hold_bug_other: yes } }`, "true or false"],
      [`repositories: { ${SHOP}: { unallocated: later } }`, "start, hold"],
      [
        `repositories: { ${SHOP}: { unallocated: { types: [bug] } } }`,
        "no issue types",
      ],
      [
        `repositories: { ${SHOP}: { unallocated: { priority: soon } } }`,
        "start, hold",
      ],
    ] as const)
      expect(() => ownerWeights(text)).toThrow(why);
  });
});

describe("where an issue stands", () => {
  const records = priorityRecords(setting(INDIVIDUAL, WEIGHTS), FILES);
  const place = (issue: PriorityFacts, repo = SHOP) =>
    placeOf(issue, repo, records);

  test("it belongs to the objective of its epic, also through a reference", () => {
    expect(place(facts("KEY-1", ["KEY-2", "KEY-30"]))).toEqual({
      lane: "core",
      objectiveId: "individual:owner:matching",
      objectiveIndex: 3,
      epicPosition: 2,
    });
    expect(place(facts("KEY-1", ["KEY-200"]))).toEqual(
      inObjective("individual:owner:nightly"),
    );
  });

  test("a key that names the issue itself counts although its parent was not read", () => {
    expect(place(facts("KEY-70", [], { parentUnread: true }))).toEqual(
      inObjective("individual:owner:tooling"),
    );
    expect(place(facts("KEY-1", [], { parentUnread: true }))).toEqual({
      lane: "unallocated",
    });
  });

  test("a label counts on the issue or on a parent, and only in its repository", () => {
    const labels = ["certificate"];
    const certificate = inObjective("individual:owner:certificate");
    expect(place(facts("KEY-1", [], { labels }))).toEqual(certificate);
    expect(
      place({ ...facts("KEY-1"), above: [{ key: "KEY-2", labels }] }),
    ).toEqual(certificate);
    expect(place(facts("#1", [], { labels }), SITE)).toEqual({
      lane: "unallocated",
    });
  });

  test("a label counts in any case, on the issue or on a parent", () => {
    const labels = ["Certificate"];
    const certificate = inObjective("individual:owner:certificate");
    expect(place(facts("KEY-1", [], { labels }))).toEqual(certificate);
    expect(
      place({ ...facts("KEY-1"), above: [{ key: "KEY-2", labels }] }),
    ).toEqual(certificate);
  });

  test("an epic counts only in the repositories that its objective names", () => {
    const everywhere = priorityRecords(
      setting(),
      new Map<string, PrioritiesFile>([...FILES, [LABS, { kind: "missing" }]]),
    );
    expect(placeOf(facts("KEY-1", ["KEY-80"]), LABS, everywhere)).toEqual(
      inObjective("individual:owner:models"),
    );
    expect(placeOf(facts("KEY-1", ["KEY-500"]), LABS, everywhere)).toEqual({
      lane: "unallocated",
    });
  });

  test("the first objective of the record wins, and in it the nearest epic", () => {
    expect(place(facts("KEY-1", ["KEY-80", "KEY-500"]))).toEqual(
      inObjective("individual:owner:checks"),
    );
    expect(place(facts("KEY-1", ["KEY-20", "KEY-10"]))).toMatchObject({
      epicPosition: 1,
    });
  });

  test("urgent work and an assigned High bug go ahead of every objective", () => {
    const bug = { labels: ["Bug"], assigned: true };
    const under = (more: Partial<PriorityFacts>, repo = SHOP) =>
      place(facts("KEY-1", ["KEY-500"], more), repo).lane;
    expect(under({ priority: 1 })).toBe("urgent");
    expect(under({ ...bug, priority: 2 })).toBe("bug-high");
    expect(under({ labels: ["bug"], priority: 2 })).toBe("core");
    // An objective keeps its own Medium bug only where the owner said so.
    expect(under({ ...bug, priority: 3 })).toBe("core");
    expect(place(facts("KEY-1", [], bug)).lane).toBe("bug-other");
    expect(place(facts("#1", ["#7"], { ...bug, priority: 3 }), SITE).lane).toBe(
      "bug-other",
    );
  });
});

test("a week of starts follows the shares, and what an idle objective leaves is lent", () => {
  const records = priorityRecords(setting(INDIVIDUAL, WEIGHTS), FILES);
  // Every objective but `ready` has plenty of work.
  const epics: Record<string, string> = {
    checks: "KEY-500",
    pilot: "KEY-100",
    nightly: "KEY-200",
    matching: "KEY-10",
    agent: "KEY-300",
    audit: "KEY-400",
    tooling: "KEY-70",
    models: "KEY-80",
  };
  const charges: WeekCharge[] = [];
  const counts = new Map<string, number>();
  for (let start = 1; start <= 120; start += 1) {
    const candidates = Object.values(epics).map(
      (epic, index): RankCandidate => ({
        workId: `${epic}-${start}`,
        repo: SHOP,
        itemId: `KEY-${1_000 + index}`,
        ...placeOf(facts(`KEY-${1_000 + index}`, [epic]), SHOP, records),
      }),
    );
    const { ordered } = rankItems(candidates, {
      enforce: true,
      weights: records.lanes,
      week: { d0: 0, charges },
      epochs: { startN: {} },
      objectives: records.governing.get(SHOP)?.objectives ?? [],
    });
    const [first] = ordered;
    if (!first) throw new Error("nothing starts");
    const name = first.objective?.split(":")[2] ?? "";
    counts.set(name, (counts.get(name) ?? 0) + 1);
    counts.set(first.lane, (counts.get(first.lane) ?? 0) + 1);
    charges.push({
      claimId: first.workId,
      lane: first.lane,
      objective: first.objective,
      peripheralShare: 0,
      atMs: start,
    });
  }
  // Core has twice the weight of tactical, and both take what peripheral leaves.
  expect((counts.get("core") ?? 0) / 120).toBeCloseTo(0.65, 1);
  expect((counts.get("tactical") ?? 0) / 120).toBeCloseTo(0.35, 1);
  const core = counts.get("core") ?? 0;
  const share = (name: string) => (counts.get(name) ?? 0) / core;
  expect(share("nightly")).toBeCloseTo(0.15, 1);
  // The idle objective's 11 percent is lent to the first of the record.
  expect(share("checks")).toBeGreaterThanOrEqual(0.3);
  expect(share("checks")).toBeLessThan(0.45);
  expect(share("pilot")).toBeCloseTo(0.11, 1);
});

test("a week begins on Monday at midnight UTC", () => {
  const monday = Date.parse("2026-12-21T00:00:00Z");
  expect(weekStart(monday)).toBe(monday);
  expect(weekStart(monday - 1)).toBe(monday - 7 * 86_400_000);
  expect(weekStart(monday + 6 * 86_400_000)).toBe(monday);
});

describe("the debt a week opens with", () => {
  const MONDAY = weekStart(Date.UTC(2026, 0, 14));
  const WEEK = 7 * 86_400_000;
  /** Starts of one week: so many in other lanes, so many peripheral ones. */
  const week = (fromMs: number, others: number, peripheral: number) =>
    Array.from(
      { length: others + peripheral },
      (_, at): WeekCharge => ({
        claimId: `${fromMs}-${at}`,
        lane: at < others ? "core" : "peripheral",
        objective: null,
        peripheralShare: 0.1,
        atMs: fromMs + at,
      }),
    );

  test("the last week's unmet floor carries over, as in the design's sample week", () => {
    // 16 weighted starts with one peripheral one leave 0.6 of a start owed.
    expect(openingDebt(week(MONDAY - WEEK, 15, 1), MONDAY)).toBeCloseTo(0.6);
    // Then 14 with two peripheral ones repay it and earn this week's floor.
    const both = [
      ...week(MONDAY - 2 * WEEK, 15, 1),
      ...week(MONDAY - WEEK, 12, 2),
    ];
    expect(openingDebt(both, MONDAY)).toBeCloseTo(0);
    // A peripheral start repays the opening debt before it earns the floor.
    const repaid = [
      ...week(MONDAY - 2 * WEEK, 15, 1),
      ...week(MONDAY - WEEK, 9, 1),
    ];
    expect(openingDebt(repaid, MONDAY)).toBeCloseTo(0.6);
  });

  test("a debt that each week repays only in part goes on", () => {
    // Each start repays what the week opened with, and the week earns as much again.
    const weeks = [
      ...week(MONDAY - 3 * WEEK, 10, 0),
      ...week(MONDAY - 2 * WEEK, 9, 1),
      ...week(MONDAY - WEEK, 9, 1),
    ];
    expect(openingDebt(weeks, MONDAY)).toBeCloseTo(1);
  });

  test("an older debt is dropped, never added up", () => {
    expect(openingDebt(week(MONDAY - 2 * WEEK, 14, 0), MONDAY)).toBe(0);
    // Urgent work and this week's starts earn the floor nothing.
    const urgent = {
      ...week(MONDAY - WEEK, 1, 0)[0],
      lane: "urgent",
    } as WeekCharge;
    expect(openingDebt([urgent, ...week(MONDAY, 10, 0)], MONDAY)).toBe(0);
  });
});

test("a repository waits the starts made since its last one, an open offer included", () => {
  const start = (repo: string | null, atMs: number) => ({ repo, atMs });
  expect(
    startsWaited(
      [start(SHOP, 3), start(SITE, 1), start(null, 4), start(SHOP, 2)],
      [SHOP, SITE, LABS],
    ),
  ).toEqual({ [SHOP]: 1, [SITE]: 3, [LABS]: 4 });
});
