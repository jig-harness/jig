/**
 * dispatch: a tick holds the act lock (`tick.lock`) only while it decides,
 * not while a launch's workspace opens or its launch call runs. Tick 1's
 * runtime blocks in `launch` or `openWorkspace` until the test lets it go;
 * meanwhile a tick for an unrelated repository takes the act lock and ends
 * with exit 0, a tick for the same repository still finds it held, and an
 * admitted launch's slot stands as a reservation until its open is over.
 * Each tick runs in a child with its own home (fixtures.ts), the locks and
 * reservations real files in its state directory.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  dispatchState,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";

const DISPATCH = resolve(import.meta.dir, "..");

/**
 * An applying tick over the repositories its arguments name. With `block`,
 * the runtime's `launch` or `openWorkspace` writes `blocked` and waits for
 * the fake's `release` file before it answers.
 */
const tickScript = (
  options: Record<string, unknown>,
  block?: "launch" | "openWorkspace",
) => `
import { existsSync, writeFileSync } from "node:fs";
import { readMachineConfig } from ${JSON.stringify(`${DISPATCH}/lib/machine-config.ts`)};
import { orcaRuntime } from ${JSON.stringify(`${DISPATCH}/lib/runtime/orca.ts`)};
import { runTick } from ${JSON.stringify(`${DISPATCH}/tick.ts`)};
const F = process.env.DISPATCH_FAKE_DIR;
const read = readMachineConfig();
if (!read.ok) { console.error(read.failure.reason); process.exit(2); }
const machine = read.value;
const orca = orcaRuntime(machine);
const held = async () => {
  writeFileSync(F + "/blocked", "");
  const until = Date.now() + 40000;
  while (!existsSync(F + "/release") && Date.now() < until) await Bun.sleep(25);
};
const block = ${JSON.stringify(block ?? null)};
const runtime = block === null ? orca : {
  ...orca,
  name: orca.name,
  interactiveBinding: orca.interactiveBinding,
  [block]: async (...args) => {
    await held();
    return orca[block](...args);
  },
};
const result = await runTick({ repos: process.argv.slice(2), apply: true, machine, runtime, followupSince: "2026-10-30T00:00:00Z", ...${JSON.stringify(options)} });
if ("held" in result) { console.error(result.held); process.exit(3); }
console.log(JSON.stringify(result.receipt));
process.exit(result.receipt.exitStatus);
`;

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** A world whose repository has a quota-parked drive on PR #7, with a workspace, or on PR #9, without one; and an unrelated checkout. */
function fixture(pr: 7 | 9, max = 2): { w: World; other: string } {
  const w = world();
  current = w;
  w.setConfig(`issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`);
  w.setPrs("open", [openPr(pr, `feature/${pr}`)]);
  w.setComments(pr, [ledgerComment(pr * 100 + 1, stoppedLedger(pr, 16))]);
  if (pr === 7) {
    const path = join(w.root, "ws-7");
    mkdirSync(path, { recursive: true });
    w.setWorkspaces([{ branch: "feature/7", linkedPR: 7, path }]);
  }
  machineFile(w, [{ ...account(w, "a", "a@example.com"), max }]);
  const other = join(w.root, "other");
  mkdirSync(other, { recursive: true });
  return { w, other };
}

function entry(w: World, name: string, script: string): string {
  const path = join(w.root, name);
  writeFileSync(path, script);
  return path;
}

const actLock = (w: World) => join(dispatchState(w), "tick.lock");
const reservations = (w: World) => {
  const dir = join(dispatchState(w), "reservations");
  return existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".json"))
    : [];
};
const receiptOf = (r: { stdout: string }) =>
  JSON.parse(r.stdout) as TickReceipt;
const launches = (r: TickReceipt) =>
  r.repos.flatMap((repo) =>
    (repo.launches ?? []).map((l) => [l.target, l.outcome]),
  );

