/**
 * The storage contract's part for claims, claim slots and the quarantine:
 * a sample of each operation for the query-plan check (`contract.ts` reads
 * `CLAIM_SAMPLES` beside its own), and their conditions over each adapter's
 * store, as tests `storageContract` registers: a grant only where the claim
 * is ended or lapsed past its drain margin, a renewal and an end only by
 * the host and attempt it names, a batch of renewals in one partition, a
 * restore only where no other host was granted the target since, a slot
 * only while one is free, and a quarantine recorded once.
 */
import { describe, expect, test } from "bun:test";
import {
  DRAIN_MS,
  declareSlots,
  endClaim,
  grantClaim,
  knownIncarnations,
  LEASE_MS,
  MAX_ATTEMPT,
  QUARANTINE_MS,
  readClaim,
  readQuarantine,
  renewClaim,
  restoreClaim,
  returnSlot,
  startQuarantine,
  takeSlot,
} from "../../core/claim-operations.ts";
import { ensureIdentity, writeReport } from "../../core/host-operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "../../core/partitions.ts";
import { type StoragePort, step } from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";

const P = repositoryPartition("acme/widgets");
const HOST = hostPartition("sample-host");
const T0 = 1_800_000_000_000;

const CLAIM_KEY =
  "hub_claims USING INDEX sqlite_autoindex_hub_claims_1 (partition=? AND stage=? AND target=?)";
const SLOTS_KEY =
  "hub_claim_slots USING INDEX sqlite_autoindex_hub_claim_slots_1 (partition=?)";
const QUARANTINE_KEY =
  "quarantine USING INDEX sqlite_autoindex_quarantine_1 (partition=?)";
const IDENTITY_KEY =
  "hub_identity USING INDEX sqlite_autoindex_hub_identity_1 (partition=?)";

/** A sample input and the searches its query plan makes (`contract.ts`'s `Sample`). */
interface ClaimSample {
  readonly partition: string;
  readonly input: unknown;
  readonly searches: readonly string[];
}

const held = { stage: "drive", target: "pull:12", host: "a", attempt: 1 };

/** One sample per claim operation; an insert or upsert by its key shows no plan. */
export const CLAIM_SAMPLES: Record<string, readonly ClaimSample[]> = {
  grantClaim: [
    {
      partition: P,
      input: {
        stage: "drive",
        target: "pull:12",
        host: "a",
        claim: "{}",
        now: T0,
        leaseMs: LEASE_MS,
        drainMs: DRAIN_MS,
      },
      searches: [CLAIM_KEY],
    },
  ],
  readClaim: [
    {
      partition: P,
      input: { stage: "pickup", target: "item:ENG-1" },
      searches: [CLAIM_KEY],
    },
  ],
  renewClaim: [
    {
      partition: P,
      input: { ...held, leaseUntil: T0 + LEASE_MS },
      searches: [CLAIM_KEY],
    },
  ],
  endClaim: [
    {
      partition: P,
      input: { ...held, end: "{}", now: T0 },
      searches: [CLAIM_KEY],
    },
  ],
  restoreClaim: [
    {
      partition: P,
      input: {
        ...held,
        claim: "{}",
        now: T0,
        leaseUntil: T0 + LEASE_MS,
        drainMs: DRAIN_MS,
      },
      searches: [],
    },
  ],
  declareSlots: [
    { partition: HOST, input: { declared: 2, now: T0 }, searches: [] },
  ],
  takeSlot: [{ partition: HOST, input: {}, searches: [SLOTS_KEY] }],
  returnSlot: [
    { partition: HOST, input: { grantedAt: T0 }, searches: [SLOTS_KEY] },
    { partition: HOST, input: { declaration: T0 }, searches: [SLOTS_KEY] },
  ],
  startQuarantine: [
    {
      partition: DIRECTORY_PARTITION,
      input: { now: T0, quarantineMs: QUARANTINE_MS },
      searches: [IDENTITY_KEY, QUARANTINE_KEY],
    },
  ],
  knownIncarnations: [
    {
      partition: HOST,
      input: { limit: 100 },
      searches: [
        "hub_report_checkpoints USING INDEX sqlite_autoindex_hub_report_checkpoints_1 (partition=?)",
      ],
    },
  ],
  readQuarantine: [
    { partition: DIRECTORY_PARTITION, input: {}, searches: [QUARANTINE_KEY] },
  ],
};

function context(): UnitContext {
  return {
    unit: "test:claims",
    signal: new AbortController().signal,
    deadlineAt: T0 + 60_000,
  };
}

function value<T>(
  outcome: { ok: true; value: T } | { ok: false; failure: unknown },
): T {
  if (!outcome.ok)
    throw new Error(`expected a value: ${JSON.stringify(outcome)}`);
  return outcome.value;
}

