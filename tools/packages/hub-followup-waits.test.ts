// Scope: a follow-up that a request limit keeps from starting: the Hub keeps
// until when it waits, and no host is offered it before that, whatever became
// of the host or of its lease.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { HostPorts } from "../../packages/dispatcher/src/host/attempt.ts";
import { attemptRelease } from "../../packages/dispatcher/src/host/attempt-cleanup.ts";
import { type Grant, hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import {
  RequestLimited,
  retryAtOf,
  untilLimited,
} from "../../packages/dispatcher/src/host/request-limit.ts";
import { LinearRateLimited } from "../../packages/dispatcher/src/publisher/problem.ts";
import {
  type Offer,
  openSlots,
} from "../../packages/dispatcher/src/host/slot.ts";
import { followupState } from "../../packages/hub/src/storage/followup.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { WORK_LEASE_MS } from "../../packages/hub/src/storage/lease.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";
import { openPullWorld, ROUND } from "./hub-hold-rounds-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { merged, openTakeover, PULL_WORK } from "./hub-takeover-fixture.ts";

const MINUTE = 60_000;

async function mergedPull() {
  const on = await openTakeover();
  await on.takeOver();
  await on.read({ more: merged });
  const claimed = async () => {
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
    const lease = await on.claim();
    if (typeof lease === "string") throw new Error(lease);
    return lease;
  };
  type Lease = Awaited<ReturnType<typeof claimed>>;
  return {
    ...on,
    claimed,
    now: () => on.scratch.clock.now(),
    release: (lease: Lease, retryAtMs: number, id = lease.leaseId) =>
      on.store().releaseLease({
        workId: lease.workId,
        attempt: lease.attempt,
        leaseId: lease.leaseId,
        hostId: on.host().hostId,
        authorityGeneration: 1,
        reason: "tracker-rate-limited",
        retryAtMs,
        nowMs: on.scratch.clock.now(),
        id: `release-${id}`,
      }),
    state() {
      using db = new Database(on.hub.config.databasePath, { readonly: true });
      return followupState(drizzle(db), PULL_WORK, on.scratch.clock.now());
    },
  };
}

test("no host is offered a follow-up before its request limit ends, also after a restart of the Hub, and it costs no try", async () => {
  await using on = await mergedPull();
  for (let ends = 0; ends < 4; ends += 1) {
    const lease = await on.claimed();
    const untilMs = on.now() + 30 * MINUTE;
    expect(await on.release(lease, untilMs)).toMatchObject({ ok: true });
    expect(on.state()).toEqual({ kind: "waiting", untilMs });
    expect(on.followups()).toEqual([]);
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: false });
    if (ends === 0) await on.hub.restart();
    on.scratch.advance(30 * MINUTE - 1);
    expect(on.followups()).toEqual([]);
    on.scratch.advance(1);
    expect(on.followups()).toEqual([PULL_WORK]);
  }
}, 60_000);

test("a wait that reaches the Hub after the lease lapsed still holds every host back", async () => {
  await using on = await mergedPull();
  for (let ends = 0; ends < 4; ends += 1) {
    const lease = await on.claimed();
    const untilMs = on.now() + 120 * MINUTE;
    on.scratch.advance(2 * WORK_LEASE_MS + MINUTE);
    expect(await on.store().lapseAttempts()).toMatchObject({
      value: [{ workId: PULL_WORK, attempt: lease.attempt }],
    });
    expect(await on.release(lease, untilMs)).toMatchObject({ ok: true });
    expect(on.state()).toEqual({ kind: "waiting", untilMs });
    on.scratch.advance(untilMs - on.now());
    expect(on.followups()).toEqual([PULL_WORK]);
  }
}, 60_000);

test("a host cannot make a follow-up wait for longer than a day", async () => {
  await using on = await mergedPull();
  const lease = await on.claimed();
  await on.release(lease, on.now() + 365 * 24 * 60 * MINUTE);
  expect(on.state()).toEqual({
    kind: "waiting",
    untilMs: on.now() + 24 * 60 * MINUTE,
  });
});

