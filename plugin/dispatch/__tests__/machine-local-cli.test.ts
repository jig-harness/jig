import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { DoctorCheck } from "../../runtime/component.ts";
import { SLUG, type World, world } from "./fixtures.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import { account, endPasses, machineFile } from "./launch-fixtures.ts";

const jig = resolve(import.meta.dir, "../../jig.ts");
let fixture: World | undefined;
let localHome: string | undefined;

afterEach(() => {
  fixture?.close();
  fixture = undefined;
  if (localHome) rmSync(localHome, { recursive: true, force: true });
  localHome = undefined;
});

function withLocalSettings(
  contents: string,
  options: { multipleRepositories?: boolean; provider?: boolean } = {},
) {
  const w = world();
  fixture = w;
  endPasses(w, 0);
  w.setConfig(`issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`);
  const paths = [w.repo];
  if (options.multipleRepositories) {
    const other = `${w.repo}-other`;
    mkdirSync(other, { recursive: true });
    paths.push(other);
  }
  const subscription = account(w, "account-a", "account-a@example.com");
  machineFile(w, [subscription], {
    repositories: paths.map((path) => ({ path, stages: ["pickup"] })),
    ...(options.provider
      ? {
          credential_command: ["credential-client"],
          accounts: [
            {
              name: subscription.name,
              vendor: "claude",
              config_dir: subscription.dir,
              identity: subscription.identity,
            },
            {
              name: "provider-account",
              kind: "provider",
              harness: "opencode",
              provider: "openrouter",
              base_url: "https://openrouter.ai/api",
              credential: "op://Test/provider-account/credential",
              billing: "flat-rate",
              max_per_account: 0,
            },
          ],
        }
      : {}),
  });
  // The host-local reader refuses shared ancestors such as the system temp directory.
  const JIG_HOME = mkdtempSync(join(homedir(), ".jig-dispatch-local-cli-"));
  localHome = JIG_HOME;
  copyFileSync(
    join(w.home, ".jig", "dispatch.yaml"),
    join(JIG_HOME, "dispatch.yaml"),
  );
  const source = join(JIG_HOME, "dispatch.local.yaml");
  writeFileSync(source, contents, { mode: 0o600 });
  const env = { JIG_HOME };
  return {
    source,
    paths,
    dispatch: (args: string[]) => w.dispatch(args, undefined, env),
    async doctor() {
      const result = await w.dispatch(
        ["doctor", "dispatch", "--json"],
        jig,
        env,
      );
      const { checks } = JSON.parse(result.stdout) as { checks: DoctorCheck[] };
      return {
        result,
        checks,
        check: checks.find((check) => check.id === "dispatch:machine-file"),
      };
    },
  };
}

