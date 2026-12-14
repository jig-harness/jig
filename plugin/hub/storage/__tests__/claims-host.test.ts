/**
 * The claim calls on the host protocol, over the process adapter's store:
 * `hello` advertises them and declares free slots; `claim`, `check`,
 * `renew` and `end` answer the host credential only, within the approved
 * scope; the slot cap and the quarantine refuse a grant with their codes
 * while every other call keeps working; and a claim a `hello` replays is
 * restored only where the world view holds the forge's claim naming the
 * replaying host.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import {
  FOLLOWUP_CLAIM,
  LAUNCH_CLAIM,
  launchClaim,
  tickClaim,
} from "../../../shared/records/launch-claims.ts";
import { claimBody } from "../../../shared/records/forge-claims.ts";
import { digest, localWriter } from "../../../shared/records/writer.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import {
  claimHostOf,
  FOLLOWUP_DATA_MARKER,
  forgeClaimIn,
  LAUNCH_DATA_MARKER,
} from "../../core/claim-backing.ts";
import {
  beginQuarantine,
  DRAIN_MS,
  LEASE_MS,
  QUARANTINE_MS,
  quarantineStatus,
} from "../../core/claims.ts";
import { hostChanges } from "../../core/changes.ts";
import {
  generateIdentity,
  hashText,
  openIdentity,
  randomToken,
} from "../../core/host-crypto.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
} from "../../core/host-operations.ts";
import { hostRoutes } from "../../core/host-routes.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { HubPorts } from "../../core/ports.ts";
import type { StoragePort } from "../../core/storage.ts";
import type { HubResponse } from "../../core/serving.ts";
import { runUnit } from "../../core/unit.ts";
import { commentFact } from "../../core/world-facts.ts";
import { writeWorld } from "../../core/world-operations.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const REPOSITORY = "acme/widgets";
const OTHER = "acme/gears";
const OUTSIDE = "acme/secret";
const START = 1_800_000_000_000;
const INCARNATION = "dispatcher-instance-1";
const RECORD = "20270115T080000Z-0a1b2c3d";
const encoder = new TextEncoder();

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & {
    error?: { code: string; until?: number; retryMs?: number };
  };
}

/** A hub's host routes over an in-memory store, with hosts enrolled for `acme/widgets` and `acme/gears`. */
async function hub(wrap: (storage: StoragePort) => StoragePort = (s) => s) {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  closers.push(() => sqlite.close());
  const base = fakePorts(START);
  const metrics: {
    name: string;
    value: number;
    labels: Record<string, string>;
  }[] = [];
  const ports: HubPorts = {
    ...base,
    storage: wrap(createStorage(sqlite.db, sqlite)),
    observability: {
      ...base.observability,
      metric: (context, sample) => {
        metrics.push({
          name: sample.name,
          value: sample.value,
          labels: { ...sample.labels },
        });
        return base.observability.metric(context, sample);
      },
    },
  };
  const identity = await openIdentity(await generateIdentity());
  const routes = hostRoutes({
    ports,
    identity,
    releaseAt: START,
    changes: hostChanges({ ports, identity }),
  });
  const unit = <T, C extends string>(
    name: string,
    run: (
      context: Parameters<Parameters<typeof runUnit>[2]>[0],
    ) => Promise<Outcome<T, C>>,
  ) => runUnit(ports, { name, timeoutMs: 5_000 }, run);
  const enroll = async (host: string, code: string) => {
    const credential = randomToken();
    const watch = randomToken();
    const scope = { repositories: [REPOSITORY, OTHER], queues: [] };
    const request = {
      ...scope,
      name: host,
      user: host,
      machineId: host,
      version: "0.1.0",
      releaseAt: START,
      publicKey: `key-${host}`,
    };
    const now = ports.clock.now();
    const directory = <I, R>(
      op: Parameters<typeof ports.storage.run<I, R>>[2],
      input: I,
    ) =>
      unit("test:enroll", (context) =>
        ports.storage.run(context, DIRECTORY_PARTITION, op, input),
      );
    await directory(openJoin, {
      code,
      request,
      expiresAt: now + 60_000,
      pollHash: `poll-${host}`,
      address: "127.0.0.1",
    });
    await directory(approveJoin, {
      code,
      now,
      actor: "admin",
      grant: `grant-${host}`,
      refused: false,
      scope,
      fingerprint: host,
    });
    expect(
      await directory(redeemJoin, {
        code,
        now,
        grant: `grant-${host}`,
        host,
        request,
        scope,
        credentialHash: await hashText(credential),
        watchHash: await hashText(watch),
        expiresAt: now + 24 * 60 * 60_000,
      }),
    ).toEqual(ok(true));
    return { credential, watch };
  };
  const a = await enroll("host-a", "ABCD2345");
  const b = await enroll("host-b", "EFGH2345");
  const call = async (
    path: string,
    body: unknown,
    bearer: string,
  ): Promise<Answer> => {
    const handler = routes.get(path);
    if (!handler) throw new Error(`no route ${path}`);
    const answered: Outcome<HubResponse> = await unit(
      `host:/v1/${path}`,
      (context) =>
        handler(context, {
          method: "POST",
          path: `/v1/${path}`,
          query: {},
          credential: bearer,
          signatureHeaders: {},
          body: encoder.encode(JSON.stringify(body)),
          receivedAt: ports.clock.now(),
        }),
    );
    if (!answered.ok) throw new Error(JSON.stringify(answered.failure));
    return {
      status: answered.value.status,
      body: JSON.parse(answered.value.body) as Answer["body"],
    };
  };
  const hello = (bearer: string, extra: Record<string, unknown> = {}) =>
    call(
      "hello",
      {
        version: "0.1.0",
        releaseAt: START,
        incarnation: INCARNATION,
        capabilities: [],
        repositories: [REPOSITORY, OTHER],
        queues: [],
        ...extra,
      },
      bearer,
    );
  const quarantine = () =>
    unit("test:quarantine", (context) =>
      beginQuarantine(ports, context, ports.clock.now()),
    );
  const comment = (id: number, body: string, association = "MEMBER") =>
    unit("test:world", (context) => {
      const fact = commentFact({
        id,
        body,
        user: { login: "dispatcher" },
        author_association: association,
        created_at: "2027-01-15T08:00:00Z",
        updated_at: "2027-01-15T08:00:00Z",
      });
      if (fact === null) throw new Error("the comment does not read");
      return ports.storage.run(
        context,
        repositoryPartition(REPOSITORY),
        writeWorld,
        {
          writes: [{ target: "pull:12", kind: "pull", facts: [fact] }],
          applied: [],
          now: ports.clock.now(),
          read: null,
        },
      );
    });
  const status = () =>
    unit("test:quarantine-status", (context) =>
      quarantineStatus(ports.storage, context, ports.clock.now()),
    );
  return {
    ports: base,
    call,
    hello,
    quarantine,
    status,
    comment,
    metrics,
    a,
    b,
  };
}

