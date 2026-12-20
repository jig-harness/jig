/**
 * A host that reads Linear on an application token beside the personal key
 * spends two allowances; `jig budget` shows them apart, naming the
 * application's token.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  appCredential,
  appTokenDir,
  appTokenSource,
} from "../../../../packages/harness/src/shared/tracker/linear-app-token.ts";
import { credentialKey } from "../../../../plugin/shared/outbound/budget.ts";
import { recordCall } from "../../../../plugin/shared/outbound/ledger.ts";
import { ok } from "../../../../plugin/shared/outcome.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const jig = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/host-commands.ts",
);
const ledger = resolve(
  import.meta.dir,
  "../../../../plugin/shared/outbound/ledger.ts",
);

test("jig budget names the Linear application's token apart from the personal key", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-budget-linear-app-"));
  roots.push(home);
  const path = join(home, "budget.sqlite");
  const fetchImpl = (async () =>
    Response.json({
      access_token: "app-token-abcdefgh",
      token_type: "Bearer",
      expires_in: 2_592_000,
    })) as unknown as typeof fetch;
  const got = await appTokenSource({
    settings: { clientId: "op://v/app/id", clientSecret: "op://v/app/secret" },
    dir: appTokenDir({ JIG_HOME: home }),
    resolve: async (reference) =>
      ok(reference.endsWith("id") ? "client-0123456789" : "secret-0123456789"),
    fetchImpl,
    record: () => undefined,
  }).token();
  expect(got.ok).toBe(true);
  const personal = credentialKey("linear", "lin_api_personal_0123456789");
  for (const credential of [appCredential("client-0123456789"), personal])
    recordCall({
      system: "linear",
      credential,
      operation: "TrackerQueue",
      caller: "tick:test",
      requests: 1,
      cost: 10,
      unit: "points",
      durationMs: 5,
      path,
    });
  const script =
    "const {runHostCommand} = await import(process.env.TEST_JIG); const {withLedgerPath} = await import(process.env.TEST_LEDGER); const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(process.env.TEST_PATH, () => runHostCommand('budget', [], place)));";
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      JIG_HOME: home,
      TEST_JIG: jig,
      TEST_LEDGER: ledger,
      TEST_PATH: path,
    },
  });
  expectSpawnExit(result, 0);
  const out = result.stdout.toString();
  expect(out).toContain(
    "linear the Linear application's token TrackerQueue: 1 requests",
  );
  expect(out).toContain(`linear ${personal} TrackerQueue: 1 requests`);
});
