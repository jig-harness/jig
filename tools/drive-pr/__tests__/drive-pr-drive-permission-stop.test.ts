import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { exitClass } from "../../../packages/harness/src/skills/drive-pr/lib/status/exit-classes.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { lastStopEvent } from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import { MAILBOX_STOPPED_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { FAILING_RUN, state } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";
import {
  DORMANT_ARM,
  makeScratchRepo,
  PREV,
  REVIEWER_RUN,
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

import { parkArgs, parkRecord } from "./park-record-fixture.ts";

useDrivePrSuite();

const MAILBOX_PATH = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts",
);

const PERMISSION_EVENT = JSON.stringify({
  type: "error",
  error: {
    type: "unknown",
    message: "Cancelled a request for input this run cannot answer: Web Search",
  },
});

// A valid cancellation event whose long extra field pushes the line past the
// 16 KiB the old observer retained; the tool must still be recognized.
const OVERSIZED_PERMISSION_EVENT = JSON.stringify({
  type: "error",
  error: {
    type: "unknown",
    message: "Cancelled a request for input this run cannot answer: Web Search",
    response: { body: "x".repeat(64 * 1024) },
  },
});

it.each(["review", "conflict repair"])(
  "parks a headless %s permission stop with its account, tool and leftover edits",
  async (kind) => {
    const tree = makeScratchRepo(`permission-stop-${kind.replace(" ", "-")}`);
    const fixture =
      kind === "review"
        ? { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] }
        : {
            threads: [],
            checkRuns: [DORMANT_ARM],
            mergeable: "CONFLICTING",
            mergeStateStatus: "DIRTY",
          };
    const { dir, stateDir } = writeFixture(fixture, tree.dir);
    const home = mkdtempSync(join(tmpRoot, "permission-stop-"));
    const account = "provider:melious:abcdefabcdef";
    const pass = writeFakeProgram(
      join(dir, "opencode"),
      [
        "#!/usr/bin/env bun",
        'await Bun.write("leftover.txt", "unfinished");',
        `process.stdout.write(${JSON.stringify(OVERSIZED_PERMISSION_EVENT.slice(0, 40))});`,
        `console.log(${JSON.stringify(OVERSIZED_PERMISSION_EVENT.slice(40))});`,
        "console.log('later diagnostics '.repeat(4096));",
        "process.exit(1);",
      ].join("\n"),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--max-rounds", "1", "--", pass, "--pr-999"],
      tree.dir,
      {
        env: {
          HOME: home,
          USERPROFILE: home,
          JIG_LAUNCH: "",
          JIG_PROVIDER_IDENTITY: account,
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        },
      },
    );
    expectSpawnExit({ ...r, stdout: null }, 26);
    if (kind === "conflict repair")
      expect(r.stderr).toContain("Running conflict-resolution pass");
    expect(exitClass(26).class).toBe("re-armable");
    expect(r.stderr).toContain("Web Search");
    expect(r.stderr).toContain(account);
    expect(r.stderr).toContain("leftover.txt");
    const saved = await state(stateDir, ["get", "999"]);
    expectSpawnExit(saved, 0);
    expect(lastStopEvent(JSON.parse(saved.stdout).events)).toMatchObject({
      cause: "26",
      leftWork: true,
      probe: {
        state: "PASS_PERMISSION_REQUIRED",
        reason: expect.stringContaining(
          `on ${account} stopped because Web Search requested input`,
        ),
      },
    });
  },
  120_000,
);

