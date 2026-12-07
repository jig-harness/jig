import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function withLocalSettings(contents: string) {
  const w = world();
  fixture = w;
  endPasses(w, 0);
  w.setConfig(`issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`);
  machineFile(w, [account(w, "account-a", "account-a@example.com")]);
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
  "doctor and the dispatch line report the source of each override",
  async () => {
    const run = withLocalSettings(`accounts:
  account-a: {max_per_account: 0}
priorities: {enforce: true}
load: {enforce: true, load_per_core: 1.5}
`);
    const keys = [
      "accounts.account-a.max_per_account",
      "priorities.enforce",
      "load.enforce",
      "load.load_per_core",
    ];
    const { check } = await run.doctor();
    expect(check?.status).toBe("pass");
    for (const key of keys)
      expect(check?.detail).toContain(`${key} from ${run.source}`);
    expectSpawnExit(await run.dispatch(["--json"]), 0);
    const line = await run.dispatch(["line", "--json"]);
    expectSpawnExit(line, 0);
    const snapshot = JSON.parse(line.stdout).value.line as LineSnapshot;
    expect(snapshot.localSources).toEqual(
      Object.fromEntries(keys.map((key) => [key, run.source])),
    );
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
  "a forbidden override fails both the tick and doctor",
  async () => {
    const run = withLocalSettings("accounts: {account-a: {stages: []}}\n");
    const tick = await run.dispatch(["--json"]);
    expectSpawnExit(tick, 2);
    expect(tick.stderr).toContain(run.source);
    expect(tick.stderr).toContain("accounts.account-a.stages");
    const { result, check } = await run.doctor();
    expectSpawnExit(result, 1);
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain(run.source);
    expect(check?.detail).toContain("accounts.account-a.stages");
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
