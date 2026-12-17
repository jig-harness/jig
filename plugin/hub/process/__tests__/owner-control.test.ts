import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  OWNER_LEASE_REUSE_MS,
  ownerSession,
  readOwnerLeases,
} from "../../../dispatch/lib/hub-owner.ts";
import { runOwnerLaunch } from "../../../dispatch/lib/owner-effects.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import {
  DRAIN_MS,
  LEASE_MS,
  QUARANTINE_MS,
} from "../../core/claim-operations.ts";
import { beginQuarantine } from "../../core/claims.ts";
import { hashText, randomToken } from "../../core/host-crypto.ts";
import { loadIdentity } from "../../core/host-enrollment.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
  revokeHost,
} from "../../core/host-operations.ts";
import { hostRoutes } from "../../core/host-routes.ts";
import {
  DAY_MS,
  OWNER_LEASES_CAPABILITY,
  type OwnerChallenge,
  readOwnerChallenges,
} from "../../core/host-wire.ts";
import {
  beginOwnerRelease,
  completeOwnerUndo,
  requestOwnerUndo,
} from "../../core/owner-control.ts";
import { restoreOwnerDisables } from "../../core/owner-disables.ts";
import {
  keepOwnerEpoch,
  readOwnerDisable,
} from "../../core/owner-operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { readOwnerReleaseProof } from "../../host/owner-release-proof.ts";
import { createStorage } from "../../storage/storage.ts";
import { backupEnrollment, DATABASE_FILE } from "../backup.ts";
import { disableRecordFile, ownerDisablePath } from "../owner-disable-file.ts";
import { ownerPresence, serveOwnerPresence } from "../owner-presence.ts";
import { releaseOwner } from "../release-owner.ts";
import { openHubSqlite } from "../sqlite.ts";

const REPO = "acme/widgets";
const OUTSIDE = "acme/elsewhere";
const START = 1_800_000_000_000;
const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const CONTEXT: UnitContext = {
  unit: "test:owners",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

const scratch: string[] = [];
afterEach(() => {
  for (const root of scratch.splice(0))
    rmSync(root, { force: true, recursive: true });
});

function value<T>(answer: Outcome<T>): T {
  if (!answer.ok) throw new Error(JSON.stringify(answer.failure));
  return answer.value;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "hub-owners-"));
  scratch.push(root);
  const base = fakePorts(START);
  const path = ownerDisablePath(join(root, "settings.yaml"));
  const disableRecords = disableRecordFile(path);
  async function open(where: string, restore?: string) {
    const database = join(root, where);
    mkdirSync(database, { mode: 0o700, recursive: true });
    const file = join(database, DATABASE_FILE);
    if (restore !== undefined) copyFileSync(restore, file);
    const sqlite = value(openHubSqlite(file));
    const storage = createStorage(sqlite.db, sqlite);
    const ports = { ...base, storage, disableRecords };
    const now = ports.clock.now;
    value(await beginQuarantine(ports, CONTEXT, now()));
    value(await restoreOwnerDisables(ports, CONTEXT));
    const identity = value(await loadIdentity(storage, CONTEXT));
    const routes = hostRoutes({ ports, identity, releaseAt: START });
    const call = async (
      path: "hello" | "renew",
      credential: string,
      body: unknown,
    ) => {
      const handler = routes.get(path);
      if (handler === undefined) throw new Error(`missing ${path}`);
      const answer = value(
        await handler(CONTEXT, {
          method: "POST",
          path: `/v1/${path}`,
          query: {},
          credential,
          signatureHeaders: {},
          body: new TextEncoder().encode(JSON.stringify(body)),
          receivedAt: now(),
        }),
      );
      expect(answer.status).toBe(200);
      return JSON.parse(answer.body) as Record<string, unknown>;
    };
    const hello = (
      credential: string,
      local: boolean,
      running = false,
      challenges: readonly OwnerChallenge[] = [],
      repository = REPO,
    ) =>
      call("hello", credential, {
        version: "0.1.0",
        releaseAt: START,
        incarnation: "test",
        capabilities: [OWNER_LEASES_CAPABILITY],
        repositories: [repository],
        queues: [],
        ownerClaims: {
          complete: true,
          repositories: [{ repository, local, running }],
          challenges,
        },
      });
    const enroll = async (host: string, repository = REPO) => {
      const credential = randomToken();
      const code = `${host.slice(0, 4)}2345`.toUpperCase();
      const scope = { repositories: [repository], queues: [] };
      const request = {
        ...scope,
        name: host,
        user: host,
        machineId: host,
        version: "0.1.0",
        releaseAt: START,
        publicKey: "test-key",
      };
      value(
        await storage.run(CONTEXT, DIRECTORY_PARTITION, openJoin, {
          code,
          request,
          expiresAt: now() + 60_000,
          pollHash: `poll-${host}`,
          address: "127.0.0.1",
        }),
      );
      value(
        await storage.run(CONTEXT, DIRECTORY_PARTITION, approveJoin, {
          code,
          now: now(),
          actor: "admin",
          grant: `grant-${host}`,
          refused: false,
          scope,
          fingerprint: host,
        }),
      );
      expect(
        await storage.run(CONTEXT, DIRECTORY_PARTITION, redeemJoin, {
          code,
          now: now(),
          grant: `grant-${host}`,
          host,
          request,
          scope,
          credentialHash: await hashText(credential),
          watchHash: await hashText(randomToken()),
          expiresAt: now() + DAY_MS,
        }),
      ).toEqual(ok(true));
      return credential;
    };
    return {
      sqlite,
      database: file,
      fingerprint: identity.fingerprint,
      ports,
      hello,
      enroll,
      renew: (credential: string) =>
        call("renew", credential, { leases: [], ownerRepositories: [REPO] }),
      backup: () => value(backupEnrollment(sqlite)),
      release: (drainMs = DRAIN_MS) =>
        beginOwnerRelease(ports, CONTEXT, REPO, now(), drainMs),
      undo: (token: string) =>
        requestOwnerUndo(ports, CONTEXT, REPO, token, now()),
      complete: (request: Parameters<typeof completeOwnerUndo>[2]) =>
        completeOwnerUndo(ports, CONTEXT, request, now()),
    };
  }
  return { open, now: base.clock.now, advance: base.advance, disableRecords };
}