it("applies the policy to a direct drive's actual OpenCode child", async () => {
  const tree = makeScratchRepo("manual-permission-policy");
  const { dir, stateDir } = writeFixture(
    { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
    tree.dir,
  );
  const pass = writeFakeProgram(
    join(dir, "opencode"),
    [
      "#!/usr/bin/env bun",
      'console.error("CHILD_CONFIG=" + JSON.stringify(process.env.OPENCODE_CONFIG_CONTENT));',
      "process.exit(1);",
    ].join("\n"),
  );
  const permissions = [
    { action: "shell", resource: "git push *", effect: "deny" },
    { action: "edit", resource: "sensitive/*", effect: "ask" },
    { action: "websearch", resource: "*", effect: "allow" },
  ] as const;
  const policies = [
    { action: "provider.use", resource: "melious", effect: "allow" },
    { action: "plugin.use", resource: "*", effect: "deny" },
  ];
  const providers = {
    melious: { settings: { baseURL: "https://example.test/v1" } },
  };
  const r = await runDriveIn(
    dir,
    stateDir,
    ["--no-head-sync", "--max-rounds", "1", "--", pass, "--pr-999"],
    tree.dir,
    {
      env: {
        OPENCODE_CONFIG_CONTENT: `{
// preserve JSONC and explicit restrictions
"providers":${JSON.stringify(providers)},"tools":{"write":false},"permission":{"bash":{"rm *":"deny"}},"permissions":${JSON.stringify(permissions)},"policies":${JSON.stringify(policies)},"websearch":true,}
`,
      },
    },
  );
  expectSpawnExit({ ...r, stdout: null }, 1);
  const line = r.stderr.split("\n").find((s) => s.startsWith("CHILD_CONFIG="));
  const child = Bun.JSONC.parse(
    JSON.parse(line?.slice("CHILD_CONFIG=".length) ?? "null"),
  ) as {
    providers: unknown;
    websearch: boolean;
    permissions: { action: string; resource: string; effect: string }[];
    policies: unknown[];
  };
  expect(child.providers).toEqual(providers);
  expect(child.websearch).toBe(false);
  expect(child.permissions[0]).toEqual({
    action: "*",
    resource: "*",
    effect: "deny",
  });
  const denied = { ...permissions[1], effect: "deny" };
  expect(child.permissions).toContainEqual(permissions[0]);
  expect(child.permissions.filter((p) => p.action === "shell")).toContainEqual({
    action: "shell",
    resource: "rm *",
    effect: "deny",
  });
  expect(
    child.permissions
      .filter((p) => p.action === "edit" && p.resource === "*")
      .at(-1)?.effect,
  ).toBe("deny");
  expect(child.permissions).toContainEqual(denied);
  expect(child.permissions.every((p) => p.effect !== "ask")).toBe(true);
  expect(
    child.permissions.filter((p) => p.action === "websearch").at(-1)?.effect,
  ).toBe("deny");
  expect(child.policies).toEqual(
    expect.arrayContaining([
      ...policies,
      { action: "tool.use", resource: "websearch:*", effect: "deny" },
    ]),
  );
}, 120_000);

for (const withReceipt of [false, true]) {
  it(`settles a permission-stopped CI diagnosis with receipt=${withReceipt}`, async () => {
    const tree = makeScratchRepo(`permission-diagnosis-${withReceipt}`);
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        head: tree.head,
        reviewedSha: tree.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
      },
      tree.dir,
    );
    const marker = join(dir, "first-diagnosis");
    const pass = writeFakeProgram(
      join(dir, "opencode"),
      [
        "#!/usr/bin/env bun",
        'if (process.env.DRIVE_PR_ROUND_TASK !== "ci-diagnose") process.exit(0);',
        'console.error("STARTED_DIAGNOSIS");',
        `const marker = Bun.file(${JSON.stringify(marker)});`,
        "const first = !(await marker.exists());",
        'await Bun.write(marker, "begun");',
        `if (!first || ${withReceipt}) await Bun.write(process.env.DRIVE_PR_CI_DIAGNOSIS_REPORT, JSON.stringify({diagnosis: "the fixture gate failed", issue: "#4321"}));`,
        "if (!first) process.exit(0);",
        `console.log(${JSON.stringify(PERMISSION_EVENT)});`,
        "process.exit(1);",
      ].join("\n"),
    );
    const args = ["--keep-draft", "--no-head-sync", "--", pass, "--pr-999"];
    const opts = { env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1" } };
    const first = await runDriveIn(dir, stateDir, args, tree.dir, opts);
    expectSpawnExit({ ...first, stdout: null }, 26);
    expect(first.stderr).toContain("STARTED_DIAGNOSIS");
    const second = await runDriveIn(dir, stateDir, args, tree.dir, opts);
    expectSpawnExit({ ...second, stdout: null }, 21);
    if (withReceipt) expect(second.stderr).not.toContain("STARTED_DIAGNOSIS");
    else expect(second.stderr).toContain("STARTED_DIAGNOSIS");
    expect(second.stderr).toContain("issue #4321. the fixture gate failed");
  }, 120_000);
}

