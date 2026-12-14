/**
 * `jig ask` (`drive` and `followup`) routing through the `records.shared`
 * factory: reads claims through `openSharedRecords` with zero extra forge
 * comment listings, and handles unknown configured media cleanly without
 * throwing.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { claimBody } from "../../shared/records/forge-claims.ts";
import {
  FOLLOWUP_CLAIM,
  LAUNCH_CLAIM,
  launchClaim,
  manualClaim,
} from "../../shared/records/launch-claims.ts";
import type { LaunchDraft } from "../../shared/records/shared.ts";
import {
  type AskWorld,
  askWorld,
  comment,
  pullDoc,
  REPO,
} from "./ask-fixtures.ts";

const ASK_DIR = resolve(import.meta.dir, "..");
const WRITER = { host: "sha256:0123456789abcdef" };

let current: AskWorld | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

describe("jig ask records.shared factory wiring", () => {
  it("reads drive and followup claims with zero extra forge comment listings", async () => {
    const w = askWorld();
    current = w;
    w.api("user", { login: "drive-bot" });
    w.api(
      `repos/${REPO}/pulls/7`,
      pullDoc(7, {
        state: "closed",
        merged: true,
        merged_at: "2026-12-14T08:00:00Z",
      }),
    );

    const draft: LaunchDraft = {
      stage: "drive",
      pr: 7,
      run: "tick",
      action: "rearm",
      record: "20261214T090000Z-aaaaaaaa",
      host: "sha256:aaaaaaaaaaaaaaaa",
      owner: true,
      facts: "generation 1, exit 16",
      writer: WRITER,
    };
    const driveComment = comment(
      11,
      claimBody(
        LAUNCH_CLAIM,
        launchClaim(draft, 1, "2026-12-14T09:00:00.000Z"),
      ),
      "drive-bot",
      "MEMBER",
    );
    const followupComment = comment(
      12,
      claimBody(FOLLOWUP_CLAIM, manualClaim(false, { pr: 7, writer: WRITER })),
      "drive-bot",
      "MEMBER",
    );
    w.api(`repos/${REPO}/issues/7/comments`, [driveComment, followupComment]);

    const driveAns = await w.ask([`drive@${REPO}#7`, "--json"]);
    expectSpawnExit(driveAns, 0);
    const followupAns = await w.ask([`followup@${REPO}#7`, "--json"]);
    expectSpawnExit(followupAns, 0);

    const parsedFollowup = JSON.parse(followupAns.stdout);
    expect(parsedFollowup.state).toBe("claimed");

    // Each command lists issues/7/comments at most once (2 commands -> 2 comment reads total).
    const commentCalls = w
      .calls()
      .filter((c) => c.includes(`repos/${REPO}/issues/7/comments`));
    expect(commentCalls).toHaveLength(2);
  });

  it("refuses a medium the machine file does not resolve cleanly in askDrive and askFollowup without throwing", async () => {
    const w = askWorld();
    current = w;
    w.api("user", { login: "drive-bot" });
    w.api(
      `repos/${REPO}/pulls/7`,
      pullDoc(7, {
        state: "closed",
        merged: true,
        merged_at: "2026-12-14T08:00:00Z",
      }),
    );
    w.api(`repos/${REPO}/issues/7/comments`, []);

    const code = `
import { askDrive } from ${JSON.stringify(resolve(ASK_DIR, "lib/drive.ts"))};
import { askFollowup } from ${JSON.stringify(resolve(ASK_DIR, "lib/followup.ts"))};
import { reading } from ${JSON.stringify(resolve(ASK_DIR, "lib/reading.ts"))};

const mk = (station) => ({
  reading: reading(),
  address: { station, repo: ${JSON.stringify(REPO)}, key: "7" },
  name: station + "@${REPO}#7",
  thread: false,
  window: { since: null, all: false },
  login: "drive-bot",
  dispatcher: null,
  host: null,
  checkout: null,
  dispatches: false,
  labelPrefix: null,
  sharedMedium: {
    ok: false,
    failure: {
      code: "unreadable",
      reason: "records.shared must be one of forge: unknown-medium",
    },
  },
});
const driveCtx = mk("drive");
const followupCtx = mk("followup");
const drive = await askDrive(driveCtx);
const followup = await askFollowup(followupCtx);
console.log(JSON.stringify({
  driveSources: driveCtx.reading.sources(),
  followupState: followup.state,
  followupSources: followupCtx.reading.sources(),
}));
`;
    const proc = Bun.spawn([process.execPath, "-e", code], {
      cwd: w.repo,
      env: w.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
    expect(
      out.driveSources.records.some(
        (s: { record: string; read: boolean; detail?: string }) =>
          s.record === "dispatch-launch-claim" &&
          s.read === false &&
          s.detail?.includes("records.shared"),
      ),
    ).toBe(true);
    expect(out.followupState).toBe("unknown");
    expect(
      out.followupSources.records.some(
        (s: { record: string; read: boolean; detail?: string }) =>
          s.record === "dispatch-followup" &&
          s.read === false &&
          s.detail?.includes("records.shared"),
      ),
    ).toBe(true);
  });
});
