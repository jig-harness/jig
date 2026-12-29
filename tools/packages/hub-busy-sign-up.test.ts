// Scope: a host's sign-up at a Hub that is too slow to answer (OP-ID-01 to
// OP-ID-05): what is asked again, what the Hub still does after a deadline,
// and what the person learns when an enrollment may stand without its secret.
import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  joinHub,
  type JoinNotice,
} from "../../packages/dispatcher/src/enrollment/join.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../packages/protocol/src/host-proof.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
} from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { administer } from "./hub-team-load/fleet.ts";

type Path = "epoch" | "join" | "join-status" | "join-redeem";
type Send = () => Promise<Response>;
type Stall = "at arrival" | "while handled";

/** Longer than the Hub gives the request. */
const TOO_LONG: Readonly<Record<Path, number>> = {
  epoch: 2_100,
  join: 2_100,
  "join-status": 2_100,
  "join-redeem": 5_200,
};
const refused = (code: string) => expect.objectContaining({ code });

/** A Hub and one host whose clocks a test moves on, so a stall costs no time.
 * Elapsed time moves with the wall time, as it does while a disk hangs. */
async function openBusy() {
  const scratch = enrollmentScratch();
  const elapsed = performance.now.bind(performance);
  const real = globalThis.fetch;
  let ahead = 0;
  performance.now = () => elapsed() + ahead;
  const step = (ms: number) => {
    ahead += ms;
    scratch.advance(ms);
  };

  let armed: { readonly at: Stall; reads: number; ms: number } | undefined;
  let stalls = 0;
  /** The Hub reads its wall clock as a request arrives, and again before it
   * answers. */
  function readClock() {
    if (!armed) return;
    armed.reads += 1;
    const { at, reads, ms } = armed;
    if (at === "at arrival" ? reads !== 1 : reads !== 2) return;
    armed = undefined;
    stalls += 1;
    if (at === "at arrival") queueMicrotask(() => step(ms));
    else step(ms);
  }
  const log: Partial<HostedRecoveryLog> = {};
  const on: { redeem?: () => void } = {};
  const hubScratch = {
    ...scratch,
    clock: {
      ...scratch.clock,
      now() {
        readClock();
        return scratch.clock.now();
      },
    },
  };
  const hub = await openHub(hubScratch, "hub", {
    wrapLog: (inner) => ({
      ...inner,
      append: (entry) => (log.append ?? inner.append)(entry),
      addPartition: (fence, partition) =>
        (log.addPartition ?? inner.addPartition)(fence, partition),
    }),
    watched: (kind, handle) => (message) => {
      const answer = handle(message);
      if (kind === "join.redeem") on.redeem?.();
      return answer;
    },
  });

  const asked: Path[] = [];
  let tap = (_path: Path, send: Send, _init: RequestInit) => send();
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init: RequestInit = {}) => {
      const path = new URL(String(url)).pathname.slice(4) as Path;
      asked.push(path);
      return await tap(path, () => real(url, init), init);
    },
    { preconnect: real.preconnect },
  );
  const count = (path: Path) => asked.filter((one) => one === path).length;
  const host = openHost(scratch, hub);
  return {
    hub,
    host,
    log,
    on,
    step,
    count,
    real,
    stalls: () => stalls,
    tap(next: typeof tap) {
      tap = next;
    },
    /** The next request to `path` meets the stall. */
    stall(path: Path, at: Stall, times = 1) {
      let left = times;
      tap = (asking, send) => {
        if (asking === path && left > 0) {
          left -= 1;
          armed = { at, reads: 0, ms: TOO_LONG[path] };
        }
        return send();
      };
    },
    active: () => hub.admin.hosts().filter(({ status }) => status === "active"),
    async [Symbol.asyncDispose]() {
      globalThis.fetch = real;
      await hub[Symbol.asyncDispose]();
      performance.now = elapsed;
      scratch[Symbol.dispose]();
    },
  };
}

type Busy = Awaited<ReturnType<typeof openBusy>>;

/** The host has what it needs, and the Hub shows it once. */
async function expectJoined({ host, active }: Busy, hostId: string) {
  expect(active()).toMatchObject([{ hostId }]);
  expect(await host.status()).toMatchObject({ hostId });
}

/** One enrollment stands, the host kept nothing, and the person is told which
 * host to end. */
