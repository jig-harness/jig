/**
 * dispatch: an enrolled tick samples a running drive's unresolved review
 * threads from the hub's copy (`hub-forge-facts.ts` `servedThreads`): with
 * the hub answering, the forge is sent no thread count and the sample is
 * the count the forge's own read gives over the same fixture; a hub that
 * stops answering mid-tick sends the count to the forge, plans the same
 * and notes it on the receipt. Each tick runs in a child with its own home
 * (fixtures.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { bootId } from "../../shared/liveness.ts";
import { processTable } from "../../shared/process-table.ts";
import { currentIso } from "../../shared/time.ts";
import { readRecord } from "../lib/launches.ts";
import { fromCopy, heldCopy, signedHub } from "./hub-copy-fixture.ts";
import {
  closeFixture,
  enroll,
  fixture,
  forgeCalls,
  making,
  outcome,
  tick,
} from "./hub-world-forge-fixture.ts";
import {
  account,
  claimed,
  dispatchState,
  earlierRecord,
  machineFile,
} from "./launch-fixtures.ts";
import { TICK_STAGES, type World } from "./fixtures.ts";

const RECORD = "20261101T080000Z-eeeeeeee";
const THREAD_COUNT = "DispatchThreads";
const drivers: Array<{ kill(): void }> = [];
afterEach(() => {
  for (const driver of drivers.splice(0)) driver.kill();
  closeFixture();
});

/** The fixture with PR #7's re-arm on this machine, its wrapper alive, and 3 unresolved threads on PR #7. */
async function runningDrive(): Promise<World> {
  const w = fixture();
  writeFileSync(join(w.dir, "threads-7"), "3");
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: "feature/7", linkedPR: 7, path: ws }]);
  const driver = Bun.spawn(["sleep", "120"]);
  drivers.push(driver);
  const row = (await processTable())?.find((r) => r.pid === driver.pid);
  earlierRecord(w, {
    id: RECORD,
    account: "a",
    createdAt: currentIso(),
    workspace: { id: "repo-1::/ws/0", path: ws },
    round: 1,
  });
  claimed(w, RECORD, {
    hostId: "",
    host: hostname(),
    bootId: bootId(),
    pid: driver.pid,
    start: row?.start ?? "",
    claimedAt: currentIso(),
  });
  return w;
}

/** What a tick planned, its drive's wrapper process named alike in every tick. */
const planned = (receipt: Parameters<typeof outcome>[0]) =>
  JSON.parse(
    JSON.stringify(outcome(receipt)).replace(/pid \d+/g, "pid <driver>"),
  ) as unknown;

/** The thread samples PR #7's launch record holds, as `[round, threads]`. */
const samples = (w: World) =>
  readRecord(RECORD, dispatchState(w))?.samples?.map((s) => [
    s.round,
    s.threads,
  ]);

describe("an enrolled tick's thread samples", () => {
  it("are read on the forge by a direct tick", async () => {
    const w = await runningDrive();
    machineFile(w, [account(w, "a", "a@example.com")], {}, TICK_STAGES);
    await tick(w);
    expect(making(forgeCalls(w), [THREAD_COUNT]).length).toBeGreaterThan(0);
    expect(samples(w)?.map(([, threads]) => threads)).toEqual([3]);
  }, 120_000);

  it("are counted from the hub's copy, sending the forge no thread count, at the count the forge gives", async () => {
    const w = await runningDrive();
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), [THREAD_COUNT])).toEqual([]);
      expect(samples(w)?.map(([, threads]) => threads)).toEqual([3]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("are read on the forge when the hub stops answering mid-tick, the plan the same and the receipt noting it", async () => {
    const d = await runningDrive();
    machineFile(d, [account(d, "a", "a@example.com")], {}, TICK_STAGES);
    const direct = planned(await tick(d));
    closeFixture();
    const w = await runningDrive();
    const hub = signedHub(
      (
        (answer) => (targets) =>
          targets.some((t) => t.kind === "pull") ? null : answer(targets)
      )(fromCopy(heldCopy(w))),
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub?.code).toBeString();
      expect(planned(receipt)).toEqual(direct);
      expect(making(forgeCalls(w), [THREAD_COUNT]).length).toBeGreaterThan(0);
      expect(samples(w)?.map(([, threads]) => threads)).toEqual([3]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
