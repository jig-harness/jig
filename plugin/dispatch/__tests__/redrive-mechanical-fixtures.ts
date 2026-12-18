/**
 * Shared fixtures of the mechanical re-drive tests (redrive-mechanical*.test.ts),
 * split over files so each stays inside the single-file time cap.
 */
import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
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
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

export const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`;

export const HEAD = "feature/7-stalled";
export const MOVED = "b".repeat(40);

let current: World | null = null;

/** Closes the world the last fixture() opened; each test file calls it after every test. */
export function closeCurrent(): void {
  current?.close();
  current = null;
}

/** The ledger as a drive that just stopped `exit` wrote it, its heartbeat now. */
export function stop(
  exit: number,
  generation: number,
  extra: Partial<Ledger> = {},
): Ledger {
  const ledger = stoppedLedger(7, exit, extra);
  return {
    ...ledger,
    generation,
    driver: {
      ...ledger.driver,
      heartbeat: new Date().toISOString(),
      ...extra.driver,
    },
  };
}

/** PR #7, whose drive stopped `ledger`'s way, as the forge now lists it; its workspace exists, and account a may bill. */
export function fixture(
  pr: { headRefOid?: string; mergeable?: string },
  ledger: (ws: string) => Ledger,
): { w: World; ws: string } {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  withOrigin(w);
  w.setPrs("open", [openPr(7, HEAD, pr)]);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setComments(7, [ledgerComment(701, ledger(ws))]);
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
  return { w, ws };
}

export async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

export const launches = (r: TickReceipt) => r.repos[0]?.launches ?? [];
export const notified = (r: TickReceipt) =>
  (r.repos[0]?.notifications ?? []).map((n) => [n.target, n.cause, n.outcome]);

/** Run one tick that re-drives PR #7, its drive exiting `driveExit`; wait for the exit. */
export async function redrive(w: World, driveExit: number): Promise<string> {
  writeFileSync(join(w.dir, "drive-exit"), String(driveExit));
  const [launched] = launches(await tick(w));
  expect(launched).toMatchObject({ action: "rearm", outcome: "launched" });
  const record = launched?.record ?? "";
  await waitFor("the exit", () => exitWritten(w, record));
  return record;
}
