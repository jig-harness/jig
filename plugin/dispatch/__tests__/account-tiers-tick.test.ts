/** Per-account pickup complexity tiers in a full tick: dry-run, mixed-fleet admission, work-batch, and `jig dispatch line --json`. */
import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { StateAnswer } from "../lib/dashboard-contract.ts";
import { formatReceipt } from "../lib/report.ts";
import type { TickReceipt } from "../receipts.ts";
import { assignedIssue, SLUG, world, type World } from "./fixtures.ts";
import {
  account,
  endPasses,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

const TAXONOMY = [
  "version: 1",
  "types:",
  "  - id: bug",
  "  - id: feature",
  "  - id: task",
  "statuses:",
  "  - id: backlog",
  "  - id: in-progress",
  "  - id: done",
  "groups:",
  "  - id: size",
  "    required: true",
  "    labels:",
  "      - id: xs",
  "      - id: small",
  "      - id: medium",
  "      - id: large",
  "categories:",
  "  - id: area",
  "    prefix: 'area:'",
  "    labels:",
  "      - id: core",
  "flags:",
  "  - id: security",
  "    fires: complex routing",
  "    scope: shipping-item",
  "    apply_when: touches auth or permissions",
  "",
].join("\n");

const REPO_CONFIG = [
  "issue_tracker:",
  "  adapter: github",
  "  github:",
  `    repository: ${SLUG}`,
  "  states:",
  "    backlog: state:backlog",
  "    in_progress: state:in-progress",
  "  facets:",
  "    type: { store: label }",
  "    size: { store: label }",
  "    priority:",
  "      store: label",
  "      labels:",
  "        urgent: 'priority: urgent'",
  "        high: 'priority: high'",
  "        medium: 'priority: medium'",
  "        low: 'priority: low'",
  "do_item:",
  "  agents:",
  "    codearea_areas:",
  "      'area:core': core",
  "routing:",
  "  complex_flags: [security]",
  "dispatch:",
  "  identity: factory-bot",
  "  states: [backlog]",
  "",
].join("\n");

function setupWorld(
  accounts: Array<{
    name: string;
    stages?: string[];
    tiers?: string[];
    max?: number;
  }>,
  extraMachine: Record<string, unknown> = {},
): World {
  const w = world();
  current = w;
  withOrigin(w);
  writeFileSync(join(w.repo, "label-taxonomy.yaml"), TAXONOMY);
  w.setConfig(REPO_CONFIG);
  machineFile(
    w,
    accounts.map((a) => ({
      ...account(w, a.name, `${a.name}@example.com`),
      ...(a.stages === undefined ? {} : { stages: a.stages }),
      ...(a.tiers === undefined ? {} : { tiers: a.tiers }),
      ...(a.max === undefined ? {} : { max: a.max }),
    })),
    extraMachine,
    ["pickup"],
  );
  return w;
}

function setAssignedIssues(
  w: World,
  items: Array<{ number: number; assignee: string; labels: string[] }>,
): void {
  w.setIssues(
    items.map((item) => assignedIssue(item.number, item.assignee, item.labels)),
  );
  for (const item of items) w.setAssigner(item.number, "maintainer", "WRITE");
}

async function tick(w: World, apply = false): Promise<TickReceipt> {
  const result = await w.dispatch([...(apply ? ["--apply"] : []), "--json"]);
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout) as TickReceipt;
}

async function lineJson(w: World): Promise<{ ok: true; value: StateAnswer }> {
  const result = await w.dispatch(["line", "--json"]);
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout) as { ok: true; value: StateAnswer };
}

it("reports per-account tiers in the receipt, terminal report, and `jig dispatch line --json`", async () => {
  const w = setupWorld([
    { name: "cheap", stages: ["pickup"], tiers: ["simple", "standard"] },
    { name: "frontier" },
  ]);
  setAssignedIssues(w, [
    {
      number: 10,
      assignee: "factory-bot",
      labels: ["state:backlog", "feature", "large"],
    },
    {
      number: 11,
      assignee: "factory-bot",
      labels: ["state:backlog", "bug", "small"],
    },
  ]);
  const receipt = await tick(w);
  expect(receipt.pickupTierAccounts).toEqual({
    simple: ["cheap", "frontier"],
    standard: ["cheap", "frontier"],
    complex: ["frontier"],
  });
  expect(receipt.accountWeights).toMatchObject([
    { account: "cheap", stages: ["pickup"], tiers: ["simple", "standard"] },
    { account: "frontier" },
  ]);
  expect(receipt.accountWeights?.[1]?.tiers).toBeUndefined();
  const text = formatReceipt(receipt, "fixture");
  expect(text).toContain("pickup tiers simple, standard");
  expect(text).toMatch(
    /would pickup +#10[^\n]*(\n {8}evidence:[^\n]*)?\n {8}accounts: frontier\n/,
  );
  expect(text).toMatch(
    /would pickup +#11[^\n]*(\n {8}evidence:[^\n]*)?\n {8}accounts: cheap, frontier\n/,
  );

  const answer = await lineJson(w);
  expect(
    answer.value.line?.accounts.map((a) => ({
      name: a.name,
      stages: a.stages,
      tiers: a.tiers,
    })),
  ).toEqual([
    { name: "cheap", stages: ["pickup"], tiers: ["simple", "standard"] },
    { name: "frontier", stages: undefined, tiers: undefined },
  ]);
});

