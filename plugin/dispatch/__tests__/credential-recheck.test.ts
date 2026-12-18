import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import type { TickReceipt } from "../receipts.ts";
import { accountStartupNeeds } from "../lib/account-startup.ts";
import { recheckCredentials } from "../lib/credential-recheck.ts";
import {
  FIRST_RECHECK_MS,
  credentialCommandRevision,
  commandResolved,
  holdForCredentialCommand,
  queueCredentialRequest,
} from "../lib/credential-state.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { providerIdentity } from "../../shared/machine-file/provider-account.ts";
import {
  holdForCredential,
  resolveCredential,
} from "../lib/provider-credential.ts";
import { closeStateDb } from "../lib/state.ts";
import { accountWall, writeWall } from "../lib/walls.ts";
import { isoFromMs } from "../../shared/time.ts";
import {
  budgetGovernor,
  memoryBudgetStore,
} from "../../shared/outbound/budget.ts";
import type { CallRecord } from "../../shared/outbound/ledger.ts";
import { SLUG, type World, world } from "./fixtures.ts";
import { dispatchState, machineFile } from "./launch-fixtures.ts";
import { applyTick } from "./pickup-fixtures.ts";
import { readLine } from "../lib/line-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
function temp() {
  const root = mkdtempSync(join(tmpdir(), "jig-credential-recheck-"));
  roots.push(root);
  return root;
}

const provider = {
  harness: "claude-code",
  provider: "openrouter",
  baseUrl: null,
  credential: "op://vault/item/field",
  billing: "pay-per-token",
  spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
  models: null,
} as const;

function account(configDir: string): MachineAccount {
  return {
    name: "router",
    vendor: "claude",
    configDir,
    identity: providerIdentity(provider.provider, provider.credential, null),
    maxPerAccount: 1,
    provider,
  };
}

function command(script: string) {
  return {
    credentialCommand: [process.execPath, "-e", script],
    credentialTimeoutMs: 2000,
    credentialEnv: [],
    providerHosts: {},
  };
}

it("contains only safe command diagnostics in the need and wall, including when a command cannot start", async () => {
  const root = temp();
  const router = account(join(root, "router"));
  const configError = await resolveCredential(
    command(
      "process.stderr.write('rate limit configuration invalid'); process.exit(1)",
    ),
    "op://vault/item/field",
    process.env,
  );
  expect(configError).toMatchObject({
    ok: false,
    failure: { code: "credential-command" },
  });
  const absent = {
    ...command(""),
    credentialCommand: [join(root, "missing-command")],
  };
  const failed = await resolveCredential(
    absent,
    "op://vault/item/field",
    process.env,
  );
  expect(failed).toMatchObject({
    ok: false,
    failure: { code: "credential-command" },
  });
  if (failed.ok) throw new Error("expected credential resolution to fail");
  holdForCredentialCommand(router, failed.failure, root);
  expect(accountStartupNeeds([router], root)).toMatchObject([
    {
      cause: "account-credential-command",
      reason: expect.stringContaining("Check the vault session"),
    },
  ]);
  expect(accountWall(router, Date.now(), root)?.source).not.toContain(
    "credential was refused",
  );
});

it("backs off a vault rate limit and raises a need only on the third failure", async () => {
  const root = temp();
  const router = account(join(root, "router"));
  const failure = await resolveCredential(
    command(
      "process.stderr.write('vault secret details: daily request cap exhausted'); process.exit(43)",
    ),
    "op://vault/item/field",
    process.env,
  );
  expect(failure).toMatchObject({
    ok: false,
    failure: { code: "credential-rate-limited" },
  });
  if (failure.ok) throw new Error("expected credential resolution to fail");
  let now = Date.now();
  for (let count = 1; count <= 3; count++) {
    holdForCredentialCommand(router, failure.failure, root, now);
    const reset = now + FIRST_RECHECK_MS * 2 ** (count - 1);
    expect(accountWall(router, reset - 1, root)?.resetAt).toBe(
      isoFromMs(reset),
    );
    expect(accountWall(router, reset, root)).toBeNull();
    const needs = accountStartupNeeds([router], root);
    expect(needs).toHaveLength(count === 3 ? 1 : 0);
    expect(JSON.stringify(needs)).not.toContain("vault secret details");
    if (count === 3) expect(needs[0]?.reason).toContain("exited 43");
    now = reset;
  }
});

