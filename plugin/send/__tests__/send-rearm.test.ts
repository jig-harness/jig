import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { worktreePathKey } from "../../skills/drive-pr/scripts/lib/state/actor.ts";
import {
  CLONE_ID_FILE,
  peekCloneKey,
} from "../../skills/drive-pr/scripts/lib/state/clone-key.ts";
import { writeDriverRecord } from "../../skills/drive-pr/scripts/lib/ledger-stop.ts";
import { hostLabel } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { stoppedLedger } from "../../dispatch/__tests__/fixtures.ts";
import {
  claimRecord,
  recordExit,
  writeRecord,
} from "../../dispatch/lib/launches.ts";
import { REARM_REQUEST } from "../../dispatch/lib/rearm-binding.ts";
import { claimBody, readClaim } from "../../shared/records/forge-claims.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { isNeed } from "../../dispatch/lib/line.ts";
import {
  stationContextOf,
  stationDecision,
} from "../../dispatch/lib/line-station.ts";
import {
  rearmLockNeeds,
  recordRearmLockRead,
} from "../../dispatch/lib/rearm-lock-needs.ts";
import { statePath } from "../../dispatch/lib/state.ts";
import {
  comment,
  ledgerOn,
  pullRequest,
  REPO,
  runningLedger,
  type SendWorld,
  sendWorld,
} from "./send-fixtures.ts";

let current: SendWorld | null = null;
afterEach(() => {
  current?.close();
  current = null;
});
const ADDRESS = `drive@${REPO}#12`;
function world() {
  current = sendWorld();
  current.stoppedDriver(12);
  return current;
}

function refusedInitialArm(w: SendWorld, head: string): void {
  const id = "20261105T100000Z-abcdef12";
  const at = "2026-11-05T10:00:00Z";
  writeRecord(
    {
      version: 1,
      id,
      token: "token",
      action: "rearm",
      repo: REPO,
      repoPath: w.repo,
      pr: 12,
      item: null,
      account: "a",
      vendor: "claude",
      configDir: w.root,
      wallBackoffMs: 1,
      replaces: null,
      facts: `no ledger, head ${head}`,
      createdAt: at,
      workspace: { id: "ws", path: w.tree },
      attempts: [],
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
    },
    w.state,
  );
  claimRecord(
    id,
    {
      hostId: "",
      host: "h",
      bootId: "b",
      pid: 1,
      start: "s",
      claimedAt: at,
    },
    w.state,
  );
  recordExit(
    id,
    {
      at,
      code: 2,
      signal: null,
      beforeStage: true,
      wrapperRefused: "changed",
    },
    w.state,
  );
}

/** A clone key of another host's, and when a died driver's run began. */
const DIED_CLONE = "0123456789abcdef";
const DIED_STARTED = "2026-12-05T08:00:00.000Z";

/** A died driver's ledger identity: its clone and its tree's actor. */
interface DiedDriver {
  clone: string;
  actor: string;
}

/**
 * Make the world's tree a clone of its own and record a driver run of PR #12
 * in it on this host, which released its locks and whose pid no longer runs.
 */