/** Registers the claims' contract tests against stores `store` opens. */
export function claimsContract(
  store: () => { readonly storage: StoragePort },
): void {
  const grantAt = (
    storage: StoragePort,
    host: string,
    now: number,
    attempt?: number,
  ) =>
    storage.run(context(), P, grantClaim, {
      stage: "drive",
      target: "pull:12",
      host,
      claim: JSON.stringify({ record: host }),
      now,
      leaseMs: LEASE_MS,
      drainMs: DRAIN_MS,
      ...(attempt === undefined ? {} : { attempt }),
    });

  describe("the claim row", () => {
    test("a grant holds against another host until its lease and drain margin pass, then takes the next attempt", async () => {
      const { storage } = store();
      expect(value(await grantAt(storage, "a", T0))).toEqual({
        granted: true,
        attempt: 1,
        leaseUntil: T0 + LEASE_MS,
      });
      const live = value(await grantAt(storage, "b", T0 + 1));
      expect(live.granted ? null : live.holder.host).toBe("a");
      // Past the lease, within the drain margin: still the holder's.
      const draining = value(
        await grantAt(storage, "b", T0 + LEASE_MS + DRAIN_MS - 1),
      );
      expect(draining.granted).toBe(false);
      // Even its own host is not granted it again while it is live.
      expect(value(await grantAt(storage, "a", T0 + 2)).granted).toBe(false);
      expect(
        value(await grantAt(storage, "b", T0 + LEASE_MS + DRAIN_MS)),
      ).toEqual({
        granted: true,
        attempt: 2,
        leaseUntil: T0 + 2 * LEASE_MS + DRAIN_MS,
      });
      const row = value(
        await storage.run(context(), P, readClaim, {
          stage: "drive",
          target: "pull:12",
        }),
      );
      expect(row).toMatchObject({
        host: "b",
        attempt: 2,
        claim: JSON.stringify({ record: "b" }),
        grantedAt: T0 + LEASE_MS + DRAIN_MS,
        endedAt: null,
        end: null,
      });
    });

    test("a renewal moves the lease, so the target lapses six minutes after the last one", async () => {
      const { storage } = store();
      value(await grantAt(storage, "a", T0));
      const renewedAt = T0 + 200_000;
      expect(
        value(
          await storage.run(context(), P, renewClaim, {
            ...held,
            leaseUntil: renewedAt + LEASE_MS,
          }),
        ),
      ).toBe(renewedAt + LEASE_MS);
      // An older renewal that reaches the row last never shortens the lease
      // the host was already told it held.
      expect(
        value(
          await storage.run(context(), P, renewClaim, {
            ...held,
            leaseUntil: renewedAt - 1,
          }),
        ),
      ).toBe(renewedAt + LEASE_MS);
      const lapseAt = renewedAt + LEASE_MS + DRAIN_MS;
      expect(lapseAt - renewedAt).toBe(360_000);
      expect(value(await grantAt(storage, "b", lapseAt - 1)).granted).toBe(
        false,
      );
      expect(value(await grantAt(storage, "b", lapseAt)).granted).toBe(true);
    });

    test("a renewal or an end by another host, another attempt or after the end moves nothing", async () => {
      const { storage } = store();
      value(await grantAt(storage, "a", T0));
      const renew = (host: string, attempt: number) =>
        storage.run(context(), P, renewClaim, {
          ...held,
          host,
          attempt,
          leaseUntil: T0 + 2 * LEASE_MS,
        });
      expect(value(await renew("b", 1))).toBe(null);
      expect(value(await renew("a", 2))).toBe(null);
      const endBy = (host: string, attempt: number) =>
        storage.run(context(), P, endClaim, {
          ...held,
          host,
          attempt,
          end: JSON.stringify({ state: "ended", exit: 0 }),
          now: T0 + 10,
        });
      expect(value(await endBy("b", 1))).toBeNull();
      expect(value(await endBy("a", 1))).toEqual({
        grantedAt: T0,
        claim: JSON.stringify({ record: "a" }),
      });
      expect(value(await endBy("a", 1))).toBeNull();
      expect(value(await renew("a", 1))).toBeNull();
      // An ended claim frees its target at once, for the attempt after it.
      expect(value(await grantAt(storage, "b", T0 + 11))).toMatchObject({
        granted: true,
        attempt: 2,
      });
    });

    test("a grant takes the attempt a host asks for when it is past the latest", async () => {
      const { storage } = store();
      expect(value(await grantAt(storage, "a", T0, 7))).toMatchObject({
        attempt: 7,
      });
      value(
        await storage.run(context(), P, endClaim, {
          ...held,
          attempt: 7,
          end: "{}",
          now: T0 + 1,
        }),
      );
      expect(value(await grantAt(storage, "b", T0 + 2, 3))).toMatchObject({
        attempt: 8,
      });
    });

    test("renewals of several claims in one partition commit as one batch", async () => {
      const { storage } = store();
      for (const target of ["pull:1", "pull:2"])
        value(
          await storage.run(context(), P, grantClaim, {
            stage: "drive",
            target,
            host: "a",
            claim: "{}",
            now: T0,
            leaseMs: LEASE_MS,
            drainMs: DRAIN_MS,
          }),
        );
      const renew = (target: string) =>
        step(renewClaim, {
          stage: "drive",
          target,
          host: "a",
          attempt: 1,
          leaseUntil: T0 + 2 * LEASE_MS,
        });
      expect(
        value(
          await storage.batch(context(), P, [
            renew("pull:1"),
            renew("pull:3"),
            renew("pull:2"),
          ]),
        ),
      ).toEqual([T0 + 2 * LEASE_MS, null, T0 + 2 * LEASE_MS]);
      for (const target of ["pull:1", "pull:2"])
        expect(
          value(
            await storage.run(context(), P, readClaim, {
              stage: "drive",
              target,
            }),
          )?.leaseUntil,
        ).toBe(T0 + 2 * LEASE_MS);
    });

    test("a claim sits only in a repository's partition, at a stage and target it knows", async () => {
      const { storage } = store();
      const refused = await storage.run(
        context(),
        DIRECTORY_PARTITION,
        readClaim,
        { stage: "drive", target: "pull:1" },
      );
      expect(refused.ok ? null : refused.failure.code).toBe("refused");
      const stage = await storage.run(context(), P, readClaim, {
        stage: "merge" as "drive",
        target: "pull:1",
      });
      expect(stage.ok ? null : stage.failure.code).toBe("refused");
    });
  });

  describe("the replayed claim", () => {
    const restore = (
      storage: StoragePort,
      host: string,
      attempt: number,
      now: number,
    ) =>
      storage.run(context(), P, restoreClaim, {
        stage: "drive",
        target: "pull:12",
        host,
        attempt,
        claim: "{}",
        now,
        leaseUntil: now + LEASE_MS,
        drainMs: DRAIN_MS,
      });

    test("is restored where no row is, and where the row is its own at that attempt", async () => {
      const { storage } = store();
      expect(value(await restore(storage, "a", 3, T0))).toBe(true);
      expect(value(await restore(storage, "a", 3, T0 + 1_000))).toBe(true);
      expect(
        value(
          await storage.run(context(), P, readClaim, {
            stage: "drive",
            target: "pull:12",
          }),
        ),
      ).toMatchObject({
        host: "a",
        attempt: 3,
        grantedAt: T0,
        leaseUntil: T0 + 1_000 + LEASE_MS,
      });
    });

    test("is refused where another host was granted the target since, or a later attempt is held", async () => {
      const { storage } = store();
      value(await grantAt(storage, "b", T0, 4));
      // Another host's live claim at a later, equal or earlier attempt holds.
      expect(value(await restore(storage, "a", 3, T0 + 1))).toBe(false);
      expect(value(await restore(storage, "a", 4, T0 + 1))).toBe(false);
      expect(value(await restore(storage, "a", 5, T0 + 1))).toBe(false);
      // Once that claim lapsed past its drain margin, a later attempt is restored.
      expect(
        value(await restore(storage, "a", 5, T0 + LEASE_MS + DRAIN_MS)),
      ).toBe(true);
    });

    test("is refused where its own claim at that attempt already ended", async () => {
      const { storage } = store();
      value(await grantAt(storage, "a", T0));
      value(
        await storage.run(context(), P, endClaim, {
          ...held,
          end: "{}",
          now: T0 + 1,
        }),
      );
      expect(value(await restore(storage, "a", 1, T0 + 2))).toBe(false);
    });

    test("keeps the launch metadata and grant time of the same attempt", async () => {
      const { storage } = store();
      value(await grantAt(storage, "a", T0));
      expect(value(await restore(storage, "a", 1, T0 + 5))).toBe(true);
      expect(
        value(
          await storage.run(context(), P, readClaim, {
            stage: "drive",
            target: "pull:12",
          }),
        ),
      ).toMatchObject({
        claim: JSON.stringify({ record: "a" }),
        grantedAt: T0,
      });
    });

    test("is refused past the highest attempt", async () => {
      const { storage } = store();
      const refused = await restore(storage, "a", MAX_ATTEMPT + 1, T0);
      expect(refused.ok ? null : refused.failure.code).toBe("refused");
    });
  });

  describe("the attempt bound", () => {
    test("a grant past the highest attempt is refused, and a target at it is granted no more", async () => {
      const { storage } = store();
      const past = await grantAt(storage, "a", T0, MAX_ATTEMPT + 1);
      expect(past.ok ? null : past.failure.code).toBe("refused");
      expect(value(await grantAt(storage, "a", T0, MAX_ATTEMPT))).toMatchObject(
        {
          granted: true,
          attempt: MAX_ATTEMPT,
        },
      );
      value(
        await storage.run(context(), P, endClaim, {
          ...held,
          attempt: MAX_ATTEMPT,
          end: "{}",
          now: T0 + 1,
        }),
      );
      const stuck = value(await grantAt(storage, "b", T0 + 2));
      expect(stuck.granted ? null : stuck.holder).toMatchObject({
        attempt: MAX_ATTEMPT,
        endedAt: T0 + 1,
      });
    });
  });

  describe("the incarnations of a host", () => {
    test("are the ones its reports were acknowledged under", async () => {
      const { storage } = store();
      const known = () =>
        storage.run(context(), HOST, knownIncarnations, { limit: 100 });
      expect(value(await known())).toEqual([]);
      value(
        await storage.run(context(), HOST, writeReport, {
          incarnation: "inc-1",
          records: [
            {
              repository: "acme/widgets",
              kind: "line",
              key: "k",
              generation: 0,
              revision: 1,
              body: {},
            },
          ],
          now: T0,
        }),
      );
      expect(value(await known())).toEqual(["inc-1"]);
    });
  });

  describe("the claim slots", () => {
    test("a host takes at most the slots it declared, and gets back the slots of the declaration they were taken under", async () => {
      const { storage } = store();
      const take = () => storage.run(context(), HOST, takeSlot, {});
      const give = (
        reservation: { declaration: number } | { grantedAt: number },
      ) => storage.run(context(), HOST, returnSlot, reservation);
      expect(value(await take())).toBe(null);
      value(
        await storage.run(context(), HOST, declareSlots, {
          declared: 2,
          now: T0,
        }),
      );
      expect(value(await take())).toEqual({ declaredAt: T0 });
      expect(value(await take())).toEqual({ declaredAt: T0 });
      expect(value(await take())).toBe(null);
      // A claim granted before the slots were declared, or in the same
      // millisecond, gives nothing back.
      for (const grantedAt of [T0 - 1, T0])
        expect(value(await give({ grantedAt }))).toBe(false);
      expect(value(await give({ grantedAt: T0 + 1 }))).toBe(true);
      expect(value(await give({ declaration: T0 }))).toBe(true);
      expect(value(await take())).toEqual({ declaredAt: T0 });
      expect(value(await take())).toEqual({ declaredAt: T0 });
      expect(value(await take())).toBe(null);
      // A new declaration starts the count again: a slot taken under the
      // declaration it replaced is given back to no count.
      value(
        await storage.run(context(), HOST, declareSlots, {
          declared: 1,
          now: T0 + 5,
        }),
      );
      expect(value(await take())).toEqual({ declaredAt: T0 + 5 });
      expect(value(await take())).toBe(null);
      expect(value(await give({ declaration: T0 }))).toBe(false);
      expect(value(await take())).toBe(null);
      expect(value(await give({ declaration: T0 + 5 }))).toBe(true);
      expect(value(await take())).toEqual({ declaredAt: T0 + 5 });
    });
  });

  describe("the quarantine", () => {
    test("is recorded once, as a new database's where the directory holds no identity", async () => {
      const { storage } = store();
      const start = (now: number) =>
        storage.run(context(), DIRECTORY_PARTITION, startQuarantine, {
          now,
          quarantineMs: QUARANTINE_MS,
        });
      expect(
        value(
          await storage.run(context(), DIRECTORY_PARTITION, readQuarantine, {}),
        ),
      ).toBeNull();
      expect(value(await start(T0))).toEqual({
        started: true,
        reason: "new-database",
        startedAt: T0,
        until: T0 + 360_000,
      });
      expect(value(await start(T0 + 1_000_000))).toEqual({
        started: false,
        reason: "new-database",
        startedAt: T0,
        until: T0 + 360_000,
      });
    });

    test("is a restored database's where the directory holds the hub's identity", async () => {
      const { storage } = store();
      value(
        await storage.run(context(), DIRECTORY_PARTITION, ensureIdentity, {
          publicKey: "public",
          privateKey: "private",
        }),
      );
      expect(
        value(
          await storage.run(context(), DIRECTORY_PARTITION, startQuarantine, {
            now: T0,
            quarantineMs: QUARANTINE_MS,
          }),
        ),
      ).toMatchObject({ started: true, reason: "restored" });
    });
  });
}
