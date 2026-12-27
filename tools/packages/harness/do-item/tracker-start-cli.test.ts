import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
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

test("the fixture's git never comes back to itself through a pass-guard shim", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-start-guard-"));
  const shim = join(root, "jig-pass-guard-test");
  const looped = join(root, "looped");
  mkdirSync(shim);
  for (const file of ["config.json", "bunfig.toml"])
    writeFileSync(join(shim, file), "");
  // Searches PATH past its own directory, as the guard does. A red run stops
  // at the fifth nested start.
  writeFakeProgram(
    join(shim, "git"),
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { delimiter } from "node:path";
const depth = Number(process.env.GUARD_DEPTH ?? 0) + 1;
if (depth > 4) {
  writeFileSync(${JSON.stringify(looped)}, "");
  process.exit(99);
}
const tool = "git";
const PATH = process.env.PATH.split(delimiter).filter((dir) => dir !== ${JSON.stringify(shim)}).join(delimiter);
const child = Bun.spawnSync([Bun.which(tool, { PATH }), ...process.argv.slice(2)], {
  env: { ...process.env, GUARD_DEPTH: String(depth) },
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(child.exitCode ?? 1);
`,
  );
  try {
    // Its own process: a lookup that names no PATH reads the one a process began with.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { cli } from ${JSON.stringify(join(import.meta.dir, "claim-cli.ts"))};
const { exitCode, stdout, stderr } = await cli([], [], undefined, ${JSON.stringify(
          { committed, command: "start", args: ["#5", "--to", "factory"] },
        )});
console.log(stdout);
console.error(stderr);
process.exit(exitCode);`,
      ],
      {
        env: {
          ...process.env,
          PATH: [shim, process.env.PATH].join(delimiter),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(existsSync(looped)).toBe(false);
    expectSpawnExit({ stdout, stderr, exitCode }, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("start takes dispatch policy and GitHub issue routing from the pinned remote", async () => {
  const result = await cli([], [], undefined, {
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

/** `start` on a Linear repository whose host's user file holds `user`, and the requests it sent. */
async function linearStart(user: string, env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "jig-start-linear-"));
  try {
    const log = join(home, "seen");
    writeFileSync(log, "");
    writeFileSync(join(home, "jig.yaml"), user);
    writeFileSync(
      join(home, "dispatch.yaml"),
      `credential_command: ${JSON.stringify([process.execPath, "-e", "process.stdout.write('resolved-' + process.argv.at(-1).split('/').at(-1))"])}\n`,
    );
    const result = await cli([], [], undefined, {
      committedConfig: `issue_tracker:\n  adapter: linear\n  team: ENG\n${committed}`,
      command: "start",
      args: ["ENG-5", "--to", "factory"],
      env: {
        JIG_HOME: home,
        JIG_USER_LAYER: "",
        LINEAR_API_KEY: "personal-key",
        LINEAR_SEEN: log,
        BUN_OPTIONS: `--preload=${join(import.meta.dir, "fixtures", "linear-start-preload.ts")}`,
        ...env,
      },
    });
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout)).toMatchObject([
      { issue: "ENG-5", outcome: "started", moved: true, state: "Todo" },
    ]);
    return readFileSync(log, "utf8").trim().split("\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const hostFile =
  "issue_tracker:\n  states:\n    todo: Host Todo\n  linear:\n    app:\n      client_id: op://vault/app/id\n      client_secret: op://vault/app/secret\n";

test("start reads on the host's Linear application, writes on the personal key and keeps the branch's states", async () => {
  const seen = await linearStart(hostFile);
  expect(seen).toContain("application TrackerPoolIssue");
  expect(seen).toContain("application TrackerStates");
  expect(seen).toContain("personal TrackerUsers");
  expect(seen).toContain("personal TrackerUpdate Todo");
});

test("start sends every Linear call on the personal key with the user layer off", async () => {
  const seen = await linearStart(hostFile, { JIG_USER_LAYER: "off" });
  expect(seen).toContain("personal TrackerPoolIssue");
  expect(seen.filter((line) => line.startsWith("application"))).toEqual([]);
});
