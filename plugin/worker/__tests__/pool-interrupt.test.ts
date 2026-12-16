/**
 * An interrupt that lands while a fresh slot lease is being verified against the
 * dispatcher: the lease is released and no brief starts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const source = (path: string): string =>
  JSON.stringify(join(import.meta.dir, "..", path));

/** Runs the pool in a subprocess that shuts down inside the post-lease read. */
function interruptDuringVerify(verify: "pending" | "returns") {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-pool-"));
  tempDirs.push(dir);
  const script = join(dir, "run.ts");
  writeFileSync(
    script,
    `
import { mock } from "bun:test";
import * as leases from ${source("leases.ts")};
import { requestShutdown } from ${source("../shared/cleanup.ts")};

const real = { ...leases };
mock.module(${source("leases.ts")}, () => ({
  ...real,
  readDispatchSlots: async () => {
    requestShutdown("SIGTERM");
    if (${JSON.stringify(verify)} === "pending") await Bun.sleep(30_000);
    return { heldByAccount: new Map(), unrecordedWallAccounts: new Set(), unreadable: false };
  },
}));
let started = false;
mock.module(${source("execute.ts")}, () => ({
  settleOrReleaseReservation: () => {},
  executeBrief: () => {
    started = true;
    return new Promise(() => {});
  },
}));
process.on("exit", () => {
  const held = real.readActiveLeases(${JSON.stringify(dir)}).total;
  process.stdout.write(JSON.stringify({ started, held }));
});

const { runBriefPool } = await import(${source("pool.ts")});
const account = { name: "a", maxPerAccount: 1 };
await runBriefPool({
  ctx: {
    runId: "run",
    role: "scout",
    mode: "ro",
    stateDir: ${JSON.stringify(dir)},
    outboxDir: ${JSON.stringify(dir)},
    dispatchRoot: ${JSON.stringify(dir)},
    runStartMs: 0,
    briefIds: ["b"],
    briefPaths: ["b.md"],
    sessionKey: null,
    parentSession: null,
  },
  plan: {
    repoContext: { repoRoot: ${JSON.stringify(dir)}, repo: "sample/repo" },
    admittedAccounts: [account],
    primaryAccount: account,
    hostMaxConcurrency: 1,
    roleMaxConcurrency: 1,
    availableSlots: 1,
    dispatchHeldByAccount: new Map(),
  },
  machineConfig: { accounts: [account] },
  tools: null,
  effectiveTimeoutMs: 1_000,
  maxTurns: null,
  inboxPaths: ["b.md"],
  briefTexts: ["brief"],
  profiles: new Map(),
  baseEnv: {},
});
`,
  );
  const run = Bun.spawnSync(["bun", "--no-env-file", script], {
    cwd: dir,
    timeout: 20_000,
  });
  expectSpawnExit(run, 143, `interrupt with the verify ${verify}`);
  return JSON.parse(run.stdout.toString()) as {
    started: boolean;
    held: number;
  };
}

describe("an interrupt during the post-lease dispatch read", () => {
  test("releases the lease when the read is still pending at exit", () => {
    expect(interruptDuringVerify("pending")).toEqual({
      started: false,
      held: 0,
    });
  });

  test("starts no brief when the read returns after the interrupt", () => {
    expect(interruptDuringVerify("returns")).toEqual({
      started: false,
      held: 0,
    });
  });
});