it("hands back the open park from a permission-stopped CI diagnosis", async () => {
  const tree = makeScratchRepo("permission-diagnosis-park");
  const { dir, stateDir } = writeFixture(
    {
      threads: [],
      head: tree.head,
      reviewedSha: tree.head,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
    },
    tree.dir,
  );
  const key = "ci-diagnosis-filing";
  const parkCommand = [
    process.execPath,
    join(SCRIPTS, "drive-state.ts"),
    ...parkArgs(key, "finding", "human-decision"),
  ];
  const expectExitModule = join(
    import.meta.dir,
    "../../../lib/test-helpers/expect-spawn-exit.ts",
  );
  const question = parkRecord(
    "File the recurring CI cause as a tracker issue?",
    "human-decision",
  );
  const receipt = JSON.stringify({
    diagnosis: "the diagnosis requires a decision before filing",
    parked: key,
  });
  const pass = writeFakeProgram(
    join(dir, "opencode"),
    [
      "#!/usr/bin/env bun",
      `import { expectSpawnExit } from ${JSON.stringify(expectExitModule)};`,
      'if (process.env.DRIVE_PR_ROUND_TASK !== "ci-diagnose") process.exit(0);',
      `const parked = Bun.spawnSync(${JSON.stringify(parkCommand)}, { stdin: Buffer.from(${JSON.stringify(question)}), stdout: "pipe", stderr: "pipe" });`,
      "expectSpawnExit(parked, 0);",
      `await Bun.write(process.env.DRIVE_PR_CI_DIAGNOSIS_REPORT, ${JSON.stringify(receipt)});`,
      `console.log(${JSON.stringify(PERMISSION_EVENT)});`,
      "process.exit(1);",
    ].join("\n"),
  );
  const result = await runDriveIn(
    dir,
    stateDir,
    ["--keep-draft", "--no-head-sync", "--", pass, "--pr-999"],
    tree.dir,
    {
      env: {
        DRIVE_PR_CI_REPAIR_ROUNDS: "1",
        JIG__dispatch__person: "maintainer",
      },
    },
  );
  expectSpawnExit({ ...result, stdout: null }, DRIVE_EXIT.HITL_PARKED);
  const stored = await state(stateDir, ["get", "999"], tree.dir);
  expectSpawnExit(stored, 0);
  expect(JSON.parse(stored.stdout)).toMatchObject({
    parked: [expect.objectContaining({ key })],
    ciActions: expect.arrayContaining([
      expect.objectContaining({
        detail: expect.stringContaining(
          "the diagnosis requires a decision before filing",
        ),
      }),
    ]),
  });
}, 120_000);

