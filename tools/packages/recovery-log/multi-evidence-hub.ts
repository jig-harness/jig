// Scope: Hub `coordinatorWriter` hand-over (`evidenceList` in recovered.ts) and
// polite pre-write refusal checks on both SQLite and PostgreSQL 18.
import { expect } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm/sql";
import { validateEvidenceListItems } from "../../../packages/hub/src/recovery-log/evidence-list.ts";
import {
  digestBytes,
  entryDigest,
} from "../../../packages/hub/src/recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  MAX_ENTRY_EVIDENCE_BYTES,
  MAX_EVIDENCE_OBJECT_ID_BYTES,
  type HostedRecoveryLog,
  type RecoveryCoordinatorPort,
  type RecoveryEvidence,
  type RecoveryFence,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  changed,
  HubStorageError,
  type ListenerStorageConfig,
} from "../../../packages/hub/src/storage/connection.ts";
import { readVerifiedEvidence } from "../../../packages/hub/src/storage/evidence.ts";
import { cycleUpkeep } from "../../../packages/hub/src/storage/measurement/cycle-upkeep.ts";
import {
  type FailureContext,
  type OpenRecoveryStore,
  recoverDatabase,
} from "../../../packages/hub/src/storage/recover.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { provision } from "../../../packages/hub/src/storage/program.ts";
import {
  coordinatorWriter,
  recoverHubStorage,
} from "../../../packages/hub/src/storage/recovered.ts";
import { hubFiles } from "../hub-restore-fixture.ts";
import { damageLog } from "./local-anchor.ts";
import {
  accepted,
  emptyPayload,
  itemAt,
  makeBatch,
  makeText,
  PARTITIONS,
  v2Transition,
} from "./multi-evidence-fixture.ts";

const FIXED_MS = 1_700_000_000_000;

export interface LogRowCounts {
  readonly e: number;
  readonly p: number;
  readonly ev: number;
}

export interface HubWriterTarget {
  readonly prefix: string;
  readonly config: Omit<ListenerStorageConfig, "databasePath">;
  readonly openStore: OpenRecoveryStore;
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  readonly expectedFence: RecoveryFence;
  readonly countLogRows: () => Promise<LogRowCounts>;
  readonly countEvents: (entity: string) => Promise<number>;
}

/** Deterministic incompressible ASCII string of exact length `bytes` (no NUL). */
export function randomLikeAscii(bytes: number): string {
  let state = 0x1234_5678;
  const out = new Array<string>(bytes);
  for (let i = 0; i < bytes; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    out[i] = String.fromCharCode(33 + (state % 90));
  }
  return out.join("");
}

async function openWriter(
  target: Pick<HubWriterTarget, "config" | "openStore" | "coordinator">,
  log: HostedRecoveryLog,
  expectedFence: RecoveryFence,
) {
  const fails: [unknown, FailureContext | undefined][] = [];
  const options = {
    log,
    coordinator: target.coordinator,
    expectedFence,
    reason: "reconcile" as const,
    now: () => FIXED_MS,
    onFailure: (error: unknown, context?: FailureContext) => {
      fails.push([error, context]);
    },
  };
  const connection = accepted(
    await recoverDatabase(target.config, options, target.openStore),
  );
  const writer = coordinatorWriter(
    connection,
    options,
    () => FIXED_MS,
    cycleUpkeep(),
  );
  return {
    connection,
    writer,
    fails,
    async close() {
      await writer.stop();
      writer[Symbol.dispose]();
    },
  };
}

function writeEvent(
  writer: ReturnType<typeof coordinatorWriter>,
  entity: string,
  evidenceList: readonly RecoveryEvidence[] | undefined,
  extra?: { readonly evidence?: () => RecoveryEvidence },
) {
  return writer.mutate(
    "work",
    [],
    (tx) => {
      tx.run(
        sql`INSERT INTO event_record VALUES ('work','topic-event',${entity},1,'topic:1',${FIXED_MS},${JSON.stringify({ entity, kind: "batch", version: 1 })})`,
      );
      return changed;
    },
    { evidenceList: () => evidenceList, ...extra },
  );
}