async function expectUncertain(
  { host, active }: Busy,
  joining: Promise<unknown>,
) {
  const error = await joining.then(
    () => undefined,
    (cause: unknown) => cause as Error,
  );
  const [enrolled, ...others] = active();
  expect(others).toEqual([]);
  expect(error).toEqual(refused("join-uncertain"));
  expect(error?.message).toContain(`revoke host ${enrolled?.hostId}`);
  expect(error?.message).toContain("join again");
  expect(host.state.read()).toBeUndefined();
}

for (const at of ["at arrival", "while handled"] as const)
  test.each(["epoch", "join", "join-status"] as const)(
    `a host joins although the Hub stalled ${at} on %s`,
    async (path) => {
      await using busy = await openBusy();
      busy.stall(path, at);
      const { hostId } = await busy.host.join();
      expect(busy.stalls()).toBe(1);
      await expectJoined(busy, hostId);
    },
  );

test("a host joins although the Hub's disk stalled under its join", async () => {
  await using busy = await openBusy();
  const keys = new Set<unknown>();
  const challenges = new Set<unknown>();
  busy.tap((path, send, { body }) => {
    const { payload } = JSON.parse(String(body));
    if (path === "join") keys.add(payload.publicKey);
    if (path === "join") keys.add(payload.encryptionPublicKey);
    if (path === "join" || path === "epoch") challenges.add(payload.challenge);
    return send();
  });
  let stalled = 0;
  busy.log.append = (entry) => {
    if (stalled++ === 0) busy.step(TOO_LONG.join);
    return busy.hub.anchor.append(entry);
  };
  const { hostId } = await busy.host.join();
  expect(busy.count("join")).toBe(2);
  // Two joins, each with an epoch, two keys and a challenge of its own.
  expect([keys.size, challenges.size]).toEqual([4, 4]);
  await expectJoined(busy, hostId);
});

test("a Hub that stays too busy ends the sign-up and leaves nothing to undo", async () => {
  await using busy = await openBusy();
  busy.stall("join", "while handled", Number.POSITIVE_INFINITY);
  const joining = busy.host.join();
  await expect(joining).rejects.toEqual(refused("deadline-passed"));
  await expect(joining).rejects.toThrow(/nothing was enrolled.*join again/i);
  expect(busy.count("join")).toBe(4);
  expect(busy.hub.admin.hosts()).toEqual([]);
});

test.each(["at arrival", "while handled"] as const)(
  "an approval that a redemption stalled %s left unspent is redeemed",
  async (at) => {
    await using busy = await openBusy();
    busy.stall("join-redeem", at);
    const { hostId } = await busy.host.join();
    expect(busy.stalls()).toBe(1);
    expect(busy.count("join")).toBe(1);
    expect(busy.count("join-redeem")).toBe(2);
    await expectJoined(busy, hostId);
  },
);

test("a redemption whose deadline passed under its first commit makes no second", async () => {
  await using busy = await openBusy();
  let stalled = 0;
  busy.log.addPartition = (fence, partition) => {
    if (stalled++ === 0) busy.step(TOO_LONG["join-redeem"]);
    return busy.hub.anchor.addPartition(fence, partition);
  };
  const enrolledAfter: number[] = [];
  busy.tap(async (path, send) => {
    const response = await send();
    if (path === "join-redeem") {
      await Bun.sleep(50);
      enrolledAfter.push(busy.active().length);
    }
    return response;
  });
  const { hostId } = await busy.host.join();
  expect(enrolledAfter).toEqual([0, 1]);
  expect(busy.count("join")).toBe(1);
  await expectJoined(busy, hostId);
});

test("a redemption that waited past its deadline for the writer commits nothing", async () => {
  await using busy = await openBusy();
  const { hub, log, on } = busy;
  const writer = Promise.withResolvers<void>();
  const added: string[] = [];
  log.addPartition = async (fence, partition) => {
    if (partition === trackerPartition("slow")) await writer.promise;
    else added.push(partition);
    return await hub.anchor.addPartition(fence, partition);
  };
  let slow: Promise<unknown> | undefined;
  on.redeem = () => {
    delete on.redeem;
    busy.step(TOO_LONG["join-redeem"]);
    writer.resolve();
  };
  const changes: unknown[] = [];
  busy.tap(async (path, send) => {
    if (path === "join-redeem")
      slow ??= hub.hub.addPartition(trackerPartition("slow"));
    const response = await send();
    if (path === "join-redeem") {
      await slow;
      await Bun.sleep(50);
      changes.push([busy.active().length, added.length]);
    }
    return response;
  });
  const { hostId } = await busy.host.join();
  expect(changes).toEqual([
    [0, 0],
    [1, 1],
  ]);
  await expectJoined(busy, hostId);
});