function owner(body: unknown, host: string) {
  const answer = readOwnerLeases(body, host);
  if (answer === null) throw new Error("malformed owner lease answer");
  return answer;
}

test("partition and restart leave one owner until the previous lease and its drain pass", async () => {
  const sc = setup();
  let live = await sc.open("live");
  try {
    const a = await live.enroll(A);
    const b = await live.enroll(B);
    const quarantined = await live.hello(a, true);
    expect(quarantined.capabilities).toContain(OWNER_LEASES_CAPABILITY);
    expect(owner(quarantined, A).leases.get(REPO)?.status).toBe("quarantine");
    sc.advance(QUARANTINE_MS);
    const snapshot = owner(await live.hello(a, true), A);
    let partitioned = false;
    const session = ownerSession(
      snapshot,
      sc.now(),
      async () => (partitioned ? null : owner(await live.renew(a), A)),
      sc.now,
    );
    const oldPermit = session.permit(REPO, true);
    expect(
      await runOwnerLaunch(oldPermit, "epic-accept", async () => "started"),
    ).toBe("started");
    partitioned = true;
    sc.advance(OWNER_LEASE_REUSE_MS);
    expect(
      await runOwnerLaunch(oldPermit, "epic-accept", async () => "started"),
    ).toBeUndefined();
    live.sqlite.close();
    live = await sc.open("live");
    expect(owner(await live.hello(b, true), B).leases.get(REPO)?.owner).toBe(A);
    sc.advance(LEASE_MS + DRAIN_MS - OWNER_LEASE_REUSE_MS - 1);
    expect(owner(await live.hello(b, true), B).leases.get(REPO)?.status).toBe(
      "none",
    );
    sc.advance(1);
    expect(owner(await live.hello(b, true), B).leases.get(REPO)?.owner).toBe(B);
    expect(
      await runOwnerLaunch(oldPermit, "epic-accept", async () => "started"),
    ).toBeUndefined();
    expect(owner(await live.renew(a), A).leases.get(REPO)?.owner).toBe(B);
  } finally {
    live.sqlite.close();
  }
});

