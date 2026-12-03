/**
 * A drive's launch record of unknown process that a person clears with
 * `jig dispatch clear`: its own launch claim on the pull request is ended in
 * the same command, so `jig ask` no longer names the claim as the drive's
 * holder and `jig send … rearm` is no longer refused for it. A claim the
 * forge does not let it end is named, with its own exit.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { stoppedLedger } from "../../dispatch/__tests__/fixtures.ts";
import {
  claimRecord,
  type LaunchRecord,
  writeRecord,
} from "../../dispatch/lib/launches.ts";
import { hostOf } from "../../dispatch/lib/shared-launches.ts";
import { claimBody } from "../../shared/records/forge-claims.ts";
import {
  launchClaim,
  LAUNCH_CLAIM,
} from "../../shared/records/launch-claims.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { currentIso } from "../../shared/time.ts";
import type { AskAnswer } from "../../ask/lib/answer.ts";
import {
  comment,
  ledgerOn,
  pullRequest,
  REPO,
  type SendWorld,
  sendWorld,
} from "./send-fixtures.ts";

const RECORD = "20261105T100000Z-abcdef12";
const ADDRESS = `drive@${REPO}#12`;
const CLAIM = 703;

let current: SendWorld | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** A re-arm's launch record of PR 12, its launch answered as started at `now`. */
function rearmRecord(w: SendWorld, now: string): LaunchRecord {
  return {
    version: 1,
    id: RECORD,
    token: "token",
    action: "rearm",
    repo: REPO,
    repoPath: w.repo,
    pr: 12,
    item: null,
    account: "account-a",
    vendor: "claude",
    configDir: join(w.root, "config-a"),
    wallBackoffMs: 3_600_000,
    replaces: null,
    facts: "",
    createdAt: now,
    workspace: { id: "repo-1::ws", path: w.repo },
    attempts: [{ at: now, outcome: "sent", detail: "accepted" }],
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
  };
}

/** A stopped drive of PR 12 whose re-arm launch record is of unknown process, with this host's open launch claim on the pull request. */
function heldByClearable(): SendWorld {
  const w = sendWorld();
  current = w;
  w.stoppedDriver(12);
  const now = currentIso();
  const record = rearmRecord(w, now);
  writeRecord(record, w.state);
  // Claimed on a host this machine cannot see: its state reads unknown.
  claimRecord(
    RECORD,
    {
      hostId: "another-host-id",
      host: "another-host",
      bootId: "another-boot",
      pid: 4242,
      start: "Mon Nov  2 10:00:00 2026",
      claimedAt: now,
    },
    w.state,
  );
  const claim = launchClaim(
    {
      stage: "drive",
      pr: 12,
      run: "tick",
      action: "rearm",
      record: RECORD,
      host: hostOf(w.state),
      owner: true,
      facts: "stopped",
      writer: localWriter("forge", "maintainer"),
    },
    1,
  );
  pullRequest(
    w,
    12,
    [],
    [
      ledgerOn(701, stoppedLedger(12, 12)),
      comment(CLAIM, claimBody(LAUNCH_CLAIM, claim), "maintainer", "MEMBER"),
    ],
  );
  return w;
}

async function ask(w: SendWorld): Promise<AskAnswer> {
  const r = await w.ask([ADDRESS, "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as AskAnswer;
}

describe("jig dispatch clear of a drive's launch record", () => {
  it("ends this host's launch claim, so ask reads no holder and send rearm is not refused", async () => {
    const w = heldByClearable();
    const before = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(before, 1);
    expect(before.stderr).toContain("still held");

    const cleared = await w.jig(["dispatch", "clear", RECORD]);
    expectSpawnExit(cleared, 0);
    expect(JSON.parse(cleared.stdout)).toMatchObject({
      record: RECORD,
      cleared: true,
      state: "unknown",
      claims: {
        stage: "drive",
        pr: 12,
        ended: [CLAIM],
        released: [],
        unsettled: [],
      },
    });
    expect(
      w
        .writes()
        .some(
          (a) =>
            a.includes("PATCH") && a.join(" ").includes(`comments/${CLAIM}`),
        ),
    ).toBe(true);

    const answer = await ask(w);
    expect(answer.holder).toBe("none");
    const rearm = await w.send([ADDRESS, "rearm", "--dry-run"]);
    expectSpawnExit(rearm, 0);
  });

  it("clears the record but names the claim it could not end, with its own exit", async () => {
    const w = heldByClearable();
    writeFileSync(join(w.dir, "comment-write-fail"), "");

    const cleared = await w.jig(["dispatch", "clear", RECORD]);
    expectSpawnExit(cleared, 4);
    expect(JSON.parse(cleared.stdout)).toMatchObject({
      record: RECORD,
      cleared: true,
      claims: { ended: [], unsettled: [expect.stringContaining(`${CLAIM}`)] },
    });
    expect(cleared.stderr).toContain(`claim comment ${CLAIM}`);
    expect(cleared.stderr).toContain("next --apply tick");

    // The record is gone; the claim still holds until a tick ends it.
    expectSpawnExit(await w.jig(["dispatch", "clear", RECORD]), 2);
    const answer = await ask(w);
    expect(answer.holder).toMatchObject({ host: "this machine" });
  });
});