test("a redemption that the Hub committed too late tells the person", async () => {
  await using busy = await openBusy();
  let commits = 0;
  busy.log.append = (entry) => {
    // The join, its approval, then the redemption.
    if (commits++ === 2) busy.step(TOO_LONG["join-redeem"]);
    return busy.hub.anchor.append(entry);
  };
  await expectUncertain(busy, busy.host.join());
  expect(busy.count("join-redeem")).toBe(1);
  // What the person was told to do gives the computer its place.
  const [stale] = busy.active();
  await busy.hub.admin.revokeHost({
    hostId: stale?.hostId ?? "",
    actor: "operator",
  });
  const { hostId } = await busy.host.join();
  await expectJoined(busy, hostId);
});

test("a redemption whose answer is lost tells the person", async () => {
  await using busy = await openBusy();
  busy.tap(async (path, send) => {
    const response = await send();
    if (path === "join-redeem") throw new TypeError("connection lost");
    return response;
  });
  await expectUncertain(busy, busy.host.join());
});

/** What a proxy says for a Hub that it does not reach. Nobody signed it. */
const badGateway = () => new Response("Bad Gateway", { status: 502 });

test("a host joins although a proxy answered for the Hub on its status", async () => {
  await using busy = await openBusy();
  busy.tap(async (path, send) =>
    path === "join-status" && busy.count(path) === 1
      ? badGateway()
      : await send(),
  );
  const { hostId } = await busy.host.join();
  expect(busy.count("join-status")).toBe(2);
  await expectJoined(busy, hostId);
});

test("a redemption that a proxy answered for the Hub tells the person", async () => {
  await using busy = await openBusy();
  busy.tap(async (path, send) => {
    const response = await send();
    return path === "join-redeem" ? badGateway() : response;
  });
  await expectUncertain(busy, busy.host.join());
});

test("a secret that cannot be saved tells the person", async () => {
  await using busy = await openBusy();
  const { host, hub } = busy;
  const { write } = host.state;
  Object.assign(host.state, {
    write() {
      throw new Error("no space left on device");
    },
  });
  await expectUncertain(busy, host.join());
  Object.assign(host.state, { write });
  expect(hub.admin.hosts()).toHaveLength(1);
});

test("a secret that was saved before its folder failed stays in use", async () => {
  await using busy = await openBusy();
  const { host } = busy;
  const { write } = host.state;
  Object.assign(host.state, {
    write(enrollment: Parameters<typeof write>[0]) {
      write(enrollment);
      throw new Error("the folder was not synced");
    },
  });
  await expect(host.join()).rejects.toThrow("the folder was not synced");
  Object.assign(host.state, { write });
  await expectJoined(busy, host.state.read()?.hostId ?? "");
});

test("a redemption that arrives after the person's wait enrolls nobody", async () => {
  await using busy = await openBusy();
  const late: Send[] = [];
  busy.tap(async (path, send) => {
    if (path !== "join-redeem") return await send();
    late.push(send);
    throw new TypeError("connection lost");
  });
  const joining = busy.host.join();
  await expect(joining).rejects.toEqual(refused("join-uncertain"));
  await expect(joining).rejects.toThrow(/wait ten minutes.*revoke host/i);
  expect(late).toHaveLength(4);
  busy.step(600_000);
  for (const send of late) expect((await send()).status).not.toBe(200);
  expect(busy.hub.admin.hosts()).toEqual([]);
});

test("two redemptions of one approval at once enroll one host", async () => {
  await using busy = await openBusy();
  const { on } = busy;
  let delayed: Send | undefined;
  let first: Promise<Response> | undefined;
  busy.tap(async (path, send) => {
    if (path !== "join-redeem") return await send();
    if (!delayed) {
      delayed = send;
      throw new TypeError("connection lost");
    }
    // The request that seemed lost reaches the Hub right before the second.
    const arrived = Promise.withResolvers<void>();
    on.redeem = arrived.resolve;
    first = delayed();
    await arrived.promise;
    return await send();
  });
  await expectUncertain(busy, busy.host.join());
  expect(busy.count("join-redeem")).toBe(2);
  expect((await first)?.status).toBe(200);
});

const changed = (init: RequestInit, change: object) => {
  const message = JSON.parse(String(init.body));
  Object.assign(message.payload, change);
  init.body = JSON.stringify(message);
};