test("release drains, undo needs fresh clean reports from all hosts, and restores preserve the highest generation", async () => {
  const sc = setup();
  const live = await sc.open("live");
  const a = await live.enroll(A);
  const b = await live.enroll(B, OUTSIDE);
  sc.advance(QUARANTINE_MS);
  try {
    expect(owner(await live.hello(a, true), A).leases.get(REPO)?.owner).toBe(A);
    const oldBackup = live.backup();
    const released = value(await live.release());
    expect(owner(await live.renew(a), A).leases.get(REPO)?.status).toBe(
      "releasing",
    );
    sc.advance(DRAIN_MS - 1);
    expect(owner(await live.hello(a, true), A).leases.get(REPO)?.status).toBe(
      "releasing",
    );
    sc.advance(1);
    expect(owner(await live.hello(a, true), A).leases.get(REPO)).toMatchObject({
      status: "disabled",
      owner: null,
      leaseUntil: null,
    });
    const served = await sc.open("restored-old", oldBackup);
    try {
      expect(
        owner(await served.hello(a, true), A).leases.get(REPO)?.status,
      ).toBe("disabled");
      const mirrored = value(
        await served.ports.storage.run(
          CONTEXT,
          repositoryPartition(REPO),
          readOwnerDisable,
          null,
        ),
      );
      expect(mirrored).toEqual(released);
      const disabledBackup = served.backup();
      // These reports predate the request, so neither counts.
      await served.hello(a, false);
      await served.hello(b, false, false, [], OUTSIDE);
      const refused = value(await served.undo("first-request"));
      await served.hello(a, false);
      await served.hello(a, false, false, [
        { repository: REPO, token: refused.token },
      ]);
      await served.hello(a, false, true);
      expect(await served.complete(refused)).toEqual(ok("cancelled"));
      const pending = value(await served.undo("second-request"));
      const firstHello = await served.hello(a, false);
      sc.advance(DRAIN_MS);
      expect(await served.complete(pending)).toEqual(ok("waiting"));
      const aChallenge = readOwnerChallenges(firstHello.ownerChallenges);
      expect(aChallenge).toEqual([{ repository: REPO, token: pending.token }]);
      await served.hello(a, false, false, aChallenge ?? []);
      const bAsk = readOwnerChallenges(
        (await served.hello(b, false, false, [], OUTSIDE)).ownerChallenges,
      );
      expect(bAsk).toEqual([{ token: expect.any(String) }]);
      expect(bAsk?.[0]?.token).not.toBe(pending.token);
      await served.hello(b, false, false, bAsk ?? [], OUTSIDE);
      await served.hello(b, true, false, bAsk ?? []);
      sc.advance(DRAIN_MS);
      expect(await served.complete(pending)).toEqual(ok("waiting"));
      await served.hello(b, false, false, bAsk ?? [], OUTSIDE);
      const c = await served.enroll(C);
      sc.advance(DRAIN_MS);
      expect(await served.complete(pending)).toEqual(ok("waiting"));
      const cAsk = readOwnerChallenges(
        (await served.hello(c, false)).ownerChallenges,
      );
      await served.hello(c, false, false, cAsk ?? []);
      sc.advance(DRAIN_MS - 1);
      expect(await served.complete(pending)).toEqual(ok("waiting"));
      sc.advance(1);
      expect(await served.complete(pending)).toEqual(ok("sealed"));
      expect(value(await sc.disableRecords.read(CONTEXT))).toEqual([
        { repository: REPO, generation: 2, disabledUntil: null },
      ]);
      const restored = await sc.open("restored-disabled", disabledBackup);
      try {
        expect(
          owner(await restored.hello(a, true), A).leases.get(REPO)?.status,
        ).toBe("quarantine");
        sc.advance(QUARANTINE_MS);
        expect(
          owner(await restored.hello(a, true), A).leases.get(REPO)?.owner,
        ).toBe(A);
      } finally {
        restored.sqlite.close();
      }
    } finally {
      served.sqlite.close();
    }
  } finally {
    live.sqlite.close();
  }
});