test.each([
  ["primary", "API rate limit exceeded for user ID 1. (HTTP 403)", 0],
  ["secondary", "You have exceeded a secondary rate limit (HTTP 403)", 4_000],
])(
  "a %s limit of GitHub gives the follow-up back with the time it ends",
  async (kind, said, remaining) => {
    await using world = await openPullWorld();
    await world.readIssueOnHub([]);
    await world.readPull({
      state: "MERGED",
      mergeCommit: { oid: world.repo.mergeSha },
    });
    const now = () => world.scratch.clock.now();
    const reset = Math.ceil(now() / 1_000) + 1_800;
    writeFileSync(
      world.gh.gh,
      `#!/bin/sh
for last; do :; done
if [ "$last" = rate_limit ]; then
  echo '${JSON.stringify({ resources: { core: { remaining, reset } } })}'
  exit 0
fi
echo 'gh: ${said}' >&2
exit 1
`,
    );
    chmodSync(world.gh.gh, 0o755);
    const due = () =>
      world.store.followupsToOffer(FORGE, String(REPO_ID)).length > 0;
    expect(due()).toBe(true);
    expect(
      await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
    ).toMatchObject({ ok: true });
    const taken = await world.attempts.take(await world.nextOffer());
    if (typeof taken === "string" || "reason" in taken)
      throw new Error(JSON.stringify(taken));
    await taken.ended;
    expect(world.launches()).toBe(0);
    expect(world.events).toContainEqual({
      event: "released",
      details: expect.objectContaining({ reason: "tracker-rate-limited" }),
    });
    expect(due()).toBe(false);
    const waits = kind === "primary" ? reset * 1_000 - now() : MINUTE;
    world.scratch.advance(waits - 1_000);
    expect(due()).toBe(false);
    world.scratch.advance(1_000 + (kind === "primary" ? 0 : 5_000));
    expect(due()).toBe(true);
  },
  60_000,
);

test("Linear's limit passes the time it names on, and another failure stays as it is", async () => {
  const limits = { signal: new AbortController().signal, timeoutMs: 1_000 };
  const reading = (error: Error) =>
    untilLimited({ gh: "/nonexistent" }, limits, () => Promise.reject(error));
  await expect(
    reading(new LinearRateLimited(9 * MINUTE)),
  ).rejects.toMatchObject({ waitMs: 9 * MINUTE });
  await expect(reading(new LinearRateLimited())).rejects.toBeInstanceOf(
    RequestLimited,
  );
  const other = new Error("another failure");
  await expect(reading(other)).rejects.toBe(other);
});

test("the wait is named on the Hub's clock, and lasts a minute at least", () => {
  // This machine's clock is ten minutes behind the Hub's.
  const grant = {
    leaseExpiresAtMs: 1_000_000 + 15 * MINUTE,
    endsAtMs: 1_000_000 + 5 * MINUTE,
  };
  const at = (limit: RequestLimited) => retryAtOf(limit, grant, 1_000_000);
  const hubNow = 1_000_000 + 10 * MINUTE;
  expect(at(new RequestLimited("no time"))).toBe(hubNow + MINUTE);
  expect(at(new RequestLimited("short", { waitMs: 2 }))).toBe(hubNow + MINUTE);
  expect(at(new RequestLimited("long", { waitMs: 9 * MINUTE }))).toBe(
    hubNow + 9 * MINUTE,
  );
  expect(at(new RequestLimited("reset", { resetAtMs: 9_000_000 }))).toBe(
    9_000_000,
  );
});

test("a host that dies while it gives the follow-up back names the same time after its restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-followup-wait-"));
  try {
    const slots = openSlots(join(dir, "slots"), join(dir, "slot.json"));
    const offer = { workId: PULL_WORK, repo: "a/b" } as Offer;
    const grant = {
      workId: PULL_WORK,
      attempt: 1,
      leaseId: "a".repeat(32),
    } as Grant;
    const told: unknown[] = [];
    const releasing = (answer: () => Promise<number>) =>
      attemptRelease(
        {
          config: { attempts: join(dir, "attempts") },
          log: () => undefined,
          hub: {
            release: (_grant: Grant, reason: string, retryAtMs?: number) => {
              told.push({ reason, retryAtMs });
              return answer();
            },
          },
        } as unknown as HostPorts,
        () => ({ remove: async () => undefined }),
        new AbortController().signal,
      );
    const slot = slots.open();
    slot.write({ phase: "granted", offer, grant });
    const killed = releasing(() => Promise.reject(new Error("killed")));
    await expect(
      killed.release(slot, offer, grant, "tracker-rate-limited", true, 7_000),
    ).rejects.toThrow("killed");
    const [left] = slots.held();
    const held = left?.read();
    if (!left || held?.phase !== "ending") throw new Error("nothing was kept");
    const next = releasing(() => Promise.resolve(1));
    await next.release(left, held.offer, held.grant, held.reason, false);
    const said = { reason: "tracker-rate-limited", retryAtMs: 7_000 };
    expect(told).toEqual([said, said]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Hub that knows no wait still gets the lease back", async () => {
  using scratch = enrollmentScratch();
  const tried: string[] = [];
  await using hub = await openHub(scratch, "no-waits", {
    release: (handle) => (input) => {
      tried.push(JSON.stringify(input.message));
      if (tried.at(-1)?.includes("retryAtMs"))
        throw new RequestRefusal("invalid-request");
      return handle(input);
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const grant = { workId: PULL_WORK, attempt: 1, leaseId: "a".repeat(32) };
  // The lease is made up, so the refusal shows that the Hub looked for it.
  await expect(
    hostHub(host.state, scratch.clock).release(
      grant as Grant,
      "tracker-rate-limited",
      scratch.clock.now() + MINUTE,
    ),
  ).rejects.toMatchObject({ code: "not-found" });
  expect(tried).toHaveLength(2);
  expect(tried[1]).toContain("tracker-rate-limited");
});
