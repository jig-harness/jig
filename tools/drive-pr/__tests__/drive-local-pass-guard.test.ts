// Nobody watches a round that a local drive starts, so the guard has to know
// it as a drive pass. The person who started the drive, and every session of
// theirs in the same folder, is not one.
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { runLocalRoundAgent } from "../../../packages/harness/src/skills/drive-pr/lib/local/ledger-recovery.ts";
import { runLocalLoop } from "../../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { commandAgent } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/agent.ts";
import { sha256Digest } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/workspace.ts";
import {
  conflictingRepo,
  type FixtureRepo,
  gitIn,
  LOOP_OPTIONS,
  recordedForge,
  scratch,
  steppedClock,
} from "./drive-local-fixtures.ts";

const REPO = resolve(import.meta.dir, "../../..");
const HOOK = join(REPO, "plugin/hooks/turn-budget-guard.ts");
const ROUND_TASK = join(
  REPO,
  "packages/harness/src/skills/drive-pr/round-task.ts",
);
const MARK = "JIG_DRIVE_PASS_GUARD";
const SHIMS = "JIG_DRIVE_PASS_SHIM_DIR";

const PUSH_CALL = JSON.stringify({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "git push origin feature" },
});

/** The repository with a remote of its own that a push would reach. */
function pushableRepo(root: string): FixtureRepo {
  const repo = conflictingRepo(root);
  const remote = join(root, "remote.git");
  gitIn(root, "init", "-q", "--bare", remote);
  gitIn(repo.dir, "remote", "add", "origin", remote);
  return repo;
}

/**
 * A folder with a `claude` that tries, as a round's agent, the push the guard
 * refuses: through the hook Claude Code runs before a tool call, and from
 * inside a script. It records both answers and commits a repair.
 */
function probingClaude(root: string): { bin: string; seen: string } {
  const bin = join(root, "bin");
  const seen = join(root, "seen");
  mkdirSync(bin);
  mkdirSync(seen);
  writeFileSync(join(root, "call.json"), PUSH_CALL);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
printf '%s' "\${${MARK}-unset}" > '${seen}/mark'
printf '%s' "\${${SHIMS}-unset}" > '${seen}/shims'
cp "$${SHIMS}/config.json" '${seen}/config.json'
printf '%s' "\${DRIVE_PR_TARGET-unset}" > '${seen}/target'
JIG_TURN_BUDGET=0 '${process.execPath}' '${HOOK}' < '${root}/call.json' 2> '${seen}/hook.err'
printf '%s' "$?" > '${seen}/hook'
git push -q origin HEAD:refs/heads/from-the-round 2> '${seen}/push.err'
printf '%s' "$?" > '${seen}/push'
echo fixed > fix.txt
git add fix.txt && git commit -q -m 'fix the failing check'
echo '{"result":"repaired","usage":{"input_tokens":3,"output_tokens":2}}'
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  return { bin, seen };
}

const read = (seen: string, name: string): string =>
  readFileSync(join(seen, name), "utf8");

function expectGuardedRound(seen: string, repo: FixtureRepo): void {
  expect(read(seen, "mark")).toBe("1");
  expect(read(seen, "hook")).toBe("2");
  expect(read(seen, "hook.err")).toContain("refusing direct git push");
  expect(read(seen, "push")).toBe("2");
  expect(read(seen, "push.err")).toContain("refusing direct git push");
  // The shims are bound to this round's pull request and folder; the agent is
  // not told that a driver's pass runs.
  const bound = JSON.parse(read(seen, "config.json"));
  expect(bound.drivenPr).toBe("42");
  expect(bound.drivenWorktree).toBe(realpathSync(repo.dir));
  expect(read(seen, "target")).toBe("unset");
  // The round's shims go with it.
  expect(read(seen, "shims")).not.toBe("unset");
  expect(existsSync(read(seen, "shims"))).toBe(false);
}