const drive = (pr: number, repository = REPOSITORY) => ({
  repository,
  stage: "drive",
  pr,
});

/** A launch claim comment's body as a dispatcher posts it, naming `host`. */
function launchBody(host: string, attempt: number, pr = 12): string {
  return claimBody(
    LAUNCH_CLAIM,
    launchClaim(
      {
        stage: "drive",
        pr,
        action: "rearm",
        run: "tick",
        record: RECORD,
        host,
        owner: true,
        facts: "head:abc",
        writer: localWriter("forge", "dispatcher"),
      },
      attempt,
    ),
  );
}

describe("the claim calls", () => {
  test("hello advertises them, and only the host credential reaches them", async () => {
    const { call, hello, a } = await hub();
    const answer = await hello(a.credential, { slots: 2 });
    expect(answer.status).toBe(200);
    expect(answer.body.capabilities).toContain("claims-v1");
    for (const [path, body] of [
      ["claim", drive(1)],
      ["check", { ...drive(1), attempt: 1 }],
      ["renew", { leases: [{ ...drive(1), attempt: 1 }] }],
      ["end", { ...drive(1), attempt: 1, end: { state: "ended" } }],
    ] as const) {
      const refused = await call(path, body, a.watch);
      expect({ path, status: refused.status }).toEqual({ path, status: 401 });
    }
    expect((await call("claim", drive(1), a.credential)).status).toBe(200);
  });

  test("a repository outside the approved scope is refused", async () => {
    const { call, hello, a } = await hub();
    await hello(a.credential, { slots: 5 });
    for (const [path, body] of [
      ["claim", drive(1, OUTSIDE)],
      ["check", { ...drive(1, OUTSIDE), attempt: 1 }],
      ["end", { ...drive(1, OUTSIDE), attempt: 1, end: {} }],
    ] as const) {
      const refused = await call(path, body, a.credential);
      expect({
        path,
        status: refused.status,
        code: refused.body.error?.code,
      }).toEqual({
        path,
        status: 403,
        code: "outside-scope",
      });
    }
    const renewed = await call(
      "renew",
      { leases: [{ ...drive(1, OUTSIDE), attempt: 1 }] },
      a.credential,
    );
    expect(renewed.body.leases).toEqual([
      { ...drive(1, OUTSIDE), attempt: 1, outcome: "outside-scope" },
    ]);
  });

  test("a host is granted no more claims than the free slots its latest hello declared", async () => {
    const { ports, call, hello, a } = await hub();
    // No slots declared: nothing is granted.
    expect((await call("claim", drive(1), a.credential)).body.error?.code).toBe(
      "slots-full",
    );
    await hello(a.credential, { slots: 2 });
    ports.advance(1);
    expect((await call("claim", drive(1), a.credential)).status).toBe(200);
    expect((await call("claim", drive(2), a.credential)).status).toBe(200);
    const full = await call("claim", drive(3), a.credential);
    expect({ status: full.status, code: full.body.error?.code }).toEqual({
      status: 409,
      code: "slots-full",
    });
    // An end gives the slot of a claim granted since the hello back.
    expect(
      (
        await call(
          "end",
          { ...drive(1), attempt: 1, end: { state: "ended" } },
          a.credential,
        )
      ).body,
    ).toMatchObject({ ended: true });
    expect((await call("claim", drive(3), a.credential)).status).toBe(200);
  });

  test("launch metadata that is the hub's own replay marker is refused", async () => {
    const { call, a } = await hub();
    const marker = await call(
      "claim",
      { ...drive(1), claim: { replayed: true } },
      a.credential,
    );
    expect({ status: marker.status, error: marker.body.error?.code }).toEqual({
      status: 400,
      error: "invalid-claim",
    });
  });

  test("a grant whose answer was lost keeps its slot, since it may have been made", async () => {
    let lose = true;
    const { ports, call, hello, a } = await hub((storage) => ({
      ...storage,
      run: async (context, partition, op, input) => {
        const answer = await storage.run(context, partition, op, input);
        if (op.name !== "grantClaim" || !lose) return answer;
        lose = false;
        return failed("unavailable", "the answer was lost after the commit");
      },
    }));
    await hello(a.credential, { slots: 1 });
    ports.advance(1);
    await expect(call("claim", drive(1), a.credential)).rejects.toThrow(
      "unavailable",
    );
    expect((await call("claim", drive(2), a.credential)).body.error?.code).toBe(
      "slots-full",
    );
  });

  test("an attempt past the highest is refused, and a target at it is granted no more", async () => {
    const { ports, call, hello, a } = await hub();
    await hello(a.credential, { slots: 5 });
    ports.advance(1);
    for (const [path, body] of [
      ["claim", { ...drive(1), attempt: 1_000_001 }],
      ["check", { ...drive(1), attempt: 1_000_001 }],
      ["end", { ...drive(1), attempt: 1_000_001, end: {} }],
    ] as const)
      expect((await call(path, body, a.credential)).status).toBe(400);
    expect(
      (await call("claim", { ...drive(1), attempt: 1_000_000 }, a.credential))
        .body,
    ).toMatchObject({ granted: true, attempt: 1_000_000 });
    await call(
      "end",
      { ...drive(1), attempt: 1_000_000, end: { state: "ended" } },
      a.credential,
    );
    const stuck = await call("claim", drive(1), a.credential);
    expect({ status: stuck.status, code: stuck.body.error?.code }).toEqual({
      status: 409,
      code: "attempt-limit",
    });
  });

  test("a held target answers its holder, and lapses to another host six minutes after the last renewal", async () => {
    const { ports, call, hello, a, b } = await hub();
    await hello(a.credential, { slots: 5 });
    await hello(b.credential, { slots: 5 });
    const granted = await call("claim", drive(7), a.credential);
    expect(granted.body).toMatchObject({
      granted: true,
      attempt: 1,
      leaseUntil: START + LEASE_MS,
    });
    const held = await call("claim", drive(7), b.credential);
    expect(held.status).toBe(409);
    expect(held.body.error).toMatchObject({
      code: "held",
      holder: { host: "host-a", attempt: 1, state: "live" },
    });
    expect(
      (await call("check", { ...drive(7), attempt: 1 }, a.credential)).body,
    ).toMatchObject({ held: true, leaseUntil: START + LEASE_MS });
    expect(
      (await call("check", { ...drive(7), attempt: 1 }, b.credential)).body,
    ).toMatchObject({ held: false, code: "superseded" });
    ports.advance(LEASE_MS + DRAIN_MS - 1);
    expect(
      (await call("check", { ...drive(7), attempt: 1 }, a.credential)).body,
    ).toMatchObject({ held: false, code: "lapsed" });
    expect((await call("claim", drive(7), b.credential)).status).toBe(409);
    ports.advance(1);
    expect((await call("claim", drive(7), b.credential)).body).toMatchObject({
      granted: true,
      attempt: 2,
    });
    // The first host's renewal and end find its claim lost.
    expect(
      (
        await call(
          "renew",
          { leases: [{ ...drive(7), attempt: 1 }] },
          a.credential,
        )
      ).body.leases,
    ).toEqual([{ ...drive(7), attempt: 1, outcome: "lost" }]);
    expect(
      (await call("end", { ...drive(7), attempt: 1, end: {} }, a.credential))
        .body.error?.code,
    ).toBe("not-held");
  });

  test("one renew renews every lease the host holds, per repository partition, and answers each", async () => {
    const { ports, call, hello, a, metrics } = await hub();
    await hello(a.credential, { slots: 5 });
    await call("claim", drive(1), a.credential);
    await call("claim", drive(2, OTHER), a.credential);
    await call(
      "claim",
      { repository: REPOSITORY, stage: "pickup", item: "ENG-42" },
      a.credential,
    );
    ports.advance(200_000);
    const renewed = await call(
      "renew",
      {
        leases: [
          { ...drive(1), attempt: 1 },
          { ...drive(2, OTHER), attempt: 1 },
          {
            repository: REPOSITORY,
            stage: "pickup",
            item: "ENG-42",
            attempt: 1,
          },
          { ...drive(9), attempt: 1 },
        ],
      },
      a.credential,
    );
    const until = START + 200_000 + LEASE_MS;
    expect(renewed.body.leases).toEqual([
      { ...drive(1), attempt: 1, outcome: "renewed", leaseUntil: until },
      { ...drive(2, OTHER), attempt: 1, outcome: "renewed", leaseUntil: until },
      {
        repository: REPOSITORY,
        stage: "pickup",
        item: "ENG-42",
        attempt: 1,
        outcome: "renewed",
        leaseUntil: until,
      },
      { ...drive(9), attempt: 1, outcome: "lost" },
    ]);
    expect(
      metrics
        .filter((metric) => metric.name === "hub_claim_renewals")
        .map((metric) => [metric.labels.outcome, metric.value])
        .sort(),
    ).toEqual([
      ["lost", 1],
      ["renewed", 3],
    ]);
  });
});

