import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { budgetPath } from "../../../../plugin/shared/outbound/budget.ts";
import { ledgerReport } from "../../../../plugin/shared/outbound/ledger.ts";
import { EXIT_OF_CLASS } from "../../../../packages/harness/src/skills/do-item/tracker.ts";
import { cli } from "./claim-cli.ts";

const committed = "dispatch:\n  identity: factory-bot\n  states: [todo]\n";

test("start reads a batch on stdin and keeps going after refusing a closed issue", async () => {
  const result = await cli([], [], undefined, {
    committed,
    command: "start",
    args: ["--stdin", "--to", "factory"],
    stdin: "#9\n#5\n",
    blockers: [{ number: 9, state: "CLOSED" }],
  });
  expectSpawnExit(result, 3);
  expect(JSON.parse(result.stdout)).toMatchObject([
    { issue: "#9", outcome: "refused", assigned: false, moved: false },
    {
      issue: "#5",
      outcome: "started",
      to: "factory-bot",
      assignedBy: "writer",
    },
  ]);
  expect(result.writes).toEqual(["TrackerAddAssignee"]);
});

test("start takes dispatch policy and GitHub issue routing from the pinned remote", async () => {
  const result = await cli([], [], undefined, {
    committed,
    committedConfig:
      "issue_tracker:\n  adapter: github\n  facets:\n    type: { store: label }\n    priority: { store: label }\n    size: { store: label }\n" +
      committed,
    overlay: "repository:\n  remote: fork\n",
    fork: { pinned: true },
    command: "start",
    args: ["#5", "--to", "factory"],
  });
  expectSpawnExit(result, 0);
  expect(JSON.parse(result.stdout)).toMatchObject([
    { issue: "#5", outcome: "started", to: "factory-bot" },
  ]);
  expect(result.writes).toEqual(["TrackerAddAssignee"]);
});

test("start refuses an ambiguous policy remote before contacting the tracker", async () => {
  const seen: string[] = [];
  const result = await cli([], [], undefined, {
    committed,
    overlay: "repository:\n  remote: fork\n",
    fork: { pinned: false },
    command: "start",
    args: ["#5", "--to", "factory"],
    seen,
  });
  expectSpawnExit(result, 3);
  expect(result.stderr).toContain("jig.policyRemote");
  expect(seen).toEqual([]);
});

test("start accepts the host's served tracker identity and refuses others before tracker calls", async () => {
  const jig = mkdtempSync(join(tmpdir(), "jig-start-host-"));
  try {
    writeFileSync(
      join(jig, "dispatch.yaml"),
      [
        "repositories: []",
        "serve:",
        "  - name: Served",
        "    forge: [served]",
        "    tracker: { github: served }",
        "",
      ].join("\n"),
    );
    const seen: string[] = [];
    const base = {
      committed,
      command: "start" as const,
      env: { JIG_HOME: jig },
      seen,
    };
    const refusal = await cli([], [], undefined, {
      ...base,
      args: ["#5", "--to", "stranger"],
    });
    expectSpawnExit(refusal, 3);
    expect(seen).toEqual([]);
    const success = await cli([], [], undefined, {
      ...base,
      args: ["#5", "--to", "SERVED"],
    });
    expectSpawnExit(success, 0);
    expect(JSON.parse(success.stdout)).toMatchObject([
      { issue: "#5", outcome: "started", to: "served", assignedBy: "writer" },
    ]);
  } finally {
    rmSync(jig, { recursive: true, force: true });
  }
});

test("start refuses without a refreshed default branch before contacting the tracker", async () => {
  const seen: string[] = [];
  const result = await cli([], [], undefined, {
    committed,
    command: "start",
    args: ["#5", "--to", "factory"],
    unfetchable: true,
    seen,
  });
  expectSpawnExit(result, 3);
  expect(result.stderr).toMatch(/fetch|refresh/);
  expect(seen).toEqual([]);
});

test("start reports a governed tracker failure through the command's exit and cost ledger", async () => {
  const userHome = mkdtempSync(join(tmpdir(), "jig-start-budget-"));
  try {
    const result = await cli([], [], undefined, {
      committed,
      command: "start",
      args: ["#10", "#5", "--to", "factory"],
      inaccessible: 10,
      assignmentCost: 1,
      env: {
        HOME: userHome,
        USERPROFILE: userHome,
        JIG_OUTBOUND_CALLER: "test-start",
      },
    });
    expectSpawnExit(result, EXIT_OF_CLASS["server-fault"]);
    expect(JSON.parse(result.stdout)).toMatchObject([
      { issue: "#10", outcome: "failed", failure: "server-fault" },
      { issue: "#5", outcome: "started", assignedBy: "writer" },
    ]);
    const { rows } = ledgerReport({
      path: budgetPath(userHome),
      caller: "test-start",
    });
    const read = rows.find((row) => row.operation === "TrackerIssue");
    expect(read?.failures["server-fault"]).toBeGreaterThan(0);
    expect(
      rows.find((row) => row.operation === "TrackerAddAssignee"),
    ).toMatchObject({
      requests: 1,
      cost: 1,
      unit: "points",
    });
  } finally {
    rmSync(userHome, { recursive: true, force: true });
  }
});