test("a disable that reached only SQLite revokes grants but gives no local permission", async () => {
  const sc = setup();
  const live = await sc.open("live");
  try {
    const credential = await live.enroll(A);
    sc.advance(QUARANTINE_MS);
    expect(
      owner(await live.hello(credential, true), A).leases.get(REPO)?.owner,
    ).toBe(A);
    const incomplete = await beginOwnerRelease(
      {
        ...live.ports,
        disableRecords: {
          ...sc.disableRecords,
          write: async () => failed("unavailable", "external store failed"),
        },
      },
      CONTEXT,
      REPO,
      sc.now(),
      DRAIN_MS,
    );
    expect(incomplete).toMatchObject({
      ok: false,
      failure: { code: "unavailable" },
    });
    sc.advance(DRAIN_MS);
    expect(
      owner(await live.hello(credential, true), A).leases.get(REPO)?.status,
    ).toBe("releasing");
    const durable = value(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        retry: true,
      }),
    );
    expect(durable.generation).toBe(1);
    sc.advance(DRAIN_MS);
    expect(
      owner(await live.hello(credential, true), A).leases.get(REPO)?.status,
    ).toBe("disabled");
  } finally {
    live.sqlite.close();
  }
});

test("an interrupted designation can be retried only for the same host and never after undo begins", async () => {
  const sc = setup();
  let live = await sc.open("live");
  const expiresAt = sc.now() + DAY_MS;
  const release = { designatedHost: A, proofExpiresAt: expiresAt };
  try {
    expect(
      await beginOwnerRelease(
        {
          ...live.ports,
          disableRecords: {
            ...sc.disableRecords,
            write: async () =>
              failed("unavailable", "external write interrupted"),
          },
        },
        CONTEXT,
        REPO,
        sc.now(),
        DRAIN_MS,
        release,
      ),
    ).toMatchObject({ ok: false, failure: { code: "unavailable" } });
    expect(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        retry: true,
        designatedHost: B,
      }),
    ).toMatchObject({ ok: false });
    const repaired = value(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        retry: true,
        designatedHost: A,
      }),
    );
    expect(repaired).toMatchObject({
      generation: 1,
      designatedHost: A,
      proofExpiresAt: expiresAt,
    });
    const backup = live.backup();
    live.sqlite.close();
    live = await sc.open("restored", backup);
    expect(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        retry: true,
        designatedHost: A,
        proofExpiresAt: expiresAt + DAY_MS,
      }),
    ).toEqual(ok(repaired));
    value(await live.undo("withdraw-proof"));
    expect(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        retry: true,
        designatedHost: A,
      }),
    ).toMatchObject({ ok: false, failure: { code: "release-superseded" } });
  } finally {
    live.sqlite.close();
  }
});

test("retry waits out a fresh drain and signs only the original designation and cutoff", async () => {
  const sc = setup();
  const live = await sc.open("live");
  try {
    await live.enroll(A);
    value(
      await live.ports.storage.run(
        CONTEXT,
        DIRECTORY_PARTITION,
        keepOwnerEpoch,
        {
          host: A,
          epoch: "e".repeat(32),
        },
      ),
    );
    const expiresAt = sc.now() + DAY_MS / 2;
    const recorded = value(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        designatedHost: A,
        proofExpiresAt: expiresAt,
      }),
    );
    const sleeps: number[] = [];
    const clock = {
      now: sc.now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        sc.advance(ms);
      },
    };
    const admin = { ...live.ports, database: live.database, clock };
    const token = value(
      await releaseOwner(admin, REPO, { to: A, retry: true }, () => undefined),
    );
    expect(sleeps).toEqual([QUARANTINE_MS]);
    expect(readOwnerReleaseProof(token ?? "", live.fingerprint)).toMatchObject({
      generation: recorded.generation,
      expiresAt,
      host: A,
      repository: REPO,
    });

    const superseded = await releaseOwner(
      {
        ...admin,
        clock: {
          ...clock,
          sleep: async (ms) => {
            value(await live.undo("began-during-retry"));
            await clock.sleep(ms);
          },
        },
      },
      REPO,
      { to: A, retry: true },
      () => undefined,
    );
    expect(superseded).toMatchObject({
      ok: false,
      failure: { code: "release-superseded" },
    });
  } finally {
    live.sqlite.close();
  }
});

test("a revoked designated host can be bypassed only after its fixed proof expiry and drain", async () => {
  const sc = setup();
  const live = await sc.open("live");
  try {
    await live.enroll(A);
    const proofExpiresAt = sc.now() + 2 * DRAIN_MS + 1;
    value(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        designatedHost: A,
        proofExpiresAt,
      }),
    );
    const undo = value(await live.undo("wait-for-proof-expiry"));
    sc.advance(3 * DRAIN_MS);
    expect(await live.complete(undo)).toEqual(ok("waiting"));
    value(
      await live.ports.storage.run(CONTEXT, DIRECTORY_PARTITION, revokeHost, {
        host: A,
        actor: "operator",
        now: sc.now(),
      }),
    );
    expect(await live.complete(undo)).toEqual(ok("waiting"));
    sc.advance(1);
    expect(await live.complete(undo)).toEqual(ok("sealed"));
  } finally {
    live.sqlite.close();
  }
});