it("keeps a complex pickup waiting for the frontier account rather than admitting onto a lower-tier account", async () => {
  const w = setupWorld([
    { name: "cheap", tiers: ["simple", "standard"], max: 2 },
    { name: "frontier", max: 0 },
  ]);
  setAssignedIssues(w, [
    {
      number: 12,
      assignee: "factory-bot",
      labels: ["state:backlog", "bug", "small", "security"],
    },
  ]);
  const receipt = await tick(w, true);
  const launch = receipt.repos[0]?.launches[0];
  expect(launch).toMatchObject({
    target: "#12",
    action: "pickup",
    outcome: "waits",
  });
  expect(launch?.detail).toContain(
    "cheap (serves simple, standard, not complex)",
  );
  expect(launch?.detail).toContain("frontier");
});

it("admits a complex pickup on frontier while simple and standard pickups run on the lower-tier account", async () => {
  const w = setupWorld([
    { name: "cheap", tiers: ["simple", "standard"], max: 2 },
    { name: "frontier", max: 1 },
  ]);
  setAssignedIssues(w, [
    {
      number: 20,
      assignee: "factory-bot",
      labels: ["state:backlog", "feature", "large"],
    },
  ]);
  const complexReceipt = await tick(w, true);
  const complexLaunch = complexReceipt.repos[0]?.launches[0];
  expect(complexLaunch).toMatchObject({
    target: "#20",
    action: "pickup",
    outcome: "launched",
    account: "frontier",
  });
  if (typeof complexLaunch?.record === "string") {
    endPasses(w, 0);
    await waitFor("complex pickup to finish", () =>
      exitWritten(w, complexLaunch.record as string),
    );
  }

  // Now close frontier and verify simple and standard pickups still land on cheap.
  machineFile(
    w,
    [
      {
        ...account(w, "cheap", "cheap@example.com"),
        tiers: ["simple", "standard"],
        max: 2,
      },
      { ...account(w, "frontier", "frontier@example.com"), max: 0 },
    ],
    {},
    ["pickup"],
  );
  setAssignedIssues(w, [
    {
      number: 21,
      assignee: "factory-bot",
      labels: ["state:backlog", "task", "small"],
    },
    {
      number: 22,
      assignee: "factory-bot",
      labels: ["state:backlog", "bug", "medium"],
    },
  ]);
  const routineReceipt = await tick(w, true);
  const launches = routineReceipt.repos[0]?.launches ?? [];
  expect(
    launches
      .filter((l) => l.target === "#21" || l.target === "#22")
      .map((l) => ({
        target: l.target,
        outcome: l.outcome,
        account: l.account,
      })),
  ).toEqual([
    { target: "#21", outcome: "launched", account: "cheap" },
    { target: "#22", outcome: "launched", account: "cheap" },
  ]);
  for (const l of launches)
    if (typeof l.record === "string")
      await waitFor(`pickup ${l.target} to finish`, () =>
        exitWritten(w, l.record as string),
      );
}, 60_000);

it("admits a work_batch pickup at standard onto [simple, standard], and withholds it from [simple]", async () => {
  const serve = [
    {
      name: "maintainer",
      forge: ["maintainer"],
      tracker: { github: "maintainer" },
    },
  ];
  const w = setupWorld(
    [
      { name: "cheap", tiers: ["simple", "standard"], max: 2 },
      { name: "frontier", max: 0 },
    ],
    { serve },
  );
  setAssignedIssues(w, [
    {
      number: 30,
      assignee: "maintainer",
      labels: ["state:backlog", "task", "small", "area:core"],
    },
    {
      number: 31,
      assignee: "maintainer",
      labels: ["state:backlog", "task", "small", "area:core"],
    },
  ]);

  // First narrow cheap to [simple] only: a work_batch is standard and must wait.
  machineFile(
    w,
    [
      {
        ...account(w, "cheap", "cheap@example.com"),
        tiers: ["simple"],
        max: 2,
      },
      { ...account(w, "frontier", "frontier@example.com"), max: 0 },
    ],
    { serve },
    ["pickup"],
  );
  const blocked = await tick(w, true);
  const blockedLaunch = blocked.repos[0]?.launches[0];
  expect(blockedLaunch).toMatchObject({
    target: "#30",
    action: "pickup",
    outcome: "waits",
  });
  expect(blockedLaunch?.detail).toContain(
    "cheap (serves simple, not standard)",
  );

  // Now widen cheap to [simple, standard]: the work_batch pickup launches on cheap.
  machineFile(
    w,
    [
      {
        ...account(w, "cheap", "cheap@example.com"),
        tiers: ["simple", "standard"],
        max: 2,
      },
      { ...account(w, "frontier", "frontier@example.com"), max: 0 },
    ],
    { serve },
    ["pickup"],
  );
  const admitted = await tick(w, true);
  const admittedLaunch = admitted.repos[0]?.launches[0];
  expect(admittedLaunch).toMatchObject({
    target: "#30",
    action: "pickup",
    outcome: "launched",
    account: "cheap",
  });
  if (typeof admittedLaunch?.record === "string") {
    endPasses(w, 0);
    await waitFor("batch pickup to finish", () =>
      exitWritten(w, admittedLaunch.record as string),
    );
  }
});