it("waits between failing checks and clears the command wall when the command recovers", async () => {
  const root = temp();
  const router = account(join(root, "router"));
  const fail = command(
    "process.stderr.write('private vault diagnostics'); process.exit(1)",
  );
  const success = command("process.stdout.write('private-value-validated')");
  const initial = {
    code: "credential-command",
    reason: "the credential command exited 1",
  } as const;
  const started = Date.now();
  let now = started;
  const attempts: CallRecord[] = [];
  const deps = {
    root,
    clock: () => now,
    governor: budgetGovernor(memoryBudgetStore()),
    record: (row: CallRecord) => attempts.push(row),
  };
  holdForCredentialCommand(router, initial, root, now);
  const tick = (credentials = fail) =>
    recheckCredentials({ accounts: [router], credentials }, deps);
  for (const minutes of [5, 10, 15, 20, 25, 30, 35, 40, 45]) {
    now = started + minutes * 60_000;
    const outcome = await tick(minutes === 45 ? success : fail);
    if (minutes === 15)
      expect(outcome).toEqual([
        { account: "router", outcome: "credential-command" },
      ]);
    else if (minutes === 45)
      expect(outcome).toEqual([{ account: "router", outcome: "resolved" }]);
    else expect(outcome).toEqual([]);
  }
  expect(attempts.map(({ requests, failure }) => [requests, failure])).toEqual([
    [1, "invalid"],
    [1, null],
  ]);
  expect(JSON.stringify(attempts)).not.toContain("private");
  expect(accountStartupNeeds([router], root)).toEqual([]);
  expect(accountWall(router, now, root)).toBeNull();
});

it("reports a check superseded when a launch records a new command failure during the check", async () => {
  const root = temp();
  const router = account(join(root, "router"));
  const credentials = command(
    "process.stdout.write('temporary-value-validated')",
  );
  const now = Date.now();
  queueCredentialRequest(router, "retest", root);
  const completed = await recheckCredentials(
    { accounts: [router], credentials },
    {
      root,
      clock: () => now,
      governor: budgetGovernor(memoryBudgetStore()),
      record: () =>
        holdForCredentialCommand(
          router,
          {
            code: "credential-command",
            reason: "the credential command exited 17",
          },
          root,
          now,
        ),
    },
  );
  expect(completed).toEqual([{ account: "router", outcome: "superseded" }]);
  expect(accountStartupNeeds([router], root)).toMatchObject([
    { reason: expect.stringContaining("exited 17") },
  ]);
});

it("does not let an earlier successful launch clear a newer command failure", () => {
  const root = temp();
  const router = account(join(root, "router"));
  holdForCredentialCommand(
    router,
    { code: "credential-command", reason: "the credential command exited 1" },
    root,
    1,
  );
  const startedAt = credentialCommandRevision(router, root);
  holdForCredentialCommand(
    router,
    { code: "credential-command", reason: "the credential command exited 2" },
    root,
    2,
  );
  commandResolved(router, root, startedAt);
  expect(accountStartupNeeds([router], root)).toMatchObject([
    { reason: expect.stringContaining("exited 2") },
  ]);
});

it("takes a clear request even when too little time remains for a retest", async () => {
  const root = temp();
  const router = account(join(root, "router"));
  const now = Date.now();
  holdForCredentialCommand(
    router,
    { code: "credential-command", reason: "the credential command exited 1" },
    root,
    now,
  );
  queueCredentialRequest(router, "clear", root);
  expect(
    await recheckCredentials(
      { accounts: [router], credentials: command("process.exit(1)") },
      { root, clock: () => now, deadlineMs: now },
    ),
  ).toEqual([{ account: "router", outcome: "cleared" }]);
});