async function diedDriver(w: SendWorld): Promise<DiedDriver> {
  const child = Bun.spawn([process.execPath, "-e", ""], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
  expectSpawnExit(
    Bun.spawnSync(["git", "init", "-q", w.tree], {
      stdout: "pipe",
      stderr: "pipe",
    }),
    0,
  );
  const common = join(w.tree, ".git");
  writeFileSync(join(common, CLONE_ID_FILE), `${randomUUID()}\n`);
  const key = peekCloneKey(common) ?? "";
  const drives = join(w.root, "drive-state");
  w.env.DRIVE_PR_STATE_DIR = drives;
  const stateDir = join(drives, key);
  mkdirSync(stateDir, { recursive: true });
  writeDriverRecord(stateDir, "12", {
    worktree: w.tree,
    started: DIED_STARTED,
    pid: child.pid,
    host: hostname(),
    released: true,
  });
  return {
    clone: `${key}@${hostLabel()}`,
    actor: `wt-${worktreePathKey(realpathSync(w.tree))}`,
  };
}

/** PR #12's ledger, running in `died`'s clone and tree, its heartbeat fresh. */
function diedLedger(died: DiedDriver) {
  const ledger = runningLedger(12);
  ledger.driver = { ...ledger.driver, ...died, started: DIED_STARTED };
  return ledger;
}

describe("jig send rearm", () => {
  it("reports a refused initial arm and binds the operator retry to its head", async () => {
    const w = world();
    pullRequest(w, 12, [], []);
    const head = "a".repeat(40);
    refusedInitialArm(w, head);

    const ask = await w.jig(["ask", ADDRESS, "--json"]);
    expectSpawnExit(ask, 0);
    expect(JSON.parse(ask.stdout).waitsOn).toMatchObject({
      person: "re-arm",
      why: expect.stringContaining(`jig send ${ADDRESS} rearm`),
    });
    const drive = await w.send([ADDRESS, "drive"]);
    expectSpawnExit(drive, 1);
    expect(drive.stderr).toContain(`jig send ${ADDRESS} rearm`);
    pullRequest(w, 12, ["jig:drive"], []);
    const alreadyLabeled = await w.send([ADDRESS, "drive"]);
    expectSpawnExit(alreadyLabeled, 1);
    expect(alreadyLabeled.stderr).toContain(`jig send ${ADDRESS} rearm`);
    const dry = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain(head);
    expect(w.writes()).toEqual([]);
    const rearm = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(rearm, 0);
    expect(w.writes()).toContainEqual([
      "pr",
      "edit",
      "12",
      "--repo",
      REPO,
      "--add-label",
      "jig:rearm",
    ]);
    const { body } = JSON.parse(
      readFileSync(join(w.dir, "gh-posted-comment.json"), "utf8"),
    );
    expect(readClaim(REARM_REQUEST, body)).toMatchObject({
      ok: true,
      value: { payload: { label: "jig:rearm", armHead: head } },
    });
  }, 20_000);

  for (const state of [null, "contested", "unreadable"] as const) {
    it(`refuses an initial-arm retry when the local lock ${state === null ? "listing failed" : `is ${state}`}`, async () => {
      const w = world();
      pullRequest(w, 12, [], []);
      refusedInitialArm(w, "a".repeat(40));
      const listing = w.env.JIG_ASK_DRIVES_SCRIPT as string;
      writeFileSync(
        listing,
        state === null
          ? "process.exit(1);"
          : `console.log(JSON.stringify({ rows: [{ kind: "pr", key: "12", state: ${JSON.stringify(state)}, diag: { worktree: ${JSON.stringify(w.tree)} } }] }));`,
      );

      const retry = await w.send([ADDRESS, "rearm"]);
      expectSpawnExit(retry, 1);
      expect(retry.stderr).toContain(
        state === null
          ? "the driver lock could not be read"
          : `the local driver lock is ${state}`,
      );
      expect(w.writes()).toEqual([]);
    }, 20_000);
  }

  it("withdraws a pending rearm and refuses if there is no request label", async () => {
    const w = world();
    const ledger = stoppedLedger(12, 12);
    const request = comment(
      702,
      claimBody(REARM_REQUEST, {
        key: "rearm",
        generation: ledger.generation,
        writer: localWriter("forge"),
        payload: { label: "jig:rearm", stopComment: 701 },
        text: "Requested a re-arm.",
      }),
    );
    pullRequest(
      w,
      12,
      ["jig:rearm", "jig:hold"],
      [ledgerOn(701, ledger), request],
    );
    const withdrawn = await w.send([ADDRESS, "withdraw-rearm"]);
    expectSpawnExit(withdrawn, 0);
    expect(withdrawn.stdout).toContain("removed from pull request 12");
    expect(w.writes().at(-1)).toEqual([
      "pr",
      "edit",
      "12",
      "--repo",
      REPO,
      "--remove-label",
      "jig:rearm",
    ]);
    const { body } = JSON.parse(
      readFileSync(join(w.dir, "gh-posted-comment.json"), "utf8"),
    );
    expect(readClaim(REARM_REQUEST, body)).toMatchObject({
      ok: true,
      value: {
        payload: { label: "jig:rearm", requestId: 702, stopComment: null },
      },
    });
    const writes = w.writes();
    pullRequest(w, 12, ["jig:hold"], [ledgerOn(701, stoppedLedger(12, 12))]);
    const absent = await w.send([ADDRESS, "withdraw-rearm"]);
    expectSpawnExit(absent, 1);
    expect(absent.stderr).toContain("no rearm request to withdraw");
    expect(w.writes()).toEqual(writes);
  });

  it("refuses a new request while an earlier delivered request still awaits acknowledgment even with no forge label", async () => {
    const w = world();
    pullRequest(w, 12, [], [ledgerOn(701, stoppedLedger(12, 12))]);
    writeRecord(
      {
        version: 1,
        id: "20261105T100000Z-abcdef12",
        token: "token",
        action: "rearm",
        repo: REPO,
        repoPath: w.repo,
        pr: 12,
        item: null,
        account: "a",
        vendor: "claude",
        configDir: w.root,
        wallBackoffMs: 1,
        replaces: null,
        facts: "old",
        createdAt: "2026-11-05T10:00:00Z",
        workspace: { id: "ws", path: w.tree },
        attempts: [
          { at: "2026-11-05T10:00:00Z", outcome: "sent", detail: "accepted" },
        ],
        agentId: null,
        model: null,
        effort: null,
        released: false,
        command: null,
        marker: null,
        rearmLabel: "jig:rearm",
      },
      w.state,
    );
    const pending = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(pending, 1);
    expect(pending.stderr).toContain("awaiting acknowledgment");
    expect(w.writes()).toEqual([]);
  });
  it("writes the request for a stopped ledger in its existing tree, with dry run leaving no record", async () => {
    const w = world();
    const ledger = stoppedLedger(12, 12);
    pullRequest(w, 12, [], [ledgerOn(701, ledger)]);
    const dry = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain(w.tree);
    expect(w.writes()).toEqual([]);
    const real = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(real, 0);
    expect(w.writes()).toContainEqual([
      "pr",
      "edit",
      "12",
      "--repo",
      REPO,
      "--add-label",
      "jig:rearm",
    ]);
    const { body } = JSON.parse(
      readFileSync(join(w.dir, "gh-posted-comment.json"), "utf8"),
    );
    expect(readClaim(REARM_REQUEST, body)).toMatchObject({
      ok: true,
      value: {
        generation: ledger.generation,
        payload: { label: "jig:rearm", stopComment: 701 },
      },
    });
    expect(w.writes().map(([cmd]) => cmd)).toEqual(["api", "pr"]);
    expect(real.stdout).toContain("admitted account");
  });
  it("rearms a stale converged ledger and refuses at its verified head", async () => {
    const w = world();
    pullRequest(
      w,
      12,
      [],
      [ledgerOn(701, stoppedLedger(12, 0, { verifiedSha: "a".repeat(40) }))],
    );
    const current = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(current, 1);
    expect(current.stderr).toContain("still at the verified head");

    pullRequest(
      w,
      12,
      [],
      [ledgerOn(701, stoppedLedger(12, 0, { verifiedSha: "b".repeat(40) }))],
    );
    expectSpawnExit(await w.send([ADDRESS, "rearm"]), 0);
    expect(w.writes().map(([cmd]) => cmd)).toEqual(["api", "pr"]);
  });
  it("says a MAX_ROUNDS stop's re-arm grants one more round budget, and only for that stop", async () => {
    const w = world();
    pullRequest(w, 12, [], [ledgerOn(701, stoppedLedger(12, 6))]);
    const spent = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(spent, 0);
    expect(spent.stdout).toContain("round budget (MAX_ROUNDS)");
    expect(spent.stdout).toContain("one more round budget");
    pullRequest(w, 12, [], [ledgerOn(701, stoppedLedger(12, 12))]);
    const other = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(other, 0);
    expect(other.stdout).not.toContain("round budget");
  });
  it("rearms a stopped drive from its lock without starting CI hold diagnosis", async () => {
    const w = world();
    pullRequest(w, 12, [], [ledgerOn(701, stoppedLedger(12, 12))]);
    const diagnosed = join(w.root, "diagnosed");
    const listing = w.env.JIG_ASK_DRIVES_SCRIPT as string;
    const rows = {
      rows: [
        { kind: "pr", key: "12", state: "stale", diag: { worktree: w.tree } },
      ],
    };
    writeFileSync(
      listing,
      `if (!process.argv.includes("--lock-only")) {
        await Bun.write(${JSON.stringify(diagnosed)}, "diagnosis started");
        process.exit(1);
      }
      console.log(JSON.stringify(${JSON.stringify(rows)}));`,
    );
    expectSpawnExit(await w.send([ADDRESS, "rearm"]), 0);
    expect(existsSync(diagnosed)).toBe(false);
    expect(w.writes()).toContainEqual([
      "pr",
      "edit",
      "12",
      "--repo",
      REPO,
      "--add-label",
      "jig:rearm",
    ]);
  });
  it("rearms a stopped liveness read from the original clone only after a clear recheck", async () => {
    const w = world();
    const ledger = stoppedLedger(12, 1);
    ledger.driver.probe = {
      code: 1,
      state: "LIVENESS_READ_FAILED",
      reason: "confined-helper: environ read failed (EACCES)",
      failure: "read",
    };
    pullRequest(w, 12, [], [ledgerOn(701, ledger)]);
    const listing = w.env.JIG_ASK_DRIVES_SCRIPT as string;
    const setLock = (clone: string, fault?: string | null) => {
      const row = {
        kind: "pr",
        key: "12",
        state: fault === undefined ? "empty" : "stale",
        diag: { worktree: w.tree },
        ...(fault === undefined
          ? {}
          : { pendingPass: { reason: ledger.driver.probe?.reason, fault } }),
      };
      writeFileSync(
        listing,
        `console.log(JSON.stringify(${JSON.stringify({ clone, rows: [row] })}));`,
      );
    };

    setLock("another-clone", null);
    const foreign = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(foreign, 1);
    expect(foreign.stderr).toContain("original clone");

    setLock(
      ledger.driver.clone,
      "confined-helper: environ read failed (EACCES)",
    );
    const blocked = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(blocked, 1);
    expect(blocked.stderr).toContain("confined-helper");

    setLock(ledger.driver.clone, null);
    expectSpawnExit(await w.send([ADDRESS, "rearm", "--dry-run"]), 0);
    setLock(ledger.driver.clone);
    expectSpawnExit(await w.send([ADDRESS, "rearm", "--dry-run"]), 0);
  });

  it("refuses a failed lock read and records one investigation need for that stop", async () => {
    const w = world();
    const ledger = stoppedLedger(12, 12);
    pullRequest(w, 12, [], [ledgerOn(701, ledger)]);
    const listing = w.env.JIG_ASK_DRIVES_SCRIPT as string;
    writeFileSync(listing, "process.exit(1);");
    const dry = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(dry, 1);
    expect(existsSync(statePath(w.state))).toBe(false);
    for (let attempt = 0; attempt < 2; attempt++) {
      const real = await w.send([ADDRESS, "rearm"]);
      expectSpawnExit(real, 1);
      expect(real.stderr).toContain("the driver lock could not be read");
      expect(real.stderr).toContain(
        "listing failed: the drive's listing exited 1",
      );
      expect(real.stderr).toContain("recorded a need");
    }
    expect(w.writes()).toEqual([]);
    const drive = {
      number: 12,
      url: `https://github.com/${REPO}/pull/12`,
      title: "A change",
      head: "work",
      class: "re-armable" as const,
      why: "The drive stopped",
      evidence: {
        driver: "stopped",
        generation: ledger.generation,
        heartbeat: ledger.driver.heartbeat,
      },
    };
    const needs = rearmLockNeeds(REPO.toUpperCase(), [drive], w.state);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      cause: "needs-person",
      target: "PR #12",
      reason: expect.stringContaining("exited 1"),
      evidence: { stewardAct: "Investigate" },
    });
    expect(
      needs
        .filter(isNeed)
        .map((need) =>
          stationDecision(need, stationContextOf(REPO, undefined)),
        ),
    ).toEqual([null]);
    expect(
      rearmLockNeeds(
        REPO,
        [
          {
            ...drive,
            evidence: { ...drive.evidence, generation: ledger.generation + 1 },
          },
        ],
        w.state,
      ),
    ).toEqual([]);
    writeFileSync(listing, "console.log(JSON.stringify({ rows: [] }));");
    expectSpawnExit(await w.send([ADDRESS, "rearm"]), 1); // The now-readable fixture has no worktree.
    expect(rearmLockNeeds(REPO, [drive], w.state)).toEqual([]);
  });
  it("refuses a running ledger, a live local lock and a stop a person recorded", async () => {
    const w = world();
    pullRequest(w, 12, [], [ledgerOn(701, runningLedger(12))]);
    expectSpawnExit(await w.send([ADDRESS, "rearm"]), 1);
    pullRequest(w, 12, [], [ledgerOn(701, stoppedLedger(12, 12))]);
    w.liveDriver(12, 3);
    const live = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(live, 1);
    expect(live.stderr).toContain("still held");
    w.stoppedDriver(12);
    const ledger = stoppedLedger(12, 12);
    ledger.driver.personStop = {
      reason: "operator stopped it",
      at: new Date().toISOString(),
    };
    pullRequest(w, 12, [], [ledgerOn(701, ledger)]);
    const person = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(person, 1);
    expect(person.stderr).toContain("person");
    expect(w.writes()).toEqual([]);
  });

  it("rearms a running ledger whose driver this host shows gone once no launch holds it", async () => {
    const w = world();
    const ledger = diedLedger(await diedDriver(w));
    pullRequest(w, 12, [], [ledgerOn(701, ledger)]);
    const real = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(real, 0);
    expect(w.writes()).toContainEqual([
      "pr",
      "edit",
      "12",
      "--repo",
      REPO,
      "--add-label",
      "jig:rearm",
    ]);
    const { body } = JSON.parse(
      readFileSync(join(w.dir, "gh-posted-comment.json"), "utf8"),
    );
    expect(readClaim(REARM_REQUEST, body)).toMatchObject({
      ok: true,
      value: { generation: ledger.generation, payload: { stopComment: 701 } },
    });
  });
  it("refuses a running ledger whose driver this host cannot show gone, saying it may be dead", async () => {
    const w = world();
    const died = await diedDriver(w);
    const elsewhere = diedLedger({
      ...died,
      clone: `${DIED_CLONE}@ffffffffffffffff`,
    });
    pullRequest(w, 12, [], [ledgerOn(701, elsewhere)]);
    const refused = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(refused, 1);
    expect(refused.stderr).toContain("may be dead");
    expect(refused.stderr).toContain("is not on this host");
    expect(w.writes()).toEqual([]);
  });

  it("keeps a need until a complete read proves its ledger advanced", () => {
    const w = world();
    const drive = {
      number: 12,
      url: `https://github.com/${REPO}/pull/12`,
      title: "A change",
      head: "work",
      class: "re-armable" as const,
      why: "The drive stopped",
      evidence: { driver: "stopped", generation: 12, heartbeat: "a" },
    };
    recordRearmLockRead(REPO, 12, 12, "a", "listing failed", w.state);

    expect(rearmLockNeeds(REPO, [], w.state, undefined, true)).toEqual([]);
    expect(rearmLockNeeds(REPO, [drive], w.state)).toHaveLength(1);
    expect(
      rearmLockNeeds(
        REPO,
        [
          {
            ...drive,
            evidence: { driver: "running", generation: 13, heartbeat: "b" },
          },
        ],
        w.state,
        undefined,
        true,
      ),
    ).toEqual([]);
    expect(rearmLockNeeds(REPO, [drive], w.state)).toEqual([]);
  });
  it("refuses a stopped ledger with no tree here and a duplicate request", async () => {
    const w = sendWorld();
    current = w;
    pullRequest(w, 12, [], [ledgerOn(701, stoppedLedger(12, 12))]);
    expectSpawnExit(await w.send([ADDRESS, "rearm"]), 1);
    w.stoppedDriver(12);
    pullRequest(w, 12, ["jig:rearm"], [ledgerOn(701, stoppedLedger(12, 12))]);
    const duplicate = await w.send([ADDRESS, "rearm"]);
    expectSpawnExit(duplicate, 1);
    expect(duplicate.stderr).toContain("already carries");
    expect(w.writes()).toEqual([]);
  });
});