test("an older enrollment backup preserves both the proof cutoff and the undo fence", async () => {
  const sc = setup();
  const live = await sc.open("live");
  const b = await live.enroll(B);
  const backup = live.backup();
  await live.enroll(A);
  const proofExpiresAt = sc.now() + 3 * DRAIN_MS;
  const released = value(
    await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
      designatedHost: A,
      proofExpiresAt,
    }),
  );
  expect(released.designatedHost).toBe(A);
  expect(await live.release()).toMatchObject({
    ok: false,
    failure: { code: "already-disabled" },
  });
  value(await live.undo("recorded-after-backup"));
  live.sqlite.close();
  sc.advance(DRAIN_MS);
  const restored = await sc.open("predates-designation", backup);
  try {
    expect(
      await beginOwnerRelease(
        restored.ports,
        CONTEXT,
        REPO,
        sc.now(),
        DRAIN_MS,
        {
          retry: true,
          designatedHost: A,
        },
      ),
    ).toMatchObject({ ok: false, failure: { code: "release-superseded" } });
    const undo = value(await restored.undo("withdraw-proofs"));
    const request = readOwnerChallenges(
      (await restored.hello(b, false)).ownerChallenges,
    );
    await restored.hello(b, false, false, request ?? []);
    sc.advance(DRAIN_MS);
    expect(await restored.complete(undo)).toEqual(ok("waiting"));
    sc.advance(2 * DRAIN_MS - 1);
    expect(await restored.complete(undo)).toEqual(ok("waiting"));
    sc.advance(1);
    expect(await restored.complete(undo)).toEqual(ok("sealed"));
    expect(
      await beginOwnerRelease(
        restored.ports,
        CONTEXT,
        REPO,
        sc.now(),
        DRAIN_MS,
        {
          retry: true,
          designatedHost: A,
        },
      ),
    ).toMatchObject({ ok: false, failure: { code: "release-superseded" } });
  } finally {
    restored.sqlite.close();
  }
});

test("the designated host must echo the release generation before undo can drain", async () => {
  const sc = setup();
  const live = await sc.open("live");
  try {
    const a = await live.enroll(A);
    const release = value(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        designatedHost: A,
        proofExpiresAt: sc.now() + 3 * DRAIN_MS,
      }),
    );
    sc.advance(DRAIN_MS);
    const undo = value(await live.undo("withdraw-proof"));
    const request = readOwnerChallenges(
      (await live.hello(a, false)).ownerChallenges,
    );
    expect(request).toEqual([
      {
        repository: REPO,
        token: undo.token,
        releaseGeneration: release.generation,
      },
    ]);
    await live.hello(a, false, false, [
      { repository: REPO, token: undo.token },
    ]);
    sc.advance(3 * DRAIN_MS);
    expect(await live.complete(undo)).toEqual(ok("waiting"));
    await live.hello(a, false, false, request ?? []);
    expect(await live.complete(undo)).toEqual(ok("waiting"));
    sc.advance(DRAIN_MS);
    expect(await live.complete(undo)).toEqual(ok("sealed"));
  } finally {
    live.sqlite.close();
  }
});

test("the designated host needs approved repository scope to acknowledge revocation", async () => {
  const sc = setup();
  const live = await sc.open("live");
  try {
    const a = await live.enroll(A, OUTSIDE);
    const release = value(
      await beginOwnerRelease(live.ports, CONTEXT, REPO, sc.now(), DRAIN_MS, {
        designatedHost: A,
        proofExpiresAt: sc.now() + DAY_MS,
      }),
    );
    const undo = value(await live.undo("restored-with-different-scope"));
    const challenges = readOwnerChallenges(
      (await live.hello(a, false, false, [], OUTSIDE)).ownerChallenges,
    );
    expect(challenges).toEqual([{ token: expect.any(String) }]);
    await live.hello(a, false, false, challenges ?? [], OUTSIDE);
    await live.hello(
      a,
      false,
      false,
      [
        {
          repository: REPO,
          token: undo.token,
          releaseGeneration: release.generation,
        },
      ],
      OUTSIDE,
    );
    sc.advance(DRAIN_MS);
    expect(await live.complete(undo)).toEqual(ok("waiting"));
  } finally {
    live.sqlite.close();
  }
});