it("does not charge a permission-stopped repair, so a re-arm retries the head", async () => {
  const tree = makeScratchRepo("permission-repair-charge");
  const { dir, stateDir } = writeFixture(
    {
      threads: [],
      head: tree.head,
      reviewedSha: tree.head,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
    },
    tree.dir,
  );
  const pass = writeFakeProgram(
    join(dir, "opencode"),
    [
      "#!/usr/bin/env bun",
      'if (process.env.DRIVE_PR_ROUND_TASK !== "ci-repair") process.exit(0);',
      'console.error("STARTED_REPAIR");',
      `console.log(${JSON.stringify(PERMISSION_EVENT)});`,
      "process.exit(1);",
    ].join("\n"),
  );
  const args = ["--keep-draft", "--no-head-sync", "--", pass, "--pr-999"];
  const opts = { env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1", JIG_LAUNCH: "" } };
  const first = await runDriveIn(dir, stateDir, args, tree.dir, opts);
  expectSpawnExit({ ...first, stdout: null }, 26);
  expect(first.stderr).toContain("STARTED_REPAIR");
  expect(first.stderr).not.toContain("Charged CI repair");
  const second = await runDriveIn(dir, stateDir, args, tree.dir, opts);
  expect(second.stderr).toContain("STARTED_REPAIR");
  expect(second.stderr).not.toContain("Running diagnosing CI repair");
}, 120_000);

it("names a manual drive's resolved account in a permission stop", async () => {
  const tree = makeScratchRepo("manual-permission-account");
  const { dir, stateDir } = writeFixture(
    { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
    tree.dir,
  );
  const pass = writeFakeProgram(
    join(dir, "opencode"),
    [
      "#!/usr/bin/env bun",
      `console.log(${JSON.stringify(PERMISSION_EVENT)});`,
      "process.exit(1);",
    ].join("\n"),
  );
  const account = "provider:melious:abcdefabcdef";
  const result = await runDriveIn(
    dir,
    stateDir,
    ["--no-head-sync", "--max-rounds", "1", "--", pass, "--pr-999"],
    tree.dir,
    { env: { JIG_PROVIDER_IDENTITY: account, JIG_LAUNCH: "" } },
  );
  expectSpawnExit({ ...result, stdout: null }, 26);
  expect(result.stderr).toContain(account);
}, 120_000);

it.each([
  ["alone", null, 26],
  ["with a stop sent during the pass", "stop", MAILBOX_STOPPED_EXIT],
] as const)(
  "gives back a permission-stopped backlog verification %s, so a re-arm verifies the head",
  async (_label, directive, expectedExit) => {
    const tree = makeScratchRepo(`permission-backlog-verify-${expectedExit}`);
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        head: tree.head,
        reviewedSha: tree.head,
        backlogEntries: [
          {
            fingerprint: "carried-permission-stop",
            path: "AGENTS.md",
            line: null,
            severity: "low",
            dimension: "maintainability",
            category: "drift",
            comment: "Verify that the current tree handles this finding.",
            redetection: "carried-forward",
            lastConfirmedSha: PREV,
            blocking: true,
          },
        ],
      },
      tree.dir,
    );
    const marker = join(dir, "first-verification");
    const pass = writeFakeProgram(
      join(dir, "opencode"),
      [
        "#!/usr/bin/env bun",
        `import { appendDirective } from ${JSON.stringify(MAILBOX_PATH)};`,
        'console.error("fixture task:", process.env.DRIVE_PR_ROUND_TASK);',
        `const marker = Bun.file(${JSON.stringify(marker)});`,
        "const first = !(await marker.exists());",
        'await Bun.write(marker, "begun");',
        `if (first) console.log(${JSON.stringify(PERMISSION_EVENT)});`,
        directive === null
          ? ""
          : `if (first) await appendDirective(process.env.DRIVE_PR_MAILBOX_DIR, "999", "test", ${JSON.stringify(directive)});`,
        "process.exit(1);",
      ].join("\n"),
    );
    const args = [
      "--keep-draft",
      "--no-head-sync",
      "--max-rounds",
      "1",
      "--",
      pass,
      "--pr-999",
    ];
    const opts = {
      env: { JIG_LAUNCH: "", DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox") },
    };
    const first = await runDriveIn(dir, stateDir, args, tree.dir, opts);
    expectSpawnExit({ ...first, stdout: null }, expectedExit);
    expect(first.stderr).toContain("fixture task: backlog-verify");
    const second = await runDriveIn(dir, stateDir, args, tree.dir, {
      env: { JIG_LAUNCH: "" },
    });
    expect(second.stderr).not.toContain("already had its verification pass");
    expect(second.stderr).toContain("fixture task: backlog-verify");
  },
  120_000,
);