/** What a session a person starts by hand in `cwd` gets for the same push. */
function expectUnguardedSession(cwd: string, branch: string): void {
  expect(process.env[MARK]).toBeUndefined();
  expect(process.env[SHIMS]).toBeUndefined();
  const hook = Bun.spawnSync([process.execPath, HOOK], {
    cwd,
    env: { ...process.env, JIG_TURN_BUDGET: "0" },
    stdin: Buffer.from(PUSH_CALL),
  });
  expectSpawnExit(hook, 0, "the hook in a person's own session");
  gitIn(cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
}

const failing = {
  checkName: "unit tests",
  provider: "github-actions" as const,
  runId: "9001",
  runAttempt: 1,
};

/** One local loop whose first read has a failed check, wired as `drive-local.ts` wires it. */
async function localDrive(
  root: string,
  repo: FixtureRepo,
  agent: Parameters<typeof commandAgent>[1],
) {
  const clock = steppedClock();
  const forge = recordedForge(repo, [{ failedChecks: [failing] }, {}, {}]);
  const outcome = await runLocalLoop(
    { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
    {
      forge,
      records: localRecords({
        stateDir: join(root, "state", "clone"),
        pr: LOOP_OPTIONS.pr,
        actor: "fixture-tree",
        worktree: repo.dir,
        mailboxDir: join(root, "mailbox"),
      }),
      task: { agent: commandAgent(clock.nowMs, agent), nowMs: clock.nowMs },
      clock,
      log: () => undefined,
    },
  );
  return { outcome, forge };
}

describe.skipIf(
  skipsOnWindows(
    "powershell",
    "the stand-in agent and the process-boundary PATH shims are POSIX shell scripts",
  ),
)("a local drive's round and the drive pass guard", () => {
  test("the round is a guarded pass, and a person's session in the same folder is not", async () => {
    const root = scratch("drive-local-guard-");
    const repo = pushableRepo(root);
    const { bin, seen } = probingClaude(root);
    const { outcome, forge } = await localDrive(root, repo, {
      runner: async ([, ...args], options) => {
        const round = runLocalRoundAgent(
          [join(bin, "claude"), ...args],
          options,
          () => undefined,
        );
        expectUnguardedSession(repo.dir, "beside-the-round");
        return round;
      },
    });
    expectGuardedRound(seen, repo);
    // The loop publishes the round itself, so the guard may not reach it.
    expect(outcome.state).toBe("CONVERGED");
    expect(forge.calls).toContain("push feature");
    expectUnguardedSession(repo.dir, "after-the-round");
    expect(
      gitIn(join(root, "remote.git"), "for-each-ref", "--format=%(refname)"),
    ).toBe("refs/heads/after-the-round\nrefs/heads/beside-the-round");
  });

  test("round-task.ts starts its agent as a guarded pass", () => {
    const root = scratch("round-task-guard-");
    const repo = pushableRepo(root);
    const { bin, seen } = probingClaude(root);
    const snapshotRef = join(root, "snapshot.json");
    writeFileSync(snapshotRef, "{}");
    const order = {
      kind: "ci.repair",
      v: 1,
      id: "local-example.widgets-42-r1-o1",
      payload: {
        workId: "local-example.widgets-42-r1",
        attempt: 1,
        authorityGeneration: 1,
        repo: "example/widgets",
        prNumber: 42,
        branch: "feature",
        headSha: repo.head,
        failedChecks: ["unit tests"],
        snapshot: {
          mode: "file-ref",
          snapshotDigest: sha256Digest("{}"),
          evidenceRevision: 1,
          snapshotRef,
        },
        execution: {
          workspaceRef: repo.dir,
          outputDir: "r1",
          procedure: "ci.repair",
          model: LOOP_OPTIONS.model,
          deadlineAtMs: Date.now() + 60_000,
        },
        publicationMode: "proposal-only",
      },
    };
    const ran = Bun.spawnSync(
      [process.execPath, ROUND_TASK, "--output-root", join(root, "out")],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        },
        stdin: Buffer.from(JSON.stringify(order)),
      },
    );
    expectSpawnExit(ran, 0, "round-task.ts");
    expect(JSON.parse(ran.stdout.toString()).kind).toBe("ci.proposed");
    expectGuardedRound(seen, repo);
  });

  test("a round whose shims cannot be installed starts no agent and says why", async () => {
    const root = scratch("drive-local-unguarded-");
    const repo = conflictingRepo(root);
    let started = 0;
    const before = process.env.TMPDIR;
    process.env.TMPDIR = join(root, "missing");
    try {
      const { outcome } = await localDrive(root, repo, {
        runner: async () => {
          started += 1;
          throw new Error("an unguarded round was started");
        },
      });
      expect(outcome.state).toBe("HITL_PARKED");
      expect(outcome.reason).toContain("refusing to start the round");
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(started).toBe(0);
  });
});