describe("the quarantine", () => {
  test("refuses every new grant for six minutes while hello, report, changes and join keep working", async () => {
    const { ports, call, hello, quarantine, status, a } = await hub();
    expect(await status()).toEqual(ok({ active: false }));
    const started = await quarantine();
    expect(started.ok && started.value).toMatchObject({
      active: true,
      reason: "new-database",
      until: START + QUARANTINE_MS,
    });
    expect((await hello(a.credential, { slots: 3 })).status).toBe(200);
    const refused = await call("claim", drive(1), a.credential);
    expect({ status: refused.status, error: refused.body.error }).toMatchObject(
      {
        status: 503,
        error: {
          code: "quarantine",
          until: START + QUARANTINE_MS,
          retryMs: QUARANTINE_MS,
        },
      },
    );
    const report = await call(
      "report",
      {
        incarnation: INCARNATION,
        records: [
          {
            repository: REPOSITORY,
            kind: "line",
            key: "k",
            generation: 0,
            revision: 1,
            body: {},
          },
        ],
      },
      a.credential,
    );
    expect(report.status).toBe(200);
    const changes = await call("changes", { scope: true }, a.credential);
    expect(changes.status).toBe(200);
    const join = await call("join", {}, "");
    expect(join.status).not.toBe(503);
    expect(
      (await call("check", { ...drive(1), attempt: 1 }, a.credential)).body,
    ).toMatchObject({ held: false, code: "unclaimed" });
    ports.advance(QUARANTINE_MS - 1);
    expect((await call("claim", drive(1), a.credential)).status).toBe(503);
    ports.advance(1);
    expect(await status()).toMatchObject(ok({ active: false }));
    expect((await call("claim", drive(1), a.credential)).status).toBe(200);
  });
});

