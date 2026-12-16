/**
 * Unit & integration tests for `jig worker` policy enforcement, default-branch
 * `dispatch.allowed_providers` trust boundary, `jig worker check` without
 * credential resolution, slot-cap enforcement coordinated with `state.sqlite`,
 * and `liveness.ts`-backed stale-lease recovery.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { parseMachineConfigText } from "../../dispatch/lib/machine-config.ts";
import { dispatchCap } from "../../dispatch/lib/accounts.ts";
import { writeRecord, type LaunchRecord } from "../../dispatch/lib/launches.ts";
import { closeStateDb, statePath } from "../../dispatch/lib/state.ts";
import { writeWall } from "../../dispatch/lib/walls.ts";
import { lockIdentity, thisHost } from "../../shared/liveness.ts";
import { currentIso, currentMs, isoFromMs } from "../../shared/time.ts";
import {
  leasesDir,
  readActiveLeases,
  readDispatchSlots,
  tryAcquireLease,
} from "../leases.ts";
import {
  evaluateRoleAdmission,
  readDefaultBranchAllowList,
  resolveRepoContext,
} from "../policy.ts";
import { checkWorkerCommand } from "../runner.ts";
import { WORKER_EXITS } from "../types.ts";

const tempDirs: string[] = [];

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined)
    throw new Error(`expected ${label} to be defined`);
  return value;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-policy-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function gitSync(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(res, 0, `git ${args.join(" ")}`);
  return res.stdout.toString();
}

/** Create a bare origin + cloned repo whose default branch holds `jigYaml` (or none when `null`). */
function makeClonedRepo(
  baseDir: string,
  jigYaml: string | null,
  options: { symlinkConfig?: boolean; unsetOriginHead?: boolean } = {},
): string {
  const origin = join(baseDir, "origin.git");
  const seed = join(baseDir, "seed");
  const clone = join(baseDir, "repo");
  mkdirSync(seed, { recursive: true });
  gitSync(baseDir, "init", "-q", "--bare", "-b", "main", origin);
  gitSync(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.ts"), "export const a = 1;\n");
  if (options.symlinkConfig) {
    mkdirSync(join(seed, ".config"), { recursive: true });
    writeFileSync(join(seed, "target.yaml"), jigYaml ?? "");
    symlinkSync("../target.yaml", join(seed, ".config/jig.yaml"));
  } else if (jigYaml !== null) {
    mkdirSync(join(seed, ".config"), { recursive: true });
    writeFileSync(join(seed, ".config/jig.yaml"), jigYaml);
  }
  gitSync(seed, "add", "-A");
  gitSync(seed, "commit", "-q", "-m", "seed");
  gitSync(seed, "push", "-q", origin, "main");
  gitSync(baseDir, "clone", "-q", origin, clone);
  if (options.unsetOriginHead) {
    gitSync(clone, "remote", "set-head", "origin", "-d");
  }
  return clone;
}

function makeMachine(dir: string, extra = "") {
  const credBin = join(dir, "cred.sh");
  const sentinel = join(dir, "cred-was-called");
  writeFileSync(
    credBin,
    `#!/bin/sh\ntouch "${sentinel}"\nprintf 'sk-test-credential-0123456789'\n`,
  );
  chmodSync(credBin, 0o755);
  const yaml = `
credential_command: [${credBin}]
accounts:
  - name: sub-claude
    vendor: claude
    config_dir: ${join(dir, "claude-sub")}
    identity: user@example.com
    max_per_account: 2
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", per_run: "1.00", timezone: UTC }
    max_per_account: 2
workers:
  max_concurrency: 2
  roles:
    scout:
      account: router
    subscout:
      account: sub-claude
${extra}
`;
  const parsed = parseMachineConfigText(yaml, join(dir, "dispatch.yaml"));
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  const machineFile = join(dir, "dispatch.yaml");
  writeFileSync(machineFile, yaml);
  return { machine: parsed.value, machineFile, sentinel };
}

describe("default-branch dispatch.allowed_providers trust boundary", () => {
  test("admits allowed provider from origin/HEAD and ignores PR-head / working-tree tampering", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(
      dir,
      "dispatch:\n  allowed_providers: [anthropic]\n",
    );
    // Tamper working tree & a checked-out PR branch to add openrouter.
    gitSync(repo, "checkout", "-q", "-b", "pr-head");
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "dispatch:\n  allowed_providers: [anthropic, openrouter]\n",
    );
    gitSync(repo, "add", ".config/jig.yaml");
    gitSync(repo, "commit", "-q", "-m", "widen allow list on PR branch");

    const { machine } = makeMachine(dir);
    const repoCtx = await resolveRepoContext(repo);
    expect(repoCtx.ok).toBe(true);
    if (!repoCtx.ok) return;

    const res = await evaluateRoleAdmission({
      role: "scout",
      machine,
      repoContext: repoCtx.value,
      stateDir: join(dir, "worker-state"),
      dispatchRoot: join(dir, "dispatch-state"),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("provider-not-allowed");
  });

  test("falls back to origin/main when origin/HEAD is unset", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(
      dir,
      "dispatch:\n  allowed_providers: [openrouter]\n",
      { unsetOriginHead: true },
    );
    const allow = await readDefaultBranchAllowList(repo, "owner/repo");
    expect(allow.ok).toBe(true);
    if (allow.ok) expect(allow.value.providers).toEqual(["openrouter"]);
  });

  test("fails closed (policy-unreadable) on no remote, malformed YAML, or symlinked config", async () => {
    const dir = makeTempDir();
    const localOnly = join(dir, "local-only");
    mkdirSync(localOnly);
    gitSync(localOnly, "init", "-q", "-b", "main");
    writeFileSync(join(localOnly, "a.ts"), "export const a = 1;\n");
    gitSync(localOnly, "add", "-A");
    gitSync(localOnly, "commit", "-q", "-m", "init");
    const noRemote = await readDefaultBranchAllowList(localOnly, localOnly);
    expect(noRemote.ok).toBe(false);
    if (!noRemote.ok) expect(noRemote.failure.code).toBe("policy-unreadable");

    const badYamlDir = makeTempDir();
    const badRepo = makeClonedRepo(badYamlDir, "dispatch: [unclosed\n");
    const bad = await readDefaultBranchAllowList(badRepo, "owner/repo");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.failure.code).toBe("policy-unreadable");

    const symDir = makeTempDir();
    const symRepo = makeClonedRepo(
      symDir,
      "dispatch:\n  allowed_providers: [openrouter]\n",
      { symlinkConfig: true },
    );
    const sym = await readDefaultBranchAllowList(symRepo, "owner/repo");
    expect(sym.ok).toBe(false);
    if (!sym.ok) expect(sym.failure.code).toBe("policy-unreadable");

    // Secondary remote HEAD cannot override origin when origin/HEAD is unset;
    // ambiguous origin/main + origin/master at different commits fails closed.
    const forkDir = makeTempDir();
    const forkRepo = makeClonedRepo(
      forkDir,
      "dispatch:\n  allowed_providers: [anthropic]\n",
      { unsetOriginHead: true },
    );
    const evilBare = join(forkDir, "evil.git");
    gitSync(forkDir, "init", "--bare", "-q", evilBare);
    const evilSeed = join(forkDir, "evil-seed");
    mkdirSync(join(evilSeed, ".config"), { recursive: true });
    gitSync(evilSeed, "init", "-q", "-b", "main");
    writeFileSync(
      join(evilSeed, ".config", "jig.yaml"),
      "dispatch:\n  allowed_providers: [openrouter]\n",
    );
    gitSync(evilSeed, "add", "-A");
    gitSync(evilSeed, "commit", "-q", "-m", "evil");
    gitSync(evilSeed, "remote", "add", "origin", evilBare);
    gitSync(evilSeed, "push", "-q", "origin", "main");
    gitSync(forkRepo, "remote", "add", "fork", evilBare);
    gitSync(forkRepo, "fetch", "-q", "fork");
    gitSync(
      forkRepo,
      "symbolic-ref",
      "refs/remotes/fork/HEAD",
      "refs/remotes/fork/main",
    );

    // Must still read origin/main ([anthropic]), never fork/HEAD ([openrouter]).
    const fromOrigin = await readDefaultBranchAllowList(forkRepo, "owner/repo");
    expect(fromOrigin.ok).toBe(true);
    if (fromOrigin.ok)
      expect(fromOrigin.value.providers).toEqual(["anthropic"]);

    // Adding a divergent origin/master while origin/HEAD is unset must fail closed.
    gitSync(
      forkRepo,
      "update-ref",
      "refs/remotes/origin/master",
      "refs/remotes/fork/main",
    );
    const ambiguous = await readDefaultBranchAllowList(forkRepo, "owner/repo");
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.failure.code).toBe("policy-unreadable");
  });

  test("applies default subscription-only rule when .config/jig.yaml is absent on default branch", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(dir, null);
    const { machine } = makeMachine(dir);
    const repoCtx = await resolveRepoContext(repo);
    expect(repoCtx.ok).toBe(true);
    if (!repoCtx.ok) return;

    const providerRole = await evaluateRoleAdmission({
      role: "scout",
      machine,
      repoContext: repoCtx.value,
      stateDir: join(dir, "wstate"),
      dispatchRoot: join(dir, "dstate"),
    });
    expect(providerRole.ok).toBe(false);
    if (!providerRole.ok)
      expect(providerRole.code).toBe("provider-not-allowed");

    const subRole = await evaluateRoleAdmission({
      role: "subscout",
      machine,
      repoContext: repoCtx.value,
      stateDir: join(dir, "wstate"),
      dispatchRoot: join(dir, "dstate"),
    });
    expect(subRole.ok).toBe(true);
  });
});

