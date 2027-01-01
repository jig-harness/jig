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
import { ghCall } from "../../packages/dispatcher/src/gh-calls.ts";
import { attemptRelease } from "../../packages/dispatcher/src/host/attempt-cleanup.ts";
import { type Grant, hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { ToolFailed } from "../../packages/dispatcher/src/host/process.ts";
import {
  readGitHub,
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
import { openDisk } from "./dispatcher-loop-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";
import { openPullWorld, ROUND } from "./hub-hold-rounds-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { issueAnswer, list } from "./hub-read-fixture.ts";
import { merged, openTakeover, PULL_WORK } from "./hub-takeover-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

const MINUTE = 60_000;
const UNFUNDED = "runner-budget-exhausted";

async function mergedPull(behind: { issue?: string } = {}) {
  const on = await openTakeover();
  if (behind.issue) await on.seedIssue();
  await on.takeOver(behind);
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
    release: (
      lease: Lease,
      retryAtMs?: number,
      id = lease.leaseId,
      reason = "tracker-rate-limited",
    ) =>
      on.store().releaseLease({
        workId: lease.workId,
        attempt: lease.attempt,
        leaseId: lease.leaseId,
        hostId: on.host().hostId,
        authorityGeneration: 1,
        reason,
        ...(retryAtMs === undefined ? {} : { retryAtMs }),
        nowMs: on.scratch.clock.now(),
        id: `release-${id}`,
      }),
    state() {
      using db = new Database(on.hub.config.databasePath, {
        readonly: true,
        safeIntegers: true,
      });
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

test("a follow-up that its agent's account had no budget for costs no try", async () => {
  await using on = await mergedPull();
  for (let ends = 0; ends < 4; ends += 1) {
    const lease = await on.claimed();
    expect(
      await on.release(
        lease,
        undefined,
        lease.leaseId,
        "runner-budget-exhausted",
      ),
    ).toMatchObject({ ok: true });
    expect(on.followups()).toEqual([PULL_WORK]);
  }
}, 60_000);

test("a follow-up whose launch was reserved and then refused costs no try, and twelve in a row reach a person", async () => {
  await using on = await mergedPull();
  for (let ends = 0; ends < 12; ends += 1) {
    expect(on.followups()).toEqual([PULL_WORK]);
    const lease = await on.claimed();
    // The host gives up the reservation that the Hub refused to hand over.
    storeWork(on.hub, (db) =>
      db.run(
        `INSERT INTO effect(p,reservation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,status,evidence)
          VALUES ('work',?,?,?,'launch','{"workflow":"followup.execute"}','digest',1,'abandoned','{}')`,
        [lease.leaseId, lease.workId, lease.attempt],
      ),
    );
    expect(
      await on.release(lease, undefined, lease.leaseId, UNFUNDED),
    ).toMatchObject({ ok: true });
  }
  expect(on.state()).toEqual({ kind: "person" });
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

test("a time that passed already still waits a minute, unless the lease lapsed", async () => {
  await using on = await mergedPull();
  const lease = await on.claimed();
  const untilMs = on.now() + MINUTE;
  expect(await on.release(lease, 1)).toMatchObject({ ok: true });
  expect(on.state()).toEqual({ kind: "waiting", untilMs });
  on.scratch.advance(MINUTE);
  const late = await on.claimed();
  on.scratch.advance(2 * WORK_LEASE_MS + MINUTE);
  await on.store().lapseAttempts();
  expect(await on.release(late, 1)).toMatchObject({ ok: true });
  expect(on.followups()).toEqual([PULL_WORK]);
});

test("a wait that is named for an attempt that ended otherwise gives back no try", async () => {
  await using on = await mergedPull();
  for (let ends = 0; ends < 3; ends += 1) {
    expect(on.followups()).toEqual([PULL_WORK]);
    const lease = await on.claimed();
    expect(await on.end(lease, "refused-before-launch")).toMatchObject({
      ok: true,
      changed: true,
    });
    await on.release(lease, on.now() + 9 * MINUTE, `again-${ends}`);
  }
  expect(on.state()).toEqual({ kind: "person" });
}, 60_000);

const CUT = "host-shutdown";
const REFUSED = "refused-before-launch";

test.each([
  ["is cut off on its last try", [REFUSED, REFUSED, CUT, CUT]],
  ["is cut off on every try", [CUT, CUT, CUT, CUT]],
  ["is cut off on every other try", [CUT, REFUSED, CUT, REFUSED, CUT, REFUSED]],
  ["finds no budget twelve times in a row", Array<string>(12).fill(UNFUNDED)],
])(
  "a follow-up that %s reaches a person after its last end, and not before",
  async (_, reasons) => {
    await using on = await mergedPull();
    for (const reason of reasons) {
      expect(on.followups()).toEqual([PULL_WORK]);
      const lease = await on.claimed();
      expect(
        await on.release(lease, undefined, lease.leaseId, reason),
      ).toMatchObject({ ok: true });
    }
    expect(on.state()).toEqual({ kind: "person" });
    await on.hub.restart();
    expect(on.followups()).toEqual([]);
  },
  60_000,
);

test("a follow-up whose lease lapses on the last try gets it once more", async () => {
  await using on = await mergedPull();
  for (const _ of [1, 2]) await on.end(await on.claimed(), REFUSED);
  for (const next of [{ kind: "due" }, { kind: "person" }]) {
    await on.claimed();
    on.scratch.advance(2 * WORK_LEASE_MS + MINUTE);
    await on.store().lapseAttempts();
    expect(on.state()).toMatchObject(next);
  }
}, 60_000);

/** What GitHub says of its limits when it refuses, five minutes ahead of this
 * machine's clock. */
const refusals = (nowMs: number) => {
  const theirs = nowMs + 5 * MINUTE;
  const date = `Date: ${new Date(theirs).toUTCString()}`;
  const reset = Math.floor(theirs / 1_000) + 1_800;
  return {
    primary: [
      "API rate limit exceeded for user ID 1. (HTTP 403)",
      [date, "X-Ratelimit-Remaining: 0", `X-Ratelimit-Reset: ${reset}`],
    ],
    secondary: [
      "You have exceeded a secondary rate limit (HTTP 403)",
      [
        date,
        "Retry-After: 600",
        "X-Ratelimit-Remaining: 4000",
        `X-Ratelimit-Reset: ${reset}`,
      ],
    ],
    unnamed: ["You have exceeded a secondary rate limit (HTTP 403)", []],
  } as const;
};

test.each([
  ["primary", 30 * MINUTE],
  ["secondary", 10 * MINUTE],
  ["unnamed", MINUTE],
] as const)(
  "a %s limit of GitHub gives the follow-up back with the time it ends",
  async (kind, waitMs) => {
    await using world = await openPullWorld();
    await world.readIssueOnHub([]);
    await world.readPull({
      state: "MERGED",
      mergeCommit: { oid: world.repo.mergeSha },
    });
    const [said, headers] = refusals(world.scratch.clock.now())[kind];
    const printed = ["HTTP/2.0 403 Forbidden", ...headers, "", "{}"];
    writeFileSync(
      world.gh.gh,
      `#!/bin/sh
printf '%s\\r\\n' ${printed.map((line) => `'${line}'`).join(" ")}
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
    world.scratch.advance(waitMs - 2_000);
    expect(due()).toBe(false);
    world.scratch.advance(7_000);
    expect(due()).toBe(true);
  },
  60_000,
);

test("Linear's limit passes the time it names on, and another failure stays as it is", async () => {
  const reading = (error: Error) => untilLimited(() => Promise.reject(error));
  await expect(
    reading(new LinearRateLimited(9 * MINUTE)),
  ).rejects.toMatchObject({ waitMs: 9 * MINUTE });
  await expect(reading(new LinearRateLimited())).rejects.toBeInstanceOf(
    RequestLimited,
  );
  const other = new Error("another failure");
  await expect(reading(other)).rejects.toBe(other);
});

test("a refusal of GitHub for another reason is no request limit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "followup-refusal-"));
  try {
    const gh = join(directory, "gh");
    writeFileSync(
      gh,
      "#!/bin/sh\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n",
    );
    chmodSync(gh, 0o755);
    const limits = {
      signal: new AbortController().signal,
      timeoutMs: 10_000,
    };
    const error = await untilLimited(() =>
      readGitHub(
        gh,
        ghCall("followupPullRead", { repo: "o/r", pr: "1" }),
        limits,
        () => 0,
      ),
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ToolFailed);
    expect(error).not.toBeInstanceOf(RequestLimited);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the wait is named on the Hub's clock", () => {
  // This machine's clock is ten minutes behind the Hub's.
  const grant = {
    leaseExpiresAtMs: 1_000_000 + 15 * MINUTE,
    endsAtMs: 1_000_000 + 5 * MINUTE,
  };
  expect(
    retryAtOf(new RequestLimited("limited", 9 * MINUTE), grant, 1_000_000),
  ).toBe(1_000_000 + 19 * MINUTE);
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
          config: {
            attempts: join(dir, "attempts"),
            unpublished: join(dir, "unpublished"),
          },
          log: () => undefined,
          hub: {
            release: (_grant: Grant, reason: string, retryAtMs?: number) => {
              told.push({ reason, retryAtMs });
              return answer();
            },
          },
          disk: openDisk(),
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

/** Three hosts in a row find the issue held or closed, which the Hub's last
 * read of it does not show. */
async function refusedThrice(issue: Record<string, unknown> = {}) {
  const on = await mergedPull({ issue: "12" });
  const readIssue = async (fields: Record<string, unknown>) => {
    on.scratch.advance(1_000);
    on.reads.answer("JigIssue", () =>
      issueAnswer({
        updatedAt: Temporal.Instant.fromEpochMilliseconds(on.now()).toString(),
        ...fields,
      }),
    );
    await on.seedIssue();
  };
  await readIssue(issue);
  const refuse = async () => {
    const lease = await on.claimed();
    on.scratch.advance(1_000);
    await on.release(lease, undefined, lease.leaseId, "source-ineligible");
    on.scratch.advance(6 * MINUTE);
  };
  for (let ends = 0; ends < 3; ends += 1) {
    expect(on.state()).toMatchObject({ kind: "due" });
    await refuse();
  }
  return { ...on, readIssue, refuse };
}

const HELD = { labels: list([{ name: "jig:hold" }]) };
const CLOSED = {
  state: "CLOSED",
  stateReason: "COMPLETED",
  closedAt: "2026-12-16T11:00:00Z",
};

test.each([
  ["the hold", HELD],
  ["the close", CLOSED],
] as const)(
  "a follow-up refused three times reaches a person, and starts over once a read shows %s",
  async (_, stopped) => {
    await using on = await refusedThrice();
    expect(on.state()).toEqual({ kind: "person", refused: true });
    expect(on.followups()).toEqual([]);
    // A read that finds nothing new changes nothing.
    await on.readIssue({});
    expect(on.state()).toEqual({ kind: "person", refused: true });
    await on.readIssue(stopped);
    await on.readIssue({});
    for (let ends = 0; ends < 3; ends += 1) {
      expect(on.state()).toMatchObject({ kind: "due" });
      await on.refuse();
    }
    expect(on.state()).toEqual({ kind: "person", refused: true });
  },
  60_000,
);

test("reads of an issue that the merge had closed keep the follow-up with a person", async () => {
  await using on = await refusedThrice(CLOSED);
  await on.readIssue(CLOSED);
  expect(on.state()).toEqual({ kind: "person", refused: true });
}, 60_000);