async function expectPoliteRefusal(
  writer: ReturnType<typeof coordinatorWriter>,
  fails: readonly unknown[],
  target: Pick<HubWriterTarget, "countLogRows" | "countEvents">,
  entity: string,
  evidenceList: readonly RecoveryEvidence[],
  expectedMessage: string,
) {
  const before = await target.countLogRows();
  const failsBefore = fails.length;
  let caught: unknown;
  try {
    await writeEvent(writer, entity, evidenceList);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HubStorageError);
  expect((caught as HubStorageError).code).toBe("invalid-input");
  expect((caught as HubStorageError).message).toContain(expectedMessage);
  expect(fails.length).toBe(failsBefore);
  expect(writer.serving()).toBe(true);
  expect(await target.countLogRows()).toEqual(before);
  expect(await target.countEvents(entity)).toBe(0);
}

/** Proves the Hub's own writer (`coordinatorWriter` -> `evidenceList`) stores
 * all five texts in one decision, reads all five back, accepts a 1,024-byte
 * incompressible objectId, and politely refuses a list over 64 MiB, an over-long
 * objectId (> 1,024 UTF-8 bytes), a sixth text, a repeated objectId, and a bad
 * digest before any write while keeping the Hub serving. A single `evidence`
 * with a longer objectId is still taken, as before. */
export async function assertHubWriterMultiEvidence(
  target: HubWriterTarget,
): Promise<RecoveryFence> {
  const five = makeBatch(`${target.prefix}-hub5`, 5);
  let fence = target.expectedFence;
  {
    const session = await openWriter(target, target.log, fence);
    try {
      fence = session.connection.fence;
      expect(
        await writeEvent(session.writer, `${target.prefix}-ok5`, five),
      ).toEqual({ ok: true, changed: true });
      for (const item of five) {
        expect(
          accepted(
            await target.log.readEvidence(fence, {
              objectId: item.objectId,
              revision: item.revision,
            }),
          ),
        ).toEqual(item);
        expect(
          accepted(
            await readVerifiedEvidence(
              session.connection.read,
              target.log,
              fence,
              session.writer.serving,
              {
                objectId: item.objectId,
                revision: item.revision,
                digest: item.digest,
              },
            ),
          ),
        ).toEqual(item.bytes);
      }

      // Exact boundary: 1,024 incompressible random ASCII bytes succeeds on both engines.
      const maxIdItem = makeText(
        randomLikeAscii(MAX_EVIDENCE_OBJECT_ID_BYTES),
        "exact-1024-byte-id",
      );
      expect(
        await writeEvent(session.writer, `${target.prefix}-id1024`, [
          maxIdItem,
        ]),
      ).toEqual({ ok: true, changed: true });
      expect(
        accepted(
          await target.log.readEvidence(fence, {
            objectId: maxIdItem.objectId,
            revision: 1,
          }),
        ),
      ).toEqual(maxIdItem);

      // The bounds are the list's alone: today's single form keeps a longer name.
      const longSingle = makeText(randomLikeAscii(1_500), "single-long-id");
      expect(
        await writeEvent(
          session.writer,
          `${target.prefix}-single1500`,
          undefined,
          { evidence: () => longSingle },
        ),
      ).toEqual({ ok: true, changed: true });
      expect(
        accepted(
          await target.log.readEvidence(fence, {
            objectId: longSingle.objectId,
            revision: 1,
          }),
        ),
      ).toEqual(longSingle);

      // Too long names (ASCII 1025, 3-byte UTF-8 1026 bytes / 342 chars, 9000 random).
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-id1025`,
        [
          makeText(
            "a".repeat(MAX_EVIDENCE_OBJECT_ID_BYTES + 1),
            "too-long-ascii",
          ),
        ],
        "invalid recovery evidence list: invalid-input",
      );
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-idutf8`,
        [makeText("\u20ac".repeat(342), "too-long-utf8-1026-bytes")],
        "invalid recovery evidence list: invalid-input",
      );
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-id9000`,
        [makeText(randomLikeAscii(9_000), "too-long-9000-random")],
        "invalid recovery evidence list: invalid-input",
      );

      // Default cross-engine size cap (> 64 MiB): refused politely on both SQLite and PG.
      const share = Math.floor(MAX_ENTRY_EVIDENCE_BYTES / 5) + 1;
      const chunk = new Uint8Array(share);
      const chunkDigest = digestBytes(chunk);
      const over64MiB: RecoveryEvidence[] = Array.from(
        { length: 5 },
        (_, i) => ({
          objectId: `${target.prefix}-big64:q${i + 1}`,
          revision: 1,
          digest: chunkDigest,
          bytes: chunk,
        }),
      );
      expect(validateEvidenceListItems(over64MiB)).toBe("tail-limit-exceeded");
      const last = chunk.subarray(0, MAX_ENTRY_EVIDENCE_BYTES - 4 * share);
      expect(
        validateEvidenceListItems([
          ...over64MiB.slice(0, 4),
          {
            ...itemAt(over64MiB, 4),
            digest: digestBytes(last),
            bytes: last,
          },
        ]),
      ).toBeUndefined();
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-over64`,
        over64MiB,
        "invalid recovery evidence list: tail-limit-exceeded",
      );

      // Sixth, repeated, and bad digest through the Hub writer.
      const six = makeBatch(`${target.prefix}-six`, 6);
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-six`,
        six,
        "invalid recovery evidence list: invalid-input",
      );
      const first = itemAt(five, 0);
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-dup`,
        [first, first],
        "invalid recovery evidence list: invalid-input",
      );
      await expectPoliteRefusal(
        session.writer,
        session.fails,
        target,
        `${target.prefix}-baddig`,
        [{ ...first, bytes: new TextEncoder().encode("tampered") }],
        "invalid recovery evidence list: payload-digest-mismatch",
      );

      // Hub goes on after every polite refusal.
      const after = makeBatch(`${target.prefix}-after1`, 2);
      expect(
        await writeEvent(session.writer, `${target.prefix}-after1`, after),
      ).toEqual({ ok: true, changed: true });
      expect(session.fails).toEqual([]);
    } finally {
      await session.close();
    }
  }

  return fence;
}

