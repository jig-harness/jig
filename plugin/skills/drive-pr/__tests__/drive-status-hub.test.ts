/**
 * drive-pr suite: drive-status.ts waiting on the hub's change feed, against a
 * fake hub on the loopback address, and with no hub.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeHubCredentials } from "../../../hub/host/credentials.ts";
import { drivePollRecords } from "../../../hub/host/drive-polls.ts";
import {
  signedAnswer,
  signingKey,
} from "../../../hub/host/__tests__/signed-hub.ts";
import { closeDatabase } from "../../../shared/records/db.ts";
import {
  HEAD,
  probeIn,
  REVIEWER_RUN,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const key = signingKey();
const REPOSITORY = "example-org/example-repo";
const homes: string[] = [];
const hubs: { stop(): void }[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.stop();
  for (const home of homes.splice(0)) {
    closeDatabase(
      join(home, ".local/state/jig/dispatch/hub-drive-polls.sqlite"),
    );
    rmSync(home, { recursive: true, force: true });
  }
});

type Release = Record<string, unknown> | "fail";

/** A hub that mints a cursor at once and holds every later call until the test releases it or its hold ends. */
function fakeHub() {
  const requests: { at: number; body: Record<string, unknown> }[] = [];
  let release: ((answer: Release) => void) | null = null;
  let heldSince: number | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push({ at: Date.now(), body });
      if (new URL(request.url).pathname !== "/v1/changes")
        return new Response("not found", { status: 404 });
      if (body.cursor === undefined)
        return signedAnswer(key, request.headers, {
          cursor: "c1",
          changes: [],
          resync: {
            code: "first-call",
            repositories: [],
            queues: [],
            targets: body.targets,
          },
        });
      heldSince = Date.now();
      const answer = await new Promise<Release>((resolve) => {
        release = resolve;
        setTimeout(
          () => resolve({ cursor: body.cursor, changes: [] }),
          Number(body.holdMs),
        );
      });
      release = null;
      heldSince = null;
      if (answer === "fail") return new Response("stopped", { status: 503 });
      return signedAnswer(key, request.headers, answer);
    },
  });
  const hub = {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    heldSince: () => heldSince,
    release(answer: Release) {
      release?.(answer);
    },
    stop: () => server.stop(true),
  };
  hubs.push(hub);
  return hub;
}

/** A home enrolled in `hub` (unless `enrolled` is false), whose machine file names it (unless `named` is false). */
function home(
  hub: { url: string },
  { named = true, enrolled = true } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-drive-hub-"));
  homes.push(dir);
  mkdirSync(join(dir, ".jig"), { recursive: true });
  writeFileSync(
    join(dir, ".jig", "dispatch.yaml"),
    named
      ? `repositories: []\nhub: { url: "${hub.url}", fingerprint: "${key.fingerprint}" }\n`
      : "repositories: []\n",
  );
  if (enrolled)
    expect(
      writeHubCredentials(
        {
          host: "host-1",
          credential: "h".repeat(43),
          watchCredential: "w".repeat(43),
          expiresAt: 4_102_444_800_000,
          url: hub.url,
          fingerprint: key.fingerprint,
        },
        join(dir, ".local/state/jig/dispatch/hub/credentials.json"),
      ).ok,
    ).toBe(true);
  return dir;
}

const lines = (path: string) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];
const stamps = (path: string) =>
  lines(path).map((line) => Number(BigInt(line) / 1_000_000n));

/** Poll `probe` until it holds, for at most `ms`. */
async function until(probe: () => boolean, ms = 20_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

/** A drive waiting on its reviewer, polled by drive-status.ts in its waiting mode. */
function waitingDrive(homeDir: string, args: string[]) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    reviewedSha: null,
    checkRuns: [{ ...REVIEWER_RUN, status: "in_progress", conclusion: null }],
  });
  const times = join(dir, "poll-times.log");
  const log = join(dir, "gh-calls.log");
  const run = probeIn(dir, stateDir, HEAD, [...args, "--no-count"], {
    once: false,
    env: {
      HOME: homeDir,
      USERPROFILE: homeDir,
      JIG_HOME: join(homeDir, ".jig"),
      JIG_GH_CACHE: "off",
      DRIVE_PR_STUB_GH_TIMES: times,
      DRIVE_PR_STUB_GH_LOG: log,
      DRIVE_PR_STATUS_MIN_INTERVAL: "1",
      JIG__REVIEW__REVIEWER_POLL_MAX_SECONDS: "600",
    },
  });
  return { run, times, log };
}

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
    const cursors = hub.requests.map((request) => request.body.cursor ?? null);
    expect(cursors.slice(0, 2)).toEqual([null, "c1"]);
    expect(cursors).toContain("c2");
    expect(hub.requests[1]?.body).toMatchObject({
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