async function applyingTickFrom(
  world: World,
  cwd: string,
  searchPaths: string[],
): Promise<TickReceipt> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../bunfig.toml")}`,
      resolve(import.meta.dir, "../../jig.ts"),
      "dispatch",
      "--apply",
      "--json",
    ],
    {
      cwd,
      env: {
        ...world.env,
        PATH: [...searchPaths, world.env.PATH].join(delimiter),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0, "apply tick");
  return JSON.parse(stdout) as TickReceipt;
}

it("re-tests and clears a provider refusal on apply ticks without launching on the account", async () => {
  const w = world();
  try {
    w.setConfig(`issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`);
    const router = account(join(w.home, "provider"));
    const root = dispatchState(w);
    const called = join(w.dir, "credential-retested");
    const helper = "credential-recheck-helper";
    const hostBin = join(w.home, "bin");
    mkdirSync(hostBin);
    writeFakeProgram(
      join(hostBin, helper),
      `#!/usr/bin/env bun
require("node:fs").writeFileSync(${JSON.stringify(called)}, "called");
process.stdout.write("private-value-validated");
`,
    );
    writeFakeProgram(
      join(w.repo, helper),
      "#!/usr/bin/env bun\nprocess.exit(51);\n",
    );
    machineFile(w, [], {
      accounts: [
        {
          name: router.name,
          kind: "provider",
          config_dir: router.configDir,
          harness: provider.harness,
          provider: "anthropic",
          credential: provider.credential,
          spend_cap: { daily: "20.00" },
        },
      ],
      credential_command: [helper],
      credential_timeout: "2s",
    });
    writeFileSync(called, "");
    holdForCredentialCommand(
      router,
      { code: "credential-command", reason: "the credential command exited 1" },
      root,
      Date.now() - FIRST_RECHECK_MS,
    );
    const automatic = await applyingTickFrom(w, w.home, [w.repo, hostBin]);
    expect(automatic.credentialChecks).toEqual([
      { account: "router", outcome: "resolved" },
    ]);
    expect(automatic.repos.flatMap(({ launches }) => launches)).toEqual([]);
    expect(accountStartupNeeds([router], root)).toEqual([]);
    expect(accountWall(router, Date.now(), root)).toBeNull();

    writeFileSync(called, "");
    holdForCredential(router, "HTTP 401", 3_600_000, root);
    const ordinaryReset = isoFromMs(Date.now() + 60_000);
    writeWall(
      { account: router.name, resetAt: ordinaryReset, source: "usage-window" },
      root,
    );
    queueCredentialRequest(router, "retest", root);
    const outer = join(w.dir, "unlisted");
    const worktree = join(outer, "linked");
    const nested = join(worktree, "nested");
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(outer, ".git"));
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(w.repo, ".git/worktrees/linked")}
`,
    );
    for (const checkout of [outer, worktree])
      writeFakeProgram(
        join(checkout, helper),
        "#!/usr/bin/env bun\nprocess.exit(52);\n",
      );
    const retested = await applyingTickFrom(w, nested, [
      outer,
      worktree,
      hostBin,
    ]);
    expect(retested.credentialChecks).toEqual([
      { account: "router", outcome: "still-refused" },
    ]);
    expect(retested.repos.flatMap(({ launches }) => launches)).toEqual([]);
    expect(await Bun.file(called).text()).toBe("called");
    const line = readLine(root);
    expect(line.ok && line.value?.needs).toContainEqual(
      expect.objectContaining({
        cause: "account-sign-in",
        decisions: [
          expect.objectContaining({
            options: [
              expect.objectContaining({ id: "retest" }),
              expect.objectContaining({ id: "clear" }),
            ],
          }),
        ],
      }),
    );
    queueCredentialRequest(router, "clear", root);
    const cleared = await applyTick(w, false);
    expect(cleared.credentialChecks).toEqual([
      { account: "router", outcome: "cleared" },
    ]);
    expect(accountStartupNeeds([router], root)).toEqual([]);
    expect(accountWall(router, Date.now(), root)?.source).toBe("usage-window");
  } finally {
    closeStateDb(dispatchState(w));
    w.close();
  }
}, 20_000);