/** Builds a raw SQL insert for a tampered entry at seq 1 in a fresh SQLite log. */
export function tamperedEntrySql(
  opId: string,
  badTransition: string,
  instanceId = "hub",
): string {
  const plDigest = digestBytes(emptyPayload());
  const badDigest = entryDigest({
    instanceId,
    partition: "work",
    coordinatorFenceToken: 1,
    seq: 1,
    expectedPrevSeq: 0,
    expectedPrevDigest: EMPTY_RECOVERY_CHECKPOINT.digest,
    version: 1,
    opId,
    retryKey: null,
    payloadDigest: plDigest,
    decidedTransition: badTransition,
  });
  const escaped = badTransition.replaceAll("'", "''");
  return `INSERT INTO recovery_payload VALUES ('${instanceId}','${plDigest}',X'5b5d');
INSERT INTO recovery_entry VALUES ('${instanceId}','work',1,1,0,'${EMPTY_RECOVERY_CHECKPOINT.digest}','${badDigest}',1,'${opId}',NULL,'${plDigest}','${escaped}');
UPDATE anchor_head SET seq=1,digest='${badDigest}' WHERE instance_id='${instanceId}' AND p='work';`;
}

/** Proves `decodeDecision` in `recover.ts` refuses an unknown transition kind
 * (`sqlite-redo-v3`) and a non-canonical `sqlite-redo-v2` object (extra field). */
export async function assertTamperedDecisionsRefused(
  dir: string,
  first: RecoveryEvidence,
) {
  const cases: readonly [string, string][] = [
    [
      "unknown-kind-v3",
      v2Transition(1, null, [first]).replace(
        "sqlite-redo-v2",
        "sqlite-redo-v3",
      ),
    ],
    [
      "noncanonical-v2-extra-field",
      JSON.stringify({
        evidence: [
          { digest: first.digest, objectId: first.objectId, revision: 1 },
        ],
        kind: "sqlite-redo-v2",
        opId: null,
        serial: 1,
        zz: 1,
      }),
    ],
  ];
  for (const [label, badTransition] of cases) {
    const subDir = join(dir, `dec-${label}`);
    mkdirSync(subDir, { mode: 0o700 });
    const sub = hubFiles(subDir);
    provision(sub.storage);
    const subId = sub.storage.instance.instanceId;
    createSqliteRecoveryLog(sub.anchor, subId, [...PARTITIONS]);
    damageLog(
      sub.anchor,
      tamperedEntrySql(`op-${label}`, badTransition, subId),
      true,
    );
    using subLog = openSqliteRecoveryLog(sub.anchor);
    using subCoord = openSqliteRecoveryCoordinator(sub.anchor);
    const res = await recoverHubStorage(sub.storage, {
      log: subLog,
      coordinator: subCoord,
      expectedFence: {
        instanceId: subId,
        coordinatorFenceToken: 1,
        recoveryEpoch: 0,
      },
      reason: "reconcile",
    });
    expect({ label, ok: res.ok, code: res.ok ? undefined : res.code }).toEqual({
      label,
      ok: false,
      code: "invalid-anchor-evidence",
    });
  }
}
