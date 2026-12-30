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
import type { Enrollment } from "../../packages/protocol/src/enrollment-file.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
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
  const on: {
    redeem?: () => void;
    before?: (kind: string) => void;
    /** The reply is framed, and the Hub has not looked at the time again. */
    framed?: () => void;
  } = {};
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
      async withCurrentFence(fence, run, use) {
        const framed = await inner.withCurrentFence(fence, run, use);
        on.framed?.();
        return framed;
      },
    }),
    watched: (kind, handle) => (message) => {
      on.before?.(kind);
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
    another: (name: string) => openHost(scratch, hub, name),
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

test.each(["epoch", "join", "join-status"] as const)(
  "a host joins although a proxy answered for the Hub on %s",
  async (path) => {
    await using busy = await openBusy();
    busy.tap(async (asking, send) =>
      asking === path && busy.count(path) === 1 ? badGateway() : await send(),
    );
    const { hostId } = await busy.host.join();
    expect(busy.count(path)).toBe(2);
    await expectJoined(busy, hostId);
  },
);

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

/** A disk that fails after `write` has kept what it keeps. */
function failAfter(
  { host }: Busy,
  write: (enrollment: Enrollment) => void,
): Disposable {
  const { state } = host;
  const { read, write: real } = state;
  Object.assign(state, {
    write(enrollment: Enrollment) {
      write(enrollment);
      throw new Error("the folder was not synced");
    },
  });
  return {
    [Symbol.dispose]: () => Object.assign(state, { read, write: real }),
  };
}

test("a secret that was saved before its folder failed stays in use", async () => {
  await using busy = await openBusy();
  const { state } = busy.host;
  const { write } = state;
  {
    using _failing = failAfter(busy, write);
    const joining = busy.host.join();
    await expect(joining).rejects.toEqual(refused("join-uncertain"));
    await expect(joining).rejects.toThrow(/is saved.*do not join again/i);
  }
  await expectJoined(busy, state.read()?.hostId ?? "");
});

test.each([
  ["is of another sign-up", false],
  ["cannot be read", true],
])(
  "a saved secret that %s does not hide what to revoke",
  async (_what, unreadable) => {
    await using busy = await openBusy();
    const { state } = busy.host;
    const { write } = state;
    using _failing = failAfter(busy, (enrollment) => {
      write({ ...enrollment, hostId: "f".repeat(32) });
      if (unreadable)
        state.read = () => {
          throw new Error("the disk does not answer");
        };
    });
    const joining = busy.host.join();
    await expect(joining).rejects.toEqual(refused("join-uncertain"));
    const [enrolled] = busy.active();
    await expect(joining).rejects.toThrow(`revoke host ${enrolled?.hostId}`);
  },
);

test("a redemption that arrives after the person revoked its host enrolls nobody", async () => {
  await using busy = await openBusy();
  const late: Send[] = [];
  busy.tap(async (path, send) => {
    if (path !== "join-redeem") return await send();
    late.push(send);
    throw new TypeError("connection lost");
  });
  const error: Error = await busy.host.join().then(
    () => new Error("it joined"),
    (cause) => cause,
  );
  expect(error).toEqual(refused("join-uncertain"));
  expect(late).toHaveLength(4);
  expect(busy.hub.admin.hosts()).toEqual([]);
  const [, hostId = ""] =
    /revoke host (\w+) now, also if it is not listed, then join again/.exec(
      error.message,
    ) ?? [];
  await busy.hub.admin.revokeHost({ hostId, actor: "operator" });
  busy.tap((_path, send) => send());
  const joined = await busy.host.join();
  for (const send of late) expect((await send()).status).toBe(404);
  await expectJoined(busy, joined.hostId);
});

test("a revocation also ends an approval whose time had passed", async () => {
  await using busy = await openBusy();
  const late: Send[] = [];
  busy.tap(async (path, send) => {
    if (path !== "join-redeem") return await send();
    late.push(send);
    throw new TypeError("connection lost");
  });
  const error: Error = await busy.host.join().then(
    () => new Error("it joined"),
    (cause) => cause,
  );
  expect(error).toEqual(refused("join-uncertain"));
  const [, hostId = ""] = /revoke host (\w+)/.exec(error.message) ?? [];
  busy.step(600_001);
  await busy.hub.admin.revokeHost({ hostId, actor: "operator" });
  // The clock is set back, and the join looks open again.
  busy.step(-600_001);
  for (const send of late) expect((await send()).status).toBe(404);
  expect(busy.hub.admin.hosts()).toEqual([]);
});

test.each([
  ["is open", 0],
  ["ran out", 600_001],
])(
  "one host is not approved again while an approval that %s is unused",
  async (_what, passed) => {
    await using busy = await openBusy();
    const { admin } = busy.hub;
    const { hostId } = await busy.host.join();
    const rejoin = { rejoinHostId: hostId };
    await admin.revokeHost({ hostId, actor: "operator" });
    busy.tap(async (path, send) => {
      if (path === "join-redeem") throw new TypeError("connection lost");
      return await send();
    });
    const first = busy.another("first").join(request, rejoin);
    await expect(first).rejects.toEqual(refused("join-uncertain"));
    await expect(first).rejects.toThrow(`revoke host ${hostId}`);
    busy.tap((_path, send) => send());
    busy.step(passed);
    // Else that revocation would end the second computer, which works.
    await expect(busy.another("second").join(request, rejoin)).rejects.toEqual(
      expect.objectContaining({
        failure: expect.objectContaining({
          code: "host-conflict",
          reason: expect.stringContaining(
            "revoke it once more, then approve again",
          ),
        }),
      }),
    );
    await admin.revokeHost({ hostId, actor: "operator" });
    const [pending] = admin
      .joins()
      .filter(({ status }) => status === "pending");
    if (!pending) throw new Error("The second join is gone");
    const approval = { ownerEligible: true, actor: "operator", ...rejoin };
    expect(await admin.approve({ ...pending, ...approval })).toMatchObject({
      status: "approved",
      hostId,
    });
    // The same join is approved once, as ever.
    await expect(admin.approve({ ...pending, ...approval })).rejects.toEqual(
      expect.objectContaining({ failure: refused("not-found") }),
    );
  },
);

test("a revocation leaves an approval from before a recovery alone", async () => {
  await using busy = await openBusy();
  const { hub } = busy;
  const late: Send[] = [];
  busy.tap(async (path, send) => {
    if (path !== "join-redeem") return await send();
    late.push(send);
    throw new TypeError("connection lost");
  });
  const error: Error = await busy.host.join().then(
    () => new Error("it joined"),
    (cause) => cause,
  );
  const [, hostId = ""] = /revoke host (\w+)/.exec(error.message) ?? [];
  await hub.restart(Number(new URL(hub.pin.hubUrl).port), "restore");
  // Nobody can redeem it any more, so there is nothing to end.
  await expect(
    hub.admin.revokeHost({ hostId, actor: "operator" }),
  ).rejects.toEqual(expect.objectContaining({ failure: refused("not-found") }));
  for (const send of late) expect((await send()).ok).toBe(false);
  expect(hub.admin.hosts()).toEqual([]);
});

test("a redemption that the Hub refused for its rate leaves nothing to revoke", async () => {
  await using busy = await openBusy();
  busy.on.before = (kind) => {
    if (kind === "join.redeem") throw new RequestRefusal("rate-limited");
  };
  await expect(busy.host.join()).rejects.toEqual(refused("rate-limited"));
  expect(busy.count("join-redeem")).toBe(1);
  expect(busy.hub.admin.hosts()).toEqual([]);
});

test.each(["epoch", "join", "join-status"] as const)(
  "a host joins although the Hub had no time left to sign its answer to %s",
  async (path) => {
    await using busy = await openBusy();
    const unsigned: unknown[] = [];
    busy.tap(async (asking, send) => {
      if (asking !== path || busy.count(path) > 1) return await send();
      busy.on.framed = () => {
        delete busy.on.framed;
        busy.step(TOO_LONG[path]);
      };
      const response = await send();
      unsigned.push([response.status, response.headers.get("x-jig-nonce")]);
      return response;
    });
    const { hostId } = await busy.host.join();
    expect(unsigned).toEqual([[504, null]]);
    expect(busy.count(path)).toBe(2);
    await expectJoined(busy, hostId);
  },
);

test("a status that the Hub refused for its rate is asked again", async () => {
  await using busy = await openBusy();
  busy.on.before = (kind) => {
    if (kind === "join.status" && busy.count("join-status") === 1)
      throw new RequestRefusal("rate-limited");
  };
  const { hostId } = await busy.host.join();
  expect(busy.count("join")).toBe(1);
  expect(busy.count("join-status")).toBe(2);
  await expectJoined(busy, hostId);
});

test("a defect of the Hub at a status ends the sign-up at the first answer", async () => {
  await using busy = await openBusy();
  busy.on.before = (kind) => {
    if (kind === "join.status") throw new RequestRefusal("internal-defect");
  };
  await expect(busy.host.join()).rejects.toEqual(refused("internal-defect"));
  expect(busy.count("join-status")).toBe(1);
});

/** The Hub's own reply under a signature that is not for it. */
async function forged(send: Send) {
  const { body, status, headers } = await send();
  const changed = new Headers(headers);
  changed.set("X-Jig-Signature", "A".repeat(86));
  return new Response(body, { status, headers: changed });
}

test.each(["epoch", "join", "join-status"] as const)(
  "a forged reply to %s ends the sign-up at the first answer",
  async (path) => {
    await using busy = await openBusy();
    busy.tap((asking, send) => (asking === path ? forged(send) : send()));
    await expect(busy.host.join()).rejects.toEqual(refused("unverified-reply"));
    expect(busy.count(path)).toBe(1);
  },
);

test("a forged reply to a redemption tells the person at once", async () => {
  await using busy = await openBusy();
  busy.tap((path, send) => (path === "join-redeem" ? forged(send) : send()));
  await expectUncertain(busy, busy.host.join());
  expect(busy.count("join-redeem")).toBe(1);
});

test.each(["epoch", "join"] as const)(
  "a paused Hub that cannot sign its answer to %s ends the sign-up",
  async (path) => {
    await using busy = await openBusy();
    busy.tap(async (asking, send) => {
      const response = await send();
      if (asking !== path) return response;
      const payload = { code: "recovery-paused", reason: "The hub is paused" };
      return Response.json(
        { kind: "error", v: 1, id: "reply", payload },
        { status: 503 },
      );
    });
    await expect(busy.host.join()).rejects.toEqual(refused("unverified-reply"));
    expect(busy.count(path)).toBe(1);
  },
);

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