describe("jig worker check and admission gates", () => {
  test("check reports availability without executing credential_command or creating state.sqlite", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(
      dir,
      "dispatch:\n  allowed_providers: [openrouter]\n",
    );
    const { machineFile, sentinel } = makeMachine(dir);
    const dispatchRoot = join(dir, "dispatch-state");
    const stateDir = join(dir, "worker-state");

    const { exitCode, result } = await checkWorkerCommand({
      role: "scout",
      dir: repo,
      json: true,
      machineFile,
      stateDir,
      dispatchRoot,
    });
    expect(exitCode).toBe(WORKER_EXITS.OK);
    expect(result?.available).toBe(true);
    expect(result?.account).toBe("router");
    expect(result?.provider).toBe("openrouter");
    expect(result?.available_slots).toBe(2);
    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(statePath(dispatchRoot))).toBe(false);
    expect(existsSync(join(stateDir, "telemetry.jsonl"))).toBe(false);
    // check must be strictly side-effect-free (no leases dir or lock file created).
    expect(existsSync(leasesDir(stateDir))).toBe(false);
  });

  test("check returns exit 3 (wall-active) when account has an active wall", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(
      dir,
      "dispatch:\n  allowed_providers: [openrouter]\n",
    );
    const { machine, machineFile } = makeMachine(dir);
    const dispatchRoot = join(dir, "dispatch-state");
    const nowMs = currentMs();
    const router = machine.accounts.find((a) => a.name === "router");
    expect(router).toBeDefined();
    if (router !== undefined) {
      writeWall(
        {
          account: router.name,
          vendor: router.vendor,
          configDir: router.configDir,
          resetAt: isoFromMs(nowMs + 3_600_000),
          source: "test-wall",
        },
        dispatchRoot,
      );
    }

    const { exitCode, result } = await checkWorkerCommand({
      role: "scout",
      dir: repo,
      machineFile,
      stateDir: join(dir, "worker-state"),
      dispatchRoot,
      nowMs,
    });
    expect(exitCode).toBe(WORKER_EXITS.REFUSED);
    expect(result?.reason_code).toBe("wall-active");
  });

  test("check returns exit 3 (spend-cap-exceeded) when pay-per-token daily cap is spent", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(
      dir,
      "dispatch:\n  allowed_providers: [openrouter]\n",
    );
    const { machine, machineFile } = makeMachine(dir);
    const router = must(
      machine.accounts.find((a) => a.name === "router"),
      "router account",
    );
    const nowMs = currentMs();
    // Reserve the full $10.00 daily cap in a subprocess-isolated ledger via spend check.
    const budgetTest = Bun.spawnSync(
      [
        "bun",
        "-e",
        `
        import { reservePass } from "${join(import.meta.dir, "../../shared/outbound/provider-budget.ts")}";
        import { checkWorkerCommand } from "${join(import.meta.dir, "../runner.ts")}";
        reservePass({
          launch: "spend-fill-1",
          account: ${JSON.stringify(router.identity)},
          provider: "openrouter",
          stage: "Pickup",
          item: "#1",
          repository: "owner/repo",
          reservedMicros: 10_000_000,
          zone: "UTC",
          at: ${nowMs},
          capMicros: 10_000_000,
        });
        const res = await checkWorkerCommand({
          role: "scout",
          dir: ${JSON.stringify(repo)},
          machineFile: ${JSON.stringify(machineFile)},
          stateDir: ${JSON.stringify(join(dir, "worker-state"))},
          dispatchRoot: ${JSON.stringify(join(dir, "dispatch-state"))},
          nowMs: ${nowMs},
        });
        console.log(JSON.stringify({ exitStatus: res.exitCode, code: res.result?.reason_code }));
        `,
      ],
      {
        cwd: repo,
        env: { ...process.env, HOME: dir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(budgetTest, 0, "spend cap probe");
    const out = JSON.parse(budgetTest.stdout.toString().trim()) as {
      exitStatus: number;
      code: string;
    };
    expect(out.exitStatus).toBe(WORKER_EXITS.REFUSED);
    expect(out.code).toBe("spend-cap-exceeded");
  });
});

