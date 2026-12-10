/**
 * drive-pr suite: drive-status.ts waiting on the hub's change feed, against a
 * fake hub on the loopback address, and with no hub.
 */
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { drivePollRecords } from "../../../hub/host/drive-polls.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  fakeHub,
  home,
  lines,
  REPOSITORY,
  stamps,
  until,
  useHubFixtures,
  waitingDrive,
} from "./drive-status-hub-fixture.ts";

useDrivePrSuite();
useHubFixtures();

describe("drive-status.ts waits on the hub's change feed", () => {
  it("makes no forge call until its pull request moves, then polls", async () => {
    const hub = fakeHub();
    const homeDir = home(hub);
    const drive = waitingDrive(homeDir, ["--timeout", "15", "--interval", "1"]);
    expect(await until(() => hub.heldSince() !== null)).toBe(true);
    const heldAt = hub.heldSince() ?? 0;
    const callsAtHold = lines(drive.log).length;
    const pollsAtHold = lines(drive.times).length;
    // Three intervals pass while the hub holds the call.
    expect(await until(() => Date.now() - heldAt >= 3_000)).toBe(true);
    expect(lines(drive.log)).toHaveLength(callsAtHold);
    expect(lines(drive.times)).toHaveLength(pollsAtHold);
    const wokeAt = Date.now();
    hub.release({
      cursor: "c2",
      changes: [
        {
          kind: "pull",
          repository: REPOSITORY,
          pull: 999,
          version: 2,
          kinds: ["checks"],
        },
      ],
    });
    expect(await until(() => lines(drive.times).length > pollsAtHold)).toBe(
      true,
    );

    const r = await drive.run;
    expectSpawnExit({ ...r, stdout: JSON.stringify(r.json) }, 4);
    expect(r.state).toBe("AWAITING_REVIEWER");
    const polls = stamps(drive.times);
    expect(polls.filter((at) => at > heldAt && at < wokeAt)).toEqual([]);
    expect(polls.find((at) => at >= wokeAt)).toBeDefined();
    // Minted before the first evaluation, then held on that cursor, then on the next.
    const changes = hub.calls("changes");
    const cursors = changes.map((request) => request.body.cursor ?? null);
    expect(cursors.slice(0, 2)).toEqual([null, "c1"]);
    expect(cursors).toContain("c2");
    expect(changes[1]?.body).toMatchObject({
      targets: [{ kind: "pull", repository: REPOSITORY, pull: 999 }],
    });
    // The polls it did not make are counted on the host.
    const counted = drivePollRecords(
      join(homeDir, ".local/state/jig/dispatch"),
      0,
    );
    expect(counted.ok).toBe(true);
    const saved = counted.ok
      ? counted.value.map((record) => [record.repository, record.body.polls])
      : [];
    expect(saved).toHaveLength(1);
    expect(saved[0]?.[0]).toBe(REPOSITORY);
    expect(Number(saved[0]?.[1])).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it("polls one interval after a call the hub fails, then polls as without a hub", async () => {
    const hub = fakeHub();
    const drive = waitingDrive(home(hub), [
      "--timeout",
      "15",
      "--interval",
      "2",
    ]);
    expect(await until(() => hub.heldSince() !== null)).toBe(true);
    const sentAt = hub.heldSince() ?? 0;
    hub.release("fail");
    const failedAt = Date.now();
    expect(await until(() => lines(drive.times).length >= 2)).toBe(true);
    const second = stamps(drive.times)[1] ?? 0;
    // One interval from the call, never the backoff's 600-second ceiling.
    expect(second).toBeGreaterThanOrEqual(sentAt + 2_000 - 250);
    expect(second).toBeLessThanOrEqual(sentAt + 2_000 + 4_000);

    const r = await drive.run;
    expectSpawnExit({ ...r, stdout: JSON.stringify(r.json) }, 4);
    expect(r.stderr).toContain("change feed did not answer");
    expect(hub.requests.filter((request) => request.at > failedAt)).toEqual([]);
    expect(stamps(drive.times).length).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it("without a hub in the machine file, waits and polls as it always has", async () => {
    const hub = fakeHub();
    for (const homeDir of [
      home(hub, { named: false }),
      home(hub, { enrolled: false }),
    ]) {
      const drive = waitingDrive(homeDir, [
        "--timeout",
        "4",
        "--interval",
        "1",
      ]);
      const r = await drive.run;
      expectSpawnExit({ ...r, stdout: JSON.stringify(r.json) }, 4);
      expect(stamps(drive.times).length).toBeGreaterThanOrEqual(2);
      expect(hub.requests).toEqual([]);
      expect(
        existsSync(
          join(homeDir, ".local/state/jig/dispatch/hub-drive-polls.sqlite"),
        ),
      ).toBe(false);
    }
  }, 60_000);
});