describe("a claim replayed on hello", () => {
  const report = (incarnation: string) => ({
    incarnation,
    records: [
      {
        repository: REPOSITORY,
        kind: "line",
        key: "k",
        generation: 0,
        revision: 1,
        body: {},
      },
    ],
  });

  test("is refused under another enrolled host's incarnation, or one the hub did not record for the host", async () => {
    const { call, hello, a, b, comment } = await hub();
    // The second host reported under its incarnation; the first presents it.
    expect(
      (await call("report", report("instance-b"), b.credential)).status,
    ).toBe(200);
    await comment(5, launchBody(claimHostOf("instance-b"), 3));
    expect(
      (
        await hello(a.credential, {
          incarnation: "instance-b",
          claims: [{ ...drive(12), attempt: 3 }],
        })
      ).body.claims,
    ).toEqual([{ ...drive(12), attempt: 3, outcome: "foreign-incarnation" }]);
    // The first host reported under its own; another incarnation is not its.
    expect(
      (await call("report", report(INCARNATION), a.credential)).status,
    ).toBe(200);
    await comment(6, launchBody(claimHostOf("instance-other"), 4));
    expect(
      (
        await hello(a.credential, {
          incarnation: "instance-other",
          claims: [{ ...drive(12), attempt: 4 }],
        })
      ).body.claims,
    ).toEqual([{ ...drive(12), attempt: 4, outcome: "foreign-incarnation" }]);
  });

  test("is restored under its own incarnation however many the hub recorded", async () => {
    const { call, hello, a, comment } = await hub();
    for (let index = 0; index < 100; index += 1)
      expect(
        (await call("report", report(`instance-${index}`), a.credential))
          .status,
      ).toBe(200);
    // The hundred-and-first, which a bounded page of the host's incarnations
    // need not hold.
    expect(
      (await call("report", report("zz-instance"), a.credential)).status,
    ).toBe(200);
    await comment(5, launchBody(claimHostOf("zz-instance"), 3));
    expect(
      (
        await hello(a.credential, {
          incarnation: "zz-instance",
          claims: [{ ...drive(12), attempt: 3 }],
        })
      ).body.claims,
    ).toEqual([{ ...drive(12), attempt: 3, outcome: "restored" }]);
  });

  test("a restored claim's end gives back no slot, since it took none", async () => {
    const { ports, call, hello, a, comment } = await hub();
    await comment(5, launchBody(claimHostOf(INCARNATION), 3));
    await hello(a.credential, { slots: 1 });
    ports.advance(1);
    expect(
      (await hello(a.credential, { claims: [{ ...drive(12), attempt: 3 }] }))
        .body.claims,
    ).toEqual([{ ...drive(12), attempt: 3, outcome: "restored" }]);
    ports.advance(1);
    expect((await call("claim", drive(1), a.credential)).status).toBe(200);
    expect(
      (
        await call(
          "end",
          { ...drive(12), attempt: 3, end: { state: "ended" } },
          a.credential,
        )
      ).body,
    ).toMatchObject({ ended: true });
    expect((await call("claim", drive(2), a.credential)).body.error?.code).toBe(
      "slots-full",
    );
  });

  const replayed = (attempt: number, pr = 12) => ({
    claims: [{ ...drive(pr), attempt }],
  });

  test("is refused where the world view holds no forge claim naming the host", async () => {
    const { hello, a, comment } = await hub();
    expect((await hello(a.credential, replayed(3))).body.claims).toEqual([
      { ...drive(12), attempt: 3, outcome: "unbacked" },
    ]);
    // A claim naming another host, another attempt, or from an author the
    // forge does not vouch for backs nothing.
    await comment(1, launchBody(claimHostOf("another-instance"), 3));
    await comment(2, launchBody(claimHostOf(INCARNATION), 2));
    await comment(3, launchBody(claimHostOf(INCARNATION), 3), "NONE");
    expect((await hello(a.credential, replayed(3))).body.claims).toEqual([
      { ...drive(12), attempt: 3, outcome: "unbacked" },
    ]);
    // A pickup's tracker claim names no host the world view can attribute.
    expect(
      (
        await hello(a.credential, {
          claims: [
            {
              repository: REPOSITORY,
              stage: "pickup",
              item: "ENG-1",
              attempt: 1,
            },
          ],
        })
      ).body.claims,
    ).toEqual([
      {
        repository: REPOSITORY,
        stage: "pickup",
        item: "ENG-1",
        attempt: 1,
        outcome: "unbacked",
      },
    ]);
  });

  test("is restored where the forge's claim names the host and no other host was granted it since", async () => {
    const { call, hello, a, b, comment, quarantine } = await hub();
    await quarantine();
    await comment(5, launchBody(claimHostOf(INCARNATION), 3));
    // Restored during the quarantine: a replay is no new grant.
    expect((await hello(a.credential, replayed(3))).body.claims).toEqual([
      { ...drive(12), attempt: 3, outcome: "restored" },
    ]);
    expect(
      (await call("check", { ...drive(12), attempt: 3 }, a.credential)).body,
    ).toMatchObject({ held: true });
    // Another host, whose incarnation is its own, is not backed by it.
    expect(
      (
        await hello(b.credential, {
          ...replayed(3),
          incarnation: "another-instance",
        })
      ).body.claims,
    ).toEqual([{ ...drive(12), attempt: 3, outcome: "unbacked" }]);
  });

  test("is refused where another host was granted the target since", async () => {
    const { call, hello, a, b, comment } = await hub();
    await hello(b.credential, { slots: 1 });
    expect((await call("claim", drive(12), b.credential)).status).toBe(200);
    await comment(5, launchBody(claimHostOf(INCARNATION), 1));
    expect((await hello(a.credential, replayed(1))).body.claims).toEqual([
      { ...drive(12), attempt: 1, outcome: "held" },
    ]);
  });

  test("a follow-up marker naming the host backs its follow-up claim", async () => {
    const { hello, a, comment } = await hub();
    await comment(
      8,
      claimBody(
        FOLLOWUP_CLAIM,
        tickClaim(RECORD, {
          pr: 12,
          writer: localWriter("forge", "dispatcher"),
          host: claimHostOf(INCARNATION),
        }),
      ),
    );
    expect(
      (
        await hello(a.credential, {
          claims: [
            { repository: REPOSITORY, stage: "followup", pr: 12, attempt: 1 },
          ],
        })
      ).body.claims,
    ).toEqual([
      {
        repository: REPOSITORY,
        stage: "followup",
        pr: 12,
        attempt: 1,
        outcome: "restored",
      },
    ]);
  });
});

describe("the forge claim reader", () => {
  test("reads the data markers the dispatcher's claims carry", () => {
    expect(LAUNCH_CLAIM.data).toBe(`<!-- ${LAUNCH_DATA_MARKER}`);
    expect(FOLLOWUP_CLAIM.data).toBe(`<!-- ${FOLLOWUP_DATA_MARKER}`);
  });

  test("names the host as the dispatcher's own claims name it", () => {
    expect(claimHostOf(INCARNATION)).toBe(digest(INCARNATION));
  });

  test("reads the attempt, host and end of the claims the dispatcher posts", () => {
    expect(forgeClaimIn(launchBody("sha256:0123456789abcdef", 4, 9))).toEqual({
      stage: "drive",
      pr: 9,
      attempt: 4,
      host: "sha256:0123456789abcdef",
      ended: false,
    });
    expect(forgeClaimIn("an ordinary comment")).toBeNull();
  });
});