describe("a launch's runtime call", () => {
  it("runs outside the act lock: a tick for an unrelated repository acts meanwhile, one for the same repository finds it held", async () => {
    const { w, other } = fixture(7);
    const blocking = entry(w, "blocking.ts", tickScript({}, "launch"));
    const plain = entry(w, "plain.ts", tickScript({ actLockWaitMs: 1000 }));
    const first = w.dispatch([w.repo], blocking);
    await waitFor("tick 1's launch call", () =>
      existsSync(join(w.dir, "blocked")),
    );
    expect(existsSync(actLock(w))).toBe(false);

    const unrelated = await w.dispatch([other], plain);
    expectSpawnExit(unrelated, 0);
    expect(receiptOf(unrelated).repos.map((r) => r.path)).toEqual([other]);

    // The same repository stays tick 1's: no second launch of PR #7.
    const same = await w.dispatch([w.repo], plain);
    expectSpawnExit(same, 3);
    expect(same.stderr).toContain("observe/");

    writeFileSync(join(w.dir, "release"), "");
    const done = await first;
    expectSpawnExit(done, 0);
    const receipt = receiptOf(done);
    expect(launches(receipt)).toEqual([["PR #7", "launched"]]);
    const record = receipt.repos[0]?.launches?.[0]?.record ?? "";
    await waitFor("the pass's exit", () => exitWritten(w, record));
    expect(existsSync(actLock(w))).toBe(false);
  }, 90_000);

  it("gives up a repository's observe lock that has nothing to launch, while another repository's launch runs", async () => {
    const { w, other } = fixture(7);
    const blocking = entry(w, "blocking.ts", tickScript({}, "launch"));
    const plain = entry(w, "plain.ts", tickScript({ actLockWaitMs: 1000 }));
    const first = w.dispatch([w.repo, other], blocking);
    await waitFor("tick 1's launch call", () =>
      existsSync(join(w.dir, "blocked")),
    );
    const meanwhile = await w.dispatch([other], plain);
    expectSpawnExit(meanwhile, 0);
    expect(receiptOf(meanwhile).repos.map((r) => r.path)).toEqual([other]);
    writeFileSync(join(w.dir, "release"), "");
    const done = await first;
    expectSpawnExit(done, 0);
    const record =
      receiptOf(done).repos.flatMap((r) => r.launches ?? [])[0]?.record ?? "";
    await waitFor("the pass's exit", () => exitWritten(w, record));
  }, 90_000);
});

describe("a workspace's open", () => {
  it("runs outside the act lock with the admitted slot reserved, and gives the slot back when the open fails", async () => {
    const { w, other } = fixture(9, 1);
    const blocking = entry(w, "blocking.ts", tickScript({}, "openWorkspace"));
    const plain = entry(w, "plain.ts", tickScript({ actLockWaitMs: 1000 }));
    const first = w.dispatch([w.repo], blocking);
    await waitFor("tick 1's open", () => existsSync(join(w.dir, "blocked")));
    expect(existsSync(actLock(w))).toBe(false);
    expect(reservations(w)).toHaveLength(1);

    const unrelated = await w.dispatch([other], plain);
    expectSpawnExit(unrelated, 0);

    writeFileSync(join(w.dir, "release"), "");
    const done = await first;
    expectSpawnExit(done, 0);
    // The fake's branch is absent, so the open fails, and nothing holds the slot.
    expect(launches(receiptOf(done))).toEqual([["PR #9", "refused"]]);
    expect(reservations(w)).toEqual([]);

    // The next tick admits the launch on the same account's one slot again.
    const again = await w.dispatch([w.repo], plain);
    expectSpawnExit(again, 0);
    const next = receiptOf(again).repos[0]?.launches ?? [];
    expect(next.map((l) => [l.target, l.outcome, l.account])).toEqual([
      ["PR #9", "refused", "a"],
    ]);
  }, 90_000);
});