test("release without a designation leaves two unchanged owner candidates paused", async () => {
  const sc = setup();
  const live = await sc.open("live");
  try {
    const a = await live.enroll(A);
    const b = await live.enroll(B);
    sc.advance(QUARANTINE_MS);
    expect(owner(await live.hello(a, true), A).leases.get(REPO)?.owner).toBe(A);
    expect(owner(await live.hello(b, true), B).leases.get(REPO)?.owner).toBe(A);
    value(await live.release());
    sc.advance(DRAIN_MS);
    const aHello = owner(await live.hello(a, true), A);
    const bHello = owner(await live.hello(b, true), B);
    expect(aHello.leases.get(REPO)).toMatchObject({
      status: "disabled",
    });
    const named = async (credential: string, host: string) =>
      owner(await live.renew(credential), host);
    const first = ownerSession(aHello, sc.now(), () => named(a, A), sc.now);
    const second = ownerSession(bHello, sc.now(), () => named(b, B), sc.now);
    expect(await first.permit(REPO, true)("notice")).toBe(false);
    expect(await second.permit(REPO, true)("notice")).toBe(false);
  } finally {
    live.sqlite.close();
  }
});

test("offline release keeps the repository disabled through a full lease and drain", async () => {
  const sc = setup();
  let live = await sc.open("live");
  const credential = await live.enroll(A);
  try {
    sc.advance(QUARANTINE_MS);
    expect(
      owner(await live.hello(credential, true), A).leases.get(REPO)?.owner,
    ).toBe(A);
    const disabled = value(await live.release(QUARANTINE_MS));
    expect(disabled.disabledUntil).toBe(sc.now() + LEASE_MS + DRAIN_MS);
    live.sqlite.close();
    live = await sc.open("live");
    sc.advance(QUARANTINE_MS - 1);
    expect(
      owner(await live.hello(credential, true), A).leases.get(REPO)?.status,
    ).toBe("releasing");
    sc.advance(1);
    expect(
      owner(await live.hello(credential, true), A).leases.get(REPO)?.status,
    ).toBe("disabled");
  } finally {
    live.sqlite.close();
  }
});

test("process presence distinguishes a live database at a long path from a stopped one", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-owner-presence-"));
  scratch.push(root);
  const database = join(root, "x".repeat(95), "y".repeat(95));
  mkdirSync(database, { recursive: true, mode: 0o700 });
  expect(ownerPresence(database)).toBe("stopped");
  const stop = value(serveOwnerPresence(database));
  try {
    expect(ownerPresence(database)).toBe("online");
  } finally {
    stop();
  }
  expect(ownerPresence(database)).toBe("stopped");
});

test("the release-owner CLI refuses undo while its machine file still claims ownership", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-owner-cli-"));
  scratch.push(root);
  const database = join(root, "store");
  const checkout = join(root, "checkout");
  mkdirSync(database, { mode: 0o700 });
  mkdirSync(checkout, { mode: 0o700 });
  expectSpawnExit(Bun.spawnSync(["git", "init", "-q"], { cwd: checkout }), 0);
  expectSpawnExit(
    Bun.spawnSync(
      ["git", "remote", "add", "origin", `https://github.com/${REPO}.git`],
      { cwd: checkout },
    ),
    0,
  );
  const settings = join(root, "settings.yaml");
  writeFileSync(
    settings,
    `user: ${userInfo().username}\ndatabase: ${database}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    join(root, "dispatch.yaml"),
    `repositories:\n  - {path: ${checkout}, owner: true}\n`,
  );
  const cli = resolve(import.meta.dir, "../../../jig.ts");
  const answer = Bun.spawnSync(
    [
      process.execPath,
      cli,
      "hub",
      "release-owner",
      "--undo",
      "--settings",
      settings,
      REPO,
    ],
    {
      env: { ...process.env, JIG_HOME: root },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    },
  );
  expectSpawnExit(answer, 1);
  expect(answer.stderr.toString()).toContain(`remove ${REPO}'s owner claim`);
});