test.skipIf(process.platform === "win32")(
  "doctor and the dispatch line report the value and source of each override",
  async () => {
    const run = withLocalSettings(
      `accounts:
  account-a: {max_per_account: 0, stages: [pickup]}
  provider-account: {model: openrouter/example-model}
wall_backoff: 2h
priorities: {enforce: true}
load: {enforce: true, load_per_core: 1.5, memory_free: 0.1, lock_waiters: 2, validation: 0.4, disk_free_gb: 10}
`,
      { provider: true },
    );
    const values = {
      "accounts.account-a.max_per_account": 0,
      "accounts.account-a.stages": ["pickup"],
      "accounts.provider-account.model": "openrouter/example-model",
      wall_backoff: "2h",
      "priorities.enforce": true,
      "load.enforce": true,
      "load.load_per_core": 1.5,
      "load.memory_free": 0.1,
      "load.lock_waiters": 2,
      "load.validation": 0.4,
      "load.disk_free_gb": 10,
    };
    const { check } = await run.doctor();
    expect(check?.status).toBe("pass");
    for (const [key, value] of Object.entries(values))
      expect(check?.detail).toContain(
        `${key} = ${JSON.stringify(value)} from ${run.source}`,
      );
    expectSpawnExit(await run.dispatch(["--json"]), 0);
    const line = await run.dispatch(["line", "--json"]);
    expectSpawnExit(line, 0);
    const snapshot = JSON.parse(line.stdout).value.line as LineSnapshot;
    expect(snapshot.localSources).toEqual(
      Object.fromEntries(Object.keys(values).map((key) => [key, run.source])),
    );
    expect(snapshot.localValues).toEqual(values);
    expect(snapshot.accounts[0]?.weight?.reason).toContain(
      `max_per_account from ${run.source}`,
    );
    expect(snapshot.prioritiesEnforceReason).toBe(
      `priorities.enforce from ${run.source}`,
    );
    expect(snapshot.load?.enforceReason).toBe(
      `load.enforce from ${run.source}`,
    );
    expect(
      snapshot.load?.gauges.find((gauge) => gauge.gauge === "processors")?.line,
    ).toContain(`load.load_per_core from ${run.source}`);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "doctor and the line show the repository start policy's winning source",
  async () => {
    const run = withLocalSettings("priorities: {enforce: true}\n");
    fixture?.setConfig(
      "priorities: {start_policy: {unallocated: start, objective_bugs: true}}\n",
    );
    const weights = join(dirname(run.source), "weights.local.yaml");
    writeFileSync(weights, `repositories:\n  ${SLUG}: {unallocated: hold}\n`);
    const { checks } = await run.doctor();
    const policy = checks.find(
      (check) => check.id === `dispatch:priorities-start-policy:${SLUG}`,
    );
    expect(policy?.status).toBe("pass");
    expect(policy?.detail).toContain(`unallocated hold from ${weights}`);
    expect(policy?.detail).toContain(
      "objective bugs true from .config/jig.yaml",
    );
    expectSpawnExit(await run.dispatch(["--json"]), 0);
    const line = await run.dispatch(["line", "--json"]);
    expectSpawnExit(line, 0);
    const snapshot = JSON.parse(line.stdout).value.line as LineSnapshot;
    expect(snapshot.repos[0]?.prioritiesStartPolicy).toMatchObject({
      unallocated: "hold",
      objectiveBugs: true,
      sources: {
        unallocated: weights,
        objectiveBugs: ".config/jig.yaml",
      },
    });
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "an invalid override keeps the last valid settings and raises one host need",
  async () => {
    const key = "accounts.account-a.max_per_account";
    const run = withLocalSettings(
      "accounts: {account-a: {max_per_account: 0}}\n",
      { multipleRepositories: true },
    );
    expectSpawnExit(await run.dispatch(["--json"]), 0);
    writeFileSync(
      run.source,
      "accounts: {account-a: {billing: pay-per-token}}\n",
    );

    async function tick() {
      expectSpawnExit(await run.dispatch(["--json"]), 0);
      const line = await run.dispatch(["line", "--json"]);
      expectSpawnExit(line, 0);
      return JSON.parse(line.stdout).value.line as LineSnapshot;
    }
    const first = await tick();
    const snapshot = await tick();
    const needs = snapshot.needs.filter(
      (need) =>
        need.repo === "host" && need.target === "dispatch-local-settings",
    );
    expect(snapshot.repos.map((repo) => repo.path)).toEqual(run.paths);
    expect(snapshot.repos.every((repo) => repo.runId === snapshot.runId)).toBe(
      true,
    );
    expect(snapshot.accounts[0]?.cap).toBe(0);
    expect(snapshot.localValues?.[key]).toBe(0);
    expect(snapshot.localSources?.[key]).toBe(
      `${run.source} (last valid settings)`,
    );
    expect(needs).toHaveLength(1);
    expect(needs[0]?.reason).toContain(run.source);
    expect(needs[0]?.reason).toContain("accounts.account-a.billing");
    expect(needs[0]?.since).toBe(
      first.needs.find((need) => need.target === "dispatch-local-settings")
        ?.since,
    );

    const { result, check } = await run.doctor();
    expectSpawnExit(result, 1);
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain(run.source);
    expect(check?.detail).toContain("accounts.account-a.billing");
    expect(check?.detail).toContain(
      `${key} = 0 from ${run.source} (last valid settings)`,
    );

    writeFileSync(run.source, "accounts: {account-a: {max_per_account: 1}}\n");
    expect(
      (await tick()).needs.some(
        (need) => need.target === "dispatch-local-settings",
      ),
    ).toBe(false);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a later tick rereads a changed local override",
  async () => {
    const run = withLocalSettings(
      "accounts: {account-a: {max_per_account: 0}}\n",
    );
    expectSpawnExit(await run.dispatch(["--json"]), 0);
    writeFileSync(run.source, "accounts: {account-a: {max_per_account: 1}}\n", {
      mode: 0o600,
    });
    expectSpawnExit(await run.dispatch(["--json"]), 0);
    const line = await run.dispatch(["line", "--json"]);
    expectSpawnExit(line, 0);
    const snapshot = JSON.parse(line.stdout).value.line as LineSnapshot;
    expect(snapshot.accounts[0]?.cap).toBe(1);
    expect(snapshot.localSources?.["accounts.account-a.max_per_account"]).toBe(
      run.source,
    );
  },
  60_000,
);