test.each([
  ["epoch", "instance-mismatch", { expectedInstanceId: "other" }],
  ["join", "invalid-request", { hostMode: "integration" }],
  ["join-status", "unauthorized", { pollToken: "A".repeat(43) }],
  ["join-redeem", "signature-invalid", { initialIncarnation: "other" }],
] as const)(
  "a refusal of %s for good ends the sign-up at the first answer",
  async (path, code, change) => {
    await using busy = await openBusy();
    const { real } = busy;
    busy.tap(async (asking, send, init) => {
      if (asking !== path) return await send();
      changed(init, change);
      return await real(`${busy.hub.pin.hubUrl}/v1/${path}`, init);
    });
    await expect(busy.host.join()).rejects.toEqual(refused(code));
    expect(busy.count(path)).toBe(1);
    expect(busy.hub.admin.hosts()).toEqual([]);
  },
);

/** Ends the Hub right before its n-th log entry after the partition of the
 * host that redeems: the partition stands alone, or the enrollment too. */
const KILL = `
const { existsSync, writeFileSync } = require("node:fs");
const { Database } = require("bun:sqlite");
const { run } = Database.prototype;
let left = 0;
Database.prototype.run = function (sql, ...rest) {
  if (left > 0 && sql.startsWith("INSERT INTO recovery_entry ") && --left === 0) {
    writeFileSync(process.env.JIG_TEST_KILLED, "");
    process.kill(process.pid, "SIGKILL");
  }
  if (sql.startsWith("INSERT INTO anchor_head ") && String(rest[0]?.[1]).startsWith("host:"))
    left = Number(process.env.JIG_TEST_KILL_BEFORE);
  return run.call(this, sql, ...rest);
};
`;

test.each([
  [1, "its enrollment", "joins"],
  [2, "its grant", "tells the person"],
] as const)(
  "a host whose Hub was killed before commit %i, %s, %s",
  async (killBefore, _what, outcome) => {
    await withProgram(async (program) => {
      const { cwd, config, clock, run, serve } = program;
      const overrides = {
        recoveryLogPath: join(cwd, "recovery.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      };
      const killed = join(cwd, "killed");
      const preload = join(cwd, "kill.js");
      writeFileSync(preload, KILL);
      const hubKeyFingerprint = keyFingerprint(
        wirePublicKey(
          createPublicKey(readFileSync(config.signingKeyFile, "utf8")),
        ),
      );
      run("provision", overrides);
      const state = openEnrollmentState(join(cwd, "host"), config.instanceId);
      const notices: JoinNotice[] = [];
      let joining: Promise<unknown> | undefined;
      let port = 0;
      await serve(
        async ({ host }) => {
          // A new Hub enrolls nobody in its first six minutes.
          clock.set(400_000);
          const hubUrl = new URL(host).origin;
          port = Number(new URL(host).port);
          joining = joinHub(
            { hubUrl, instanceId: config.instanceId, hubKeyFingerprint },
            request,
            state,
            (notice) => notices.push(notice),
            {
              now: clock.now,
              async sleep() {
                const [notice] = notices.splice(0);
                if (notice) await administer(program, "approve", notice);
                await Bun.sleep(25);
              },
            },
          ).then(
            () => "joins",
            (error: unknown) => error,
          );
          let ended = false;
          void joining.then(() => {
            ended = true;
          });
          while (!existsSync(killed) && !ended) await Bun.sleep(10);
        },
        {
          overrides,
          preload,
          crash: true,
          env: {
            JIG_TEST_KILLED: killed,
            JIG_TEST_KILL_BEFORE: String(killBefore),
          },
        },
      );
      expect(existsSync(killed)).toBe(true);
      await serve(
        async () => {
          const ended = await joining;
          const hosts = await administer<{ hostId: string; status: string }[]>(
            program,
            "hosts",
          );
          expect(hosts).toMatchObject([{ status: "active" }]);
          if (outcome === "joins") expect(ended).toBe("joins");
          else expect(ended).toEqual(refused("join-uncertain"));
          expect(state.read()?.hostId).toBe(
            outcome === "joins" ? hosts[0]?.hostId : undefined,
          );
        },
        {
          overrides: {
            ...overrides,
            listeners: {
              ...config.listeners,
              host: { hostname: "127.0.0.1", port },
            },
          },
        },
      );
    });
  },
  60_000,
);
