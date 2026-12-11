/**
 * The conflict handoff's admission scope, end to end: the accounts a launch's
 * admission set aside (a preflight hold or a failed identity check) reach the
 * drive's launch record, through `admitAccount`, `admitAndOpen` and
 * `launchOne` into `driveRecord`. A regression that drops the set on the way
 * would leave a structurally eligible non-escalating seat looking available,
 * and the handoff would stop a conflict for a re-drive that cannot follow.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { readRecord } from "../lib/launches.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  HEAD_SHA,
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
import { withOrigin } from "./pickup-fixtures.ts";

const HEAD = "feature/7-attach";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/**
 * A re-armable drive of PR #7 with two accounts: a non-escalating one whose
 * identity check fails (its configuration resolves another account), and an
 * escalating one that can take the drive.
 */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\n`,
  );
  withOrigin(w);
  w.setPrs("open", [openPr(7, HEAD)]);
  w.setComments(7, [
    ledgerComment(701, stoppedLedger(7, DRIVE_EXIT.NOT_SETTLED)),
  ]);
  w.setBaseHead(HEAD_SHA);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  writeFileSync(join(w.dir, "drive-exit"), String(DRIVE_EXIT.INDETERMINATE));
  const frontier = {
    ...account(w, "frontier", "frontier@example.com"),
    identity: "another-account@example.com",
  };
  const slow = {
    ...account(w, "slow", "slow@example.com"),
    escalateRepairs: true,
  };
  machineFile(w, [frontier, slow], {}, ["rearm", "notify"]);
  return w;
}

describe("the conflict handoff reaches the launch record with the accounts admission set aside", () => {
  it("launches on the escalating account and leaves the handoff out, because the only non-escalating seat was excluded", async () => {
    const w = fixture();
    const r = await w.dispatch(["--apply", "--json"]);
    expectSpawnExit(r, 0);
    const receipt = JSON.parse(r.stdout) as TickReceipt;
    const launch = receipt.repos[0]?.launches?.find(
      (l) => l.action === "rearm",
    );
    expect(launch).toMatchObject({
      action: "rearm",
      outcome: "launched",
      account: "slow",
    });
    const id = launch?.record ?? "";
    const record = readRecord(id, dispatchState(w));
    expect(record?.escalateConflicts).toBeUndefined();
    await waitFor("the re-arm's exit", () => exitWritten(w, id));
  });
});
