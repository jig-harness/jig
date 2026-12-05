/**
 * dispatch: the 7-day look-back for merges, with no hub
 * (`lib/followup-window.ts`). A tick that holds no owed list (the first
 * after an upgrade) looks back to the follow-up stage's start, as before,
 * and keeps the merges it planned other than done as owed. A later tick
 * looks back 7 days, and still plans every owed merge from before that,
 * its markers read on the forge: one it wanted and did not start yet, one a
 * person's run holds. A merge it planned done leaves its view, and one
 * merged more than 7 days ago that no tick of this host saw gets no
 * follow-up. Each tick runs in a child with its own home (fixtures.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import type { TickReceipt } from "../receipts.ts";
import { manualMarker } from "../lib/followup-marker.ts";
import { mergedPr, SLUG, type World, world } from "./fixtures.ts";
import { account, machineFile } from "./launch-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  followup_command: /followup
`;

const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (days: number) => isoFromMs(currentMs() - days * DAY_MS);
const post = (pr: number) => ({
  pr,
  writer: { host: "sha256:0123456789abcdef" },
});

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/**
 * Merged: PR #2 12 days ago, its follow-up marked done by a person's run;
 * PR #3 10 days ago, held by a person's run not marked done; PR #4 9 days
 * ago with no marker; PR #7 a day ago with no marker. The follow-up stage
 * started 30 days ago.
 */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setPrs("merged", [
    mergedPr(2, "feature/2", ago(12)),
    mergedPr(3, "feature/3", ago(10)),
    mergedPr(4, "feature/4", ago(9)),
    mergedPr(7, "feature/7", ago(1)),
  ]);
  w.setComments(2, [forgeComment(201, manualMarker(true, post(2)))]);
  w.setComments(3, [forgeComment(301, manualMarker(false, post(3)))]);
  w.setComments(4, []);
  w.setComments(7, []);
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["followup"], {
    followup_since: ago(30),
  });
  return w;
}

async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** The follow-ups a receipt plans, and the ones it holds quiet, by target. */
const followups = (receipt: TickReceipt) => {
  const repo = receipt.repos[0];
  return {
    wanted: (repo?.actions ?? [])
      .filter((a) => a.stage === "followup")
      .map((a) => a.target)
      .sort(),
    quiet: (repo?.quiet ?? [])
      .filter((q) => q.class.startsWith("followup-"))
      .map((q) => `${q.class} ${q.target}`)
      .sort(),
  };
};

describe("the follow-up look-back", () => {
  it("looks back to the stage's start on the first tick, then 7 days, keeping in view every merge it still owes", async () => {
    const w = fixture();
    expect(followups(await tick(w))).toEqual({
      wanted: ["PR #4", "PR #7"],
      quiet: ["followup-done PR #2", "followup-held PR #3"],
    });
    // A merge no tick of this host saw while it was in the look-back.
    w.setPrs("merged", [
      mergedPr(2, "feature/2", ago(12)),
      mergedPr(3, "feature/3", ago(10)),
      mergedPr(4, "feature/4", ago(9)),
      mergedPr(6, "feature/6", ago(8)),
      mergedPr(7, "feature/7", ago(1)),
    ]);
    w.setComments(6, []);
    const later = await tick(w);
    expect(followups(later)).toEqual({
      wanted: ["PR #4", "PR #7"],
      quiet: ["followup-held PR #3"],
    });
    expect(
      later.repos[0]?.records.find((r) => r.record === "forge")?.detail,
    ).toContain("and 2 from before it whose follow-up this host still owes");
  }, 120_000);
});
