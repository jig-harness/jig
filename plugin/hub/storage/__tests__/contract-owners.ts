import { describe, expect, test } from "bun:test";
import { DRAIN_MS, LEASE_MS } from "../../core/claim-operations.ts";
import {
  decideOwner,
  type OwnerDisable,
  readOwnerDisable,
  readOwnerLease,
  recordOwnerDisable,
} from "../../core/owner-operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { StoragePort } from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";
import type { Sample } from "./enrollment-samples.ts";

const REPO = "acme/widgets";
const PARTITION = repositoryPartition(REPO);
const NOW = 1_800_000_000_000;

const LEASE_INDEX = "owner_leases USING INDEX owner_leases_read (partition=?)";
const DISABLE_INDEX =
  "owner_disables USING INDEX owner_disables_read (partition=?)";
const LEASE_KEY =
  "owner_leases USING INDEX sqlite_autoindex_owner_leases_1 (partition=?)";
const UNDO_KEY =
  "owner_undos USING INDEX sqlite_autoindex_owner_undos_1 (partition=? AND repository=?)";
const HOST_KEY =
  "hub_enrollments USING INDEX sqlite_autoindex_hub_enrollments_1 (partition=? AND host=?)";
const ACK_JOIN =
  "owner_undo_acks USING INDEX sqlite_autoindex_owner_undo_acks_1 (partition=? AND repository=? AND host=?) LEFT-JOIN";
const inRepo = (input: unknown, ...searches: string[]): Sample => ({
  partition: PARTITION,
  input,
  searches,
});
const inDirectory = (input: unknown, ...searches: string[]): Sample => ({
  partition: DIRECTORY_PARTITION,
  input,
  searches,
});
const DECISION = { host: "a", now: NOW, claim: true, renew: true };
const UNDO = {
  repository: REPO,
  token: "request",
  generation: 2,
  requestedAt: NOW,
};
const ACK = { repository: REPO, token: UNDO.token, host: "a", now: NOW + 1 };

export const OWNER_SAMPLES: Record<string, readonly Sample[]> = {
  keepOwnerEpoch: [inDirectory({ host: "a", epoch: "e".repeat(32) }, HOST_KEY)],
  readOwnerRecipient: [
    inDirectory({ host: "a", repository: REPO, now: NOW }, HOST_KEY),
  ],
  decideOwner: [
    inRepo(DECISION, DISABLE_INDEX, LEASE_INDEX),
    inRepo(
      { ...DECISION, claim: false },
      DISABLE_INDEX,
      LEASE_INDEX,
      LEASE_KEY,
    ),
  ],
  readOwnerLease: [inRepo(null, LEASE_INDEX)],
  readOwnerDisable: [inRepo(null, DISABLE_INDEX)],
  recordOwnerDisable: [
    inRepo({ repository: REPO, generation: 1, disabledUntil: NOW }, LEASE_KEY),
  ],
  startOwnerUndo: [
    inDirectory(
      UNDO,
      "owner_undo_acks USING INDEX owner_undo_acks_read (partition=? AND repository=?)",
    ),
  ],
  readOwnerUndo: [inDirectory({ repository: REPO }, UNDO_KEY)],
  pendingOwnerUndos: [
    inDirectory(
      null,
      "owner_undos USING INDEX owner_undos_pending (partition=? AND state=?)",
    ),
  ],
  observeOwnerUndo: [
    inDirectory({ ...ACK, state: "clean" }, UNDO_KEY),
    inDirectory({ ...ACK, state: "claimed" }, UNDO_KEY, UNDO_KEY),
    inDirectory(
      { ...ACK, state: "unclean" },
      UNDO_KEY,
      "owner_undo_acks USING INDEX sqlite_autoindex_owner_undo_acks_1 (partition=? AND repository=? AND host=?)",
    ),
  ],
  sealOwnerUndo: [
    inDirectory(
      { repository: REPO, token: UNDO.token, now: NOW },
      UNDO_KEY,
      "hub_enrollments USING INDEX hub_enrollments_next (partition=?)",
      ACK_JOIN,
      UNDO_KEY,
      ACK_JOIN,
      "hub_enrollments USING INDEX sqlite_autoindex_hub_enrollments_1 (partition=? AND host=?) LEFT-JOIN",
      UNDO_KEY,
    ),
  ],
};

const context: UnitContext = {
  unit: "test:owners",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

function decide(storage: StoragePort, host: string, now: number, claim = true) {
  return storage.run(context, PARTITION, decideOwner, {
    host,
    now,
    claim,
    renew: true,
  });
}

export function ownerContract(store: () => { storage: StoragePort }): void {
  describe("the repository owner", () => {
    test("only the holder can renew, and a contender cannot take over before lease expiry and drain", async () => {
      const { storage } = store();
      const first = await decide(storage, "a", NOW);
      expect(first).toMatchObject({
        ok: true,
        value: {
          outcome: "granted",
          lease: { host: "a", leaseUntil: NOW + LEASE_MS },
        },
      });
      expect(await decide(storage, "b", NOW + 1, false)).toMatchObject({
        ok: true,
        value: {
          outcome: "held",
          lease: { host: "a", leaseUntil: NOW + LEASE_MS },
        },
      });
      const renewal = NOW + 20_000;
      expect(await decide(storage, "a", renewal, false)).toMatchObject({
        ok: true,
        value: {
          outcome: "renewed",
          lease: { host: "a", leaseUntil: renewal + LEASE_MS },
        },
      });
      const takeover = renewal + LEASE_MS + DRAIN_MS;
      expect(await decide(storage, "b", takeover - 1)).toMatchObject({
        ok: true,
        value: { outcome: "none", lease: null },
      });
      const competed = await Promise.all([
        decide(storage, "b", takeover),
        decide(storage, "c", takeover),
      ]);
      expect(
        competed.filter(
          (answer) => answer.ok && answer.value.outcome === "granted",
        ),
      ).toHaveLength(1);
      const row = await storage.run(context, PARTITION, readOwnerLease, null);
      expect(row).toMatchObject({
        ok: true,
        value: { leaseUntil: takeover + LEASE_MS },
      });
    });

    test("a disable revokes immediately, and generation ordering preserves an undo tombstone", async () => {
      const { storage } = store();
      await decide(storage, "a", NOW);
      const disabled = {
        repository: REPO,
        generation: 1,
        disabledUntil: NOW + DRAIN_MS,
      };
      const keep = (entry: OwnerDisable) =>
        storage.run(context, PARTITION, recordOwnerDisable, entry);
      expect(await keep(disabled)).toEqual({ ok: true, value: true });
      expect(
        await storage.run(context, PARTITION, readOwnerLease, null),
      ).toEqual({
        ok: true,
        value: null,
      });
      expect(await decide(storage, "a", NOW + DRAIN_MS)).toMatchObject({
        ok: true,
        value: { outcome: "disabled", disable: disabled, lease: null },
      });
      const undone = { ...disabled, generation: 2, disabledUntil: null };
      expect(await keep(undone)).toEqual({ ok: true, value: true });
      expect(await decide(storage, "b", NOW + 2 * DRAIN_MS)).toMatchObject({
        ok: true,
        value: { outcome: "granted", lease: { host: "b" } },
      });
      expect(await keep(disabled)).toEqual({ ok: true, value: false });
      expect(
        await storage.run(context, PARTITION, readOwnerDisable, null),
      ).toEqual({
        ok: true,
        value: undone,
      });
      expect(await decide(storage, "a", NOW + 2 * DRAIN_MS + 1)).toMatchObject({
        ok: true,
        value: { outcome: "held", lease: { host: "b" } },
      });
    });
  });
}