describe("slot leases, state.sqlite coordination, and stale-lease recovery", () => {
  test("enforces max_per_account across live dispatcher launches + worker leases, and reaps stale dead leases", async () => {
    const dir = makeTempDir();
    const repo = makeClonedRepo(
      dir,
      "dispatch:\n  allowed_providers: [openrouter]\n",
    );
    const { machine, machineFile } = makeMachine(dir);
    const dispatchRoot = join(dir, "dispatch-state");
    const stateDir = join(dir, "worker-state");
    const router = must(
      machine.accounts.find((a) => a.name === "router"),
      "router account",
    );

    // Seed 1 pending dispatcher launch on `router` in `state.sqlite` (max_per_account is 2 -> 1 slot left).
    const launch: LaunchRecord = {
      version: 1,
      id: "2026-12-12T10-00-00Z-pickup-abcd1234",
      token: "test-token",
      action: "pickup",
      repo: "owner/repo",
      repoPath: repo,
      pr: null,
      item: "#1",
      account: router.name,
      vendor: "claude",
      configDir: router.configDir,
      facts: "test",
      wallBackoffMs: 3_600_000,
      createdAt: currentIso(),
      replaces: null,
      workspace: null,
      attempts: [],
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
    };
    writeRecord(launch, dispatchRoot);
    closeStateDb(dispatchRoot);

    // Write a stale lease from an earlier boot (provably dead) -> must be auto-reaped.
    const lDir = leasesDir(stateDir);
    mkdirSync(lDir, { recursive: true });
    const here = thisHost();
    writeFileSync(
      join(lDir, "stale-dead.json"),
      JSON.stringify({
        version: 1,
        id: "stale-dead",
        run_id: "old-run",
        brief_id: "01-a",
        role: "scout",
        account: router.name,
        acquired_at: currentIso(),
        holder: {
          hostId: here.hostId,
          host: here.host,
          bootId: here.bootId ? `${here.bootId}-previous-boot` : "",
          pid: 999_999_999,
          start: "Mon Jan  1 00:00:00 2000",
        },
      }),
    );

    const activeBefore = readActiveLeases(stateDir, true);
    expect(activeBefore.total).toBe(0);
    expect(existsSync(join(lDir, "stale-dead.json"))).toBe(false);

    // Acquire the 1 remaining slot on `router` (dispatch=1 + worker=1 == max_per_account 2).
    const dispatchHeld = new Map([[router.name, 1]]);
    const lease1 = tryAcquireLease({
      stateDir,
      runId: "run-1",
      briefId: "01-a",
      role: "scout",
      candidates: [router],
      hostMaxConcurrency: 4,
      roleMaxConcurrency: 4,
      dispatchHeldByAccount: dispatchHeld,
    });
    expect(lease1.ok).toBe(true);

    // Second acquire must fail (capacity exhausted).
    const lease2 = tryAcquireLease({
      stateDir,
      runId: "run-1",
      briefId: "02-b",
      role: "scout",
      candidates: [router],
      hostMaxConcurrency: 4,
      roleMaxConcurrency: 4,
      dispatchHeldByAccount: dispatchHeld,
    });
    expect(lease2.ok).toBe(false);

    // `check` also reports `capacity-exhausted` (exit 3) while slot is held.
    const { exitCode: exhaustedExit, result: exhaustedResult } =
      await checkWorkerCommand({
        role: "scout",
        dir: repo,
        machineFile,
        stateDir,
        dispatchRoot,
      });
    expect(exhaustedExit).toBe(WORKER_EXITS.REFUSED);
    expect(exhaustedResult?.reason_code).toBe("capacity-exhausted");

    // Release lease -> slot is free again.
    if (lease1.ok) lease1.lease.release();
    const { exitCode: freedExit, result: freedResult } =
      await checkWorkerCommand({
        role: "scout",
        dir: repo,
        machineFile,
        stateDir,
        dispatchRoot,
      });
    expect(freedExit).toBe(WORKER_EXITS.OK);
    expect(freedResult?.available_slots).toBe(1);

    // Ensure a live lease held by this process is counted properly.
    writeFileSync(
      join(lDir, "live-check.json"),
      JSON.stringify({
        version: 1,
        id: "live-check",
        run_id: "run-live",
        brief_id: "01-live",
        role: "scout",
        account: router.name,
        acquired_at: currentIso(),
        holder: lockIdentity(process.pid),
      }),
    );
    expect(readActiveLeases(stateDir, true).total).toBe(1);
    rmSync(join(lDir, "live-check.json"), { force: true });
  });

  test("counts a live host driver no launch record accounts for, as dispatch does", async () => {
    const dir = makeTempDir();
    const { machine } = makeMachine(dir);
    const router = must(
      machine.accounts.find((a) => a.name === "router"),
      "router account",
    );
    const slots = await readDispatchSlots(
      machine.accounts,
      join(dir, "dispatch-state"),
      {
        ok: true,
        value: [
          {
            clone: "clone",
            pr: 1,
            pid: process.pid,
            host: "here",
            worktree: null,
            log: null,
            since: currentIso(),
            identity: router.identity,
            vendor: router.vendor as "claude",
          },
        ],
      },
    );
    expect(slots.unreadable).toBe(false);
    expect(slots.heldByAccount.get(router.name)).toBe(1);
  });

  test("a worker burst takes the slots reserved for it at the dispatch ceiling", () => {
    const stateDir = makeTempDir();
    const account = {
      name: "shared",
      vendor: "claude",
      configDir: join(stateDir, "shared"),
      identity: "shared@example.invalid",
      maxPerAccount: 4,
      reserveForWorkers: 2,
    };
    // The reservation is what lowers dispatch's ceiling to two slots; with
    // none reserved, a dispatcher that filled the account leaves the burst
    // nothing, so the burst's outcome follows this number.
    expect(dispatchCap(account)).toBe(2);
    const { reserveForWorkers: _none, ...unreserved } = account;
    expect(dispatchCap(unreserved)).toBe(4);
    const dispatchHeld = new Map([[account.name, dispatchCap(account)]]);
    const acquire = (briefId: string) =>
      tryAcquireLease({
        stateDir,
        runId: "burst",
        briefId,
        role: "scout",
        candidates: [account],
        hostMaxConcurrency: 4,
        roleMaxConcurrency: 4,
        dispatchHeldByAccount: dispatchHeld,
      });
    const first = acquire("01-a");
    expect(first.ok).toBe(true);
    const second = acquire("02-b");
    expect(second.ok).toBe(true);
    const third = acquire("03-c");
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.reason).toContain("capacity");
    if (first.ok) first.lease.release();
    if (second.ok) second.lease.release();
  });
});
