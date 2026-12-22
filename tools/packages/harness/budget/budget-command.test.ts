import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harnessEnv } from "../gc/harness-env.ts";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  recordCall,
  UNATTRIBUTED,
} from "../../../../plugin/shared/outbound/ledger.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const jig = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/host-commands.ts",
);
const harness = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/main.ts",
);
const ledger = resolve(
  import.meta.dir,
  "../../../../plugin/shared/outbound/ledger.ts",
);

test("jig budget groups operations and callers across hours, retaining unknown costs and units", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-budget-command-"));
  roots.push(root);
  const path = join(root, "budget.sqlite");
  const at = Date.now();
  const call = {
    path,
    system: "linear",
    credential: "linear:test",
    operation: "Queue",
    caller: "tick:one",
    unit: "points",
    durationMs: 10,
  };
  recordCall({ ...call, at: at - 3_600_000, cost: 100 });
  recordCall({ ...call, at, cost: 200 });
  recordCall({ ...call, at, caller: "skill:pickup", cost: null });
  const script = `import {runHostCommand} from ${JSON.stringify(jig)}; import {withLedgerPath} from ${JSON.stringify(ledger)}; const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(${JSON.stringify(path)},()=>runHostCommand("budget",["--hours","2","--json"],place)));`;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  const answer = JSON.parse(result.stdout.toString());
  expect(answer.operations).toHaveLength(1);
  expect(answer.operations[0]).toMatchObject({
    operation: "Queue",
    requests: 3,
    cost: 300,
    unknownCost: 1,
    unit: "points",
    durationMs: 30,
  });
  expect(answer.callers).toHaveLength(2);
  expect(
    answer.callers.find((c: { caller: string }) => c.caller === "tick:one"),
  ).toMatchObject({ cost: 300, requests: 2 });
});

test("jig budget refuses a window beyond retained history", () => {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", harness, "budget", "--hours", "169"],
    { env: harnessEnv(), stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 2);
  expect(result.stderr.toString()).toContain("integer from 1 to 168");
});

test("jig budget keeps unchanged request traffic separate from primary quota cost", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-budget-unchanged-"));
  roots.push(root);
  const path = join(root, "budget.sqlite");
  recordCall({
    path,
    system: "github",
    credential: "github:test",
    operation: "GET /repos/{}/{}/pulls/{}",
    caller: "tick:one",
    unit: "requests",
    requests: 1,
    cost: 0,
    estimated: false,
    durationMs: 1,
  });
  const script = `import {runHostCommand} from ${JSON.stringify(jig)}; import {withLedgerPath} from ${JSON.stringify(ledger)}; const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(${JSON.stringify(path)},()=>runHostCommand("budget",["--json"],place)));`;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  const answer = JSON.parse(result.stdout.toString());
  expect(answer.operations[0]).toMatchObject({
    requests: 1,
    cost: 0,
    unknownCost: 0,
    estimated: 0,
  });
});

test("jig budget shows spending no counted call explains as unattributed, never as an operation", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-budget-unattributed-"));
  roots.push(root);
  const path = join(root, "budget.sqlite");
  recordCall({
    path,
    system: "github",
    credential: "github:test",
    operation: UNATTRIBUTED,
    caller: UNATTRIBUTED,
    unit: "points",
    requests: 0,
    cost: 19,
    estimated: false,
    durationMs: 0,
  });
  const run = (json: boolean) => {
    // The script is fixed text; the values reach it through the environment.
    const script =
      "const {runHostCommand} = await import(process.env.TEST_JIG); const {withLedgerPath} = await import(process.env.TEST_LEDGER); const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(process.env.TEST_PATH, () => runHostCommand('budget', JSON.parse(process.env.TEST_ARGS), place)));";
    const result = Bun.spawnSync([process.execPath, "--eval", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TEST_JIG: jig,
        TEST_LEDGER: ledger,
        TEST_PATH: path,
        TEST_ARGS: JSON.stringify(json ? ["--json"] : []),
      },
    });
    expectSpawnExit(result, 0);
    return result.stdout.toString();
  };
  const answer = JSON.parse(run(true));
  expect(answer.operations).toEqual([
    expect.objectContaining({
      operation: UNATTRIBUTED,
      unattributed: true,
      requests: 0,
      cost: 19,
    }),
  ]);
  expect(answer.callers[0]).toMatchObject({ unattributed: true });
  const text = run(false);
  expect(text).toContain(
    "github github:test unattributed: 19 points the reported balance shows spent that no counted call explains",
  );
  expect(text).not.toContain(`${UNATTRIBUTED}:`);
});

test("jig budget counts a route's 304 answers apart from its other requests", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-budget-not-modified-"));
  roots.push(root);
  const path = join(root, "budget.sqlite");
  const call = {
    path,
    system: "github",
    credential: "github:test",
    operation: "GET /repos/{}/{}/issues/{}/comments",
    caller: "pass:one",
    unit: "requests",
    requests: 1,
    estimated: false,
    durationMs: 1,
  };
  recordCall({ ...call, cost: 1 });
  recordCall({ ...call, cost: 0, notModified: 1 });
  recordCall({ ...call, cost: 0, notModified: 1 });
  recordCall({ ...call, operation: "GET /repos/{}/{}/pulls/{}", cost: 1 });
  const run = (args: string[]) => {
    const script =
      "const {runHostCommand} = await import(process.env.TEST_JIG); const {withLedgerPath} = await import(process.env.TEST_LEDGER); const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(process.env.TEST_PATH, () => runHostCommand('budget', JSON.parse(process.env.TEST_ARGS), place)));";
    const result = Bun.spawnSync([process.execPath, "--eval", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TEST_JIG: jig,
        TEST_LEDGER: ledger,
        TEST_PATH: path,
        TEST_ARGS: JSON.stringify(args),
      },
    });
    expectSpawnExit(result, 0);
    return result.stdout.toString();
  };
  const answer = JSON.parse(run(["--json"]));
  const byRoute = (operation: string) =>
    answer.operations.find(
      (o: { operation: string }) => o.operation === operation,
    );
  expect(byRoute(call.operation)).toMatchObject({
    requests: 3,
    notModified: 2,
    cost: 1,
  });
  expect(byRoute("GET /repos/{}/{}/pulls/{}")).toMatchObject({
    requests: 1,
    notModified: 0,
  });
  expect(run([])).toContain(
    `${call.operation}: 3 requests (2 answered 304 Not Modified), 1 requests`,
  );
});
