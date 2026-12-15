/**
 * Dispatcher wiring through the `records.shared` factory:
 * - `openShared` + `listingReader` preserve the tick's single-read comment cache
 *   (zero extra forge reads when reading drive and follow-up claims).
 * - `forgettingWrites` drops PR listings on PR writes and ignores pickup work keys.
 * - `openConfiguredSharedRecords` refuses unknown media and invalid machine files
 *   without throwing, across `settleAtExit`, `settleClearedClaims`, `markerMain`,
 *   and `tickReads.budget()`.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { openConfiguredSharedRecords } from "../lib/shared-records-config.ts";
import { tickReads } from "../lib/tick-reads.ts";
import type { SessionRuntime } from "../lib/runtime/port.ts";

const DISPATCH = resolve(import.meta.dir, "..");
const SHARED = resolve(import.meta.dir, "../../shared");
const DRIVE_FIXTURES = resolve(
  import.meta.dir,
  "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts",
);
const WRITER = { host: "sha256:0123456789abcdef" };

describe("dispatcher records.shared factory wiring", () => {
  it("shares one TickComments read across drive and followup claims (zero extra forge reads)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-shared-tick-"));
    try {
      const code = `
import { ok } from ${JSON.stringify(join(SHARED, "outcome.ts"))};
import { claimBody } from ${JSON.stringify(join(SHARED, "records/forge-claims.ts"))};
import { FOLLOWUP_CLAIM, LAUNCH_CLAIM, launchClaim, manualClaim } from ${JSON.stringify(join(SHARED, "records/launch-claims.ts"))};
import { forgeComment } from ${JSON.stringify(DRIVE_FIXTURES)};
import { tickComments } from ${JSON.stringify(join(DISPATCH, "lib/tick-comments.ts"))};
import { openShared } from ${JSON.stringify(join(DISPATCH, "lib/tick-shared.ts"))};

const driveDraft = {
  stage: "drive",
  pr: 7,
  run: "tick",
  action: "rearm",
  record: "20261214T090000Z-aaaaaaaa",
  host: "sha256:aaaaaaaaaaaaaaaa",
  owner: true,
  facts: "generation 2, exit 16",
  writer: ${JSON.stringify(WRITER)},
};
const commentsData = [
  forgeComment(101, claimBody(LAUNCH_CLAIM, launchClaim(driveDraft, 1, "2026-12-14T09:00:00.000Z")), "drive-bot", "MEMBER"),
  forgeComment(102, claimBody(FOLLOWUP_CLAIM, manualClaim(false, { pr: 7, writer: ${JSON.stringify(WRITER)} })), "drive-bot", "MEMBER"),
];
let forgeListCalls = 0;
const comments = tickComments({
  login: async () => "drive-bot",
  list: async () => {
    forgeListCalls += 1;
    return ok(commentsData);
  },
  trust: () => async () => true,
});
const shared = openShared("acme/web", true, comments, "forge");
const reader = shared.records("drive-bot");
const drives = await reader.list({ repo: "acme/web", pr: 7 }, "drive");
const followups = await reader.list({ repo: "acme/web", pr: 7 }, "followup");
const drivesAgain = await reader.list({ repo: "acme/web", pr: 7 }, "drive");

const ctx = shared.context("drive-bot");
const pickupRelease = await ctx.records.release({ repo: "acme/web", item: "#3216" }, 0);
await reader.list({ repo: "acme/web", pr: 7 }, "drive");

console.log(JSON.stringify({
  driveIds: drives.ok ? drives.value.map((c) => c.id) : null,
  followupIds: followups.ok ? followups.value.map((c) => c.id) : null,
  drivesAgainOk: drivesAgain.ok,
  pickupRelease,
  forgeListCalls,
  medium: ctx.records.medium,
}));
`;
      const proc = Bun.spawn([process.execPath, "-e", code], {
        cwd: dir,
        env: {
          ...process.env,
          HOME: dir,
          JIG_HOME: join(dir, ".jig"),
          XDG_STATE_HOME: join(dir, ".local", "state"),
        },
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
      expect(out.driveIds).toEqual([101]);
      expect(out.followupIds).toEqual([102]);
      expect(out.drivesAgainOk).toBe(true);
      expect(out.pickupRelease).toEqual({ ok: true, value: undefined });
      // All reads hit the single cached listing — zero extra forge reads!
      expect(out.forgeListCalls).toBe(1);
      expect(out.medium).toBe("forge");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an unknown medium in openConfiguredSharedRecords and tickReads.budget()", async () => {
    const bad = openConfiguredSharedRecords({ login: null }, "bogus");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.failure.code).toBe("unknown-medium");
      expect(bad.failure.reason).toContain("bogus");
    }

    const runtime = {
      name: "test",
      sessions: async () => ({ ok: true, workspaces: [] }),
    } as unknown as SessionRuntime;
    const reads = tickReads(
      runtime,
      undefined,
      undefined,
      false,
      "bogus" as unknown as "forge",
    );
    const budget = await reads.budget();
    expect("unreadable" in budget).toBe(true);
    if ("unreadable" in budget) {
      expect(budget.unreadable).toContain("records.shared");
    }
  });

  it("surfaces invalid records.shared cleanly across markerMain, settleAtExit, and settleClearedClaims", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-shared-wiring-"));
    try {
      const jigDir = join(dir, ".jig");
      mkdirSync(jigDir, { recursive: true });
      writeFileSync(
        join(jigDir, "dispatch.yaml"),
        "records:\n  shared: unknown-medium\n",
      );
      const code = `
import { markerMain } from ${JSON.stringify(join(DISPATCH, "marker.ts"))};
import { settleClearedClaims } from ${JSON.stringify(join(DISPATCH, "lib/cleared-claims.ts"))};
import { settleAtExit } from ${JSON.stringify(join(DISPATCH, "lib/shared-launches.ts"))};
import { openConfiguredSharedRecords } from ${JSON.stringify(join(DISPATCH, "lib/shared-records-config.ts"))};

const configured = openConfiguredSharedRecords({ login: "drive-bot" });
const markerExit = await markerMain({ verb: "claim", pr: 7, comment: null, repo: "acme/web" });
const cleared = await settleClearedClaims(
  { id: "20261214T090000Z-aaaaaaaa", repo: "acme/web", stage: "drive", pr: 7, marker: null, unstarted: false },
  ${JSON.stringify(join(dir, "state"))},
  { medium: "unknown-medium", host: "sha256:aaaaaaaaaaaaaaaa" },
);
const exited = await settleAtExit(
  {
    record: {
      version: 1,
      id: "20261214T090000Z-aaaaaaaa",
      token: "tok",
      action: "rearm",
      repo: "acme/web",
      repoPath: ${JSON.stringify(dir)},
      pr: 7,
      item: null,
      account: "acct",
      vendor: "claude",
      configDir: ${JSON.stringify(dir)},
      wallBackoffMs: 1000,
      replaces: null,
      facts: "",
      createdAt: "2026-12-14T09:00:00.000Z",
      workspace: null,
      attempts: [],
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
      sessionId: null,
    },
    state: { kind: "ended", at: "2026-12-14T09:01:00.000Z", exit: 0, signal: null, process: null },
    result: null,
  },
  ${JSON.stringify(join(dir, "state"))},
  "unknown-medium",
);
console.log(JSON.stringify({ configured, markerExit, cleared, exited }));
`;
      const proc = Bun.spawn([process.execPath, "-e", code], {
        cwd: dir,
        env: {
          ...process.env,
          HOME: dir,
          JIG_HOME: jigDir,
          XDG_STATE_HOME: join(dir, ".local", "state"),
        },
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
      expect(out.configured.ok).toBe(false);
      expect(out.markerExit).toBe(1);
      expect(stderr).toContain("records.shared");
      expect(out.cleared.unsettled.length).toBeGreaterThan(0);
      expect(out.cleared.unsettled[0]).toContain("records.shared");
      expect(out.exited.length).toBeGreaterThan(0);
      expect(out.exited[0]).toContain("records.shared");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
