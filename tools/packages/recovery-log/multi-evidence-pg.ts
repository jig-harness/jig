// Scope: PostgreSQL 18 acceptance suites for recovery-log entries carrying up to
// five independently erasable texts (`sqlite-redo-v2`): one for the primary, and
// one that also reads the synchronous standby and takes it away.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryCoordinatorPort,
  type HostedRecoveryLog,
  type RecoveryEvidence,
  type RecoveryFence,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../../packages/hub/src/recovery-log/postgres.ts";
import { databaseOf } from "../../../packages/hub/src/storage/database.ts";
import { provisionPostgres } from "../../../packages/hub/src/storage/postgres/connection.ts";
import { postgresDatabase } from "../../../packages/hub/src/storage/postgres/database.ts";
import {
  openPostgresStore,
  recoverPostgresStorage,
} from "../../../packages/hub/src/storage/postgres/recovery-store.ts";
import { provision } from "../../../packages/hub/src/storage/program.ts";
import { transferDatabase } from "../../../packages/hub/src/storage/transfer.ts";
import { grant, instance } from "../../design/hub-storage-fixture.ts";
import { hubFiles } from "../hub-restore-fixture.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { disposableDatabase } from "../postgres-test-database.ts";
import {
  accepted,
  appendInput,
  emptyPayload,
  eventPayload,
  itemAt,
  lastEntryOf,
  makeBatch,
  makeText,
  PARTITIONS,
  readSerial,
  refusalCases,
  runKillRounds,
  type StoredState,
  v1Transition,
  v2Transition,
} from "./multi-evidence-fixture.ts";
import { assertHubWriterMultiEvidence } from "./multi-evidence-hub.ts";
import { recoveryDatabase } from "./postgres-fixture.ts";

const hubInstance = instance.instanceId;
const workGrant = { ...grant, subject: "one", destinations: ["work"] };

type RecoveryDb = Awaited<ReturnType<typeof recoveryDatabase>>;

async function countRows(rec: RecoveryDb) {
  const rows = await rec.owner<{ e: string; p: string; ev: string }[]>`
    SELECT
      (SELECT count(*) FROM public.recovery_entry) AS e,
      (SELECT count(*) FROM public.recovery_payload) AS p,
      (SELECT count(*) FROM public.recovery_evidence) AS ev
  `;
  return rows[0];
}

async function assertPostgresRefusals(
  rec: RecoveryDb,
  log: HostedRecoveryLog,
  smallLog: HostedRecoveryLog,
  fence: RecoveryFence,
) {
  for (const [label, req, code] of refusalCases(fence, "pg")) {
    expect({ label, result: await log.append(req) }).toEqual({
      label,
      result: { ok: false, code },
    });
  }
  const big = Array.from({ length: 5 }, (_, i) =>
    makeText(`pgbig:q${i + 1}`, "z".repeat(300)),
  );
  expect(
    await smallLog.append(
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        "pg-big",
        v2Transition(1, null, big),
        emptyPayload(),
        { evidenceList: big },
      ),
    ),
  ).toEqual({ ok: false, code: "tail-limit-exceeded" });
  expect(await countRows(rec)).toEqual({ e: "0", p: "0", ev: "0" });

  const purgedBatch = makeBatch("pg-purge-mid", 5);
  expect(
    await log.purgeEvidence(fence, {
      objectId: itemAt(purgedBatch, 3).objectId,
      throughRevision: 1,
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(
    await log.append(
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        "pg-mid-fail",
        v2Transition(1, null, purgedBatch),
        emptyPayload(),
        { evidenceList: purgedBatch },
      ),
    ),
  ).toEqual({ ok: false, code: "evidence-purged" });
  const afterMidFail = await countRows(rec);
  expect(afterMidFail?.e).toBe("0");
  expect(afterMidFail?.ev).toBe("0");

  // Even without standby interruption, a refusal in recovery_append rolls back all 5 evidence rows.
  const wrongPrevBatch = makeBatch("pg-prev-mismatch", 5);
  expect(
    await log.append(
      appendInput(
        fence,
        { seq: 99, digest: EMPTY_RECOVERY_CHECKPOINT.digest },
        "pg-prev-fail",
        v2Transition(1, null, wrongPrevBatch),
        emptyPayload(),
        { evidenceList: wrongPrevBatch },
      ),
    ),
  ).toEqual({ ok: false, code: "checkpoint-mismatch" });
  expect((await countRows(rec))?.ev).toBe("0");
}

async function assertStandbyReplicated(
  rec: RecoveryDb,
  writerUrl: URL,
  standbyAddress: string,
  five: readonly RecoveryEvidence[],
  head: RecoveryCheckpoint,
) {
  const standbyUrl = new URL(standbyAddress);
  standbyUrl.pathname = writerUrl.pathname;
  const standby = new SQL(standbyUrl, { max: 1 });
  try {
    const [pos] = await rec.owner<
      { lsn: string }[]
    >`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
    if (!pos) throw new HubFixtureError("missing primary WAL position");
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const [r] = await standby<
        { ok: boolean }[]
      >`SELECT pg_last_wal_replay_lsn() >= ${pos.lsn}::pg_lsn AS ok`;
      if (r?.ok) break;
      await Bun.sleep(25);
    }
    const sbRows = await standby<{ object_id: string }[]>`
      SELECT object_id FROM public.recovery_evidence
      WHERE instance_id = ${hubInstance} AND object_id LIKE 'pg-sb:%'
      ORDER BY object_id COLLATE "C"
    `;
    expect(sbRows.map((r) => r.object_id)).toEqual(five.map((e) => e.objectId));
    const sbHead = await standby<{ seq: string; digest: string }[]>`
      SELECT head.seq, head.digest FROM public.anchor_head AS head
      JOIN public.recovery_entry AS entry
        ON entry.instance_id = head.instance_id AND entry.p = head.p
        AND entry.seq = head.seq AND entry.entry_digest = head.digest
      WHERE head.instance_id = ${hubInstance} AND head.p = 'work'
    `;
    expect(sbHead.map((r) => ({ ...r, seq: Number(r.seq) }))).toEqual([head]);
  } finally {
    await standby.close();
  }
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
}

async function assertStandbyAwayRollsBack(
  rec: RecoveryDb,
  log: HostedRecoveryLog,
  writerUrl: URL,
  fence: RecoveryFence,
) {
  const standbyAway = makeBatch("pg-sbaway", 5);
  const shortLog = rec.use(
    openPostgresRecoveryLog(writerUrl, { timeoutMs: 1_000 }),
  );
  const [curSb] = await rec.owner<
    { synchronous_standby_names: string }[]
  >`SHOW synchronous_standby_names`;
  const [quotedSb] = await rec.owner<
    { q: string }[]
  >`SELECT quote_literal(${curSb?.synchronous_standby_names ?? ""}::text) AS q`;
  if (!quotedSb) {
    throw new HubFixtureError("could not quote synchronous_standby_names");
  }
  try {
    await rec.owner.unsafe(
      "ALTER SYSTEM SET synchronous_standby_names TO 'jig_missing_standby_5703'",
    );
    await rec.owner`SELECT pg_reload_conf()`;
    await waitUntil(async () => {
      const [r] = await rec.owner<
        { ok: boolean }[]
      >`SELECT current_setting('synchronous_standby_names') = 'jig_missing_standby_5703' AS ok`;
      return r?.ok === true;
    });
    const curHead = accepted(
      await log.readTail({
        ...fence,
        partition: "work",
        localHead: EMPTY_RECOVERY_CHECKPOINT,
      }),
    );
    const lastW = lastEntryOf(curHead.entries);
    const nextSerial = readSerial(lastW.decidedTransition) + 1;
    expect(
      await shortLog.append(
        appendInput(
          fence,
          curHead.head,
          randomUUID(),
          v2Transition(nextSerial, lastW.opId, standbyAway),
          emptyPayload(),
          { evidenceList: standbyAway },
        ),
      ),
    ).toEqual({ ok: false, code: "unavailable" });
    const [sbCount] = await rec.owner<{ n: string }[]>`
      SELECT count(*) AS n FROM public.recovery_evidence
      WHERE instance_id = ${hubInstance} AND object_id LIKE 'pg-sbaway:%'
    `;
    expect(Number(sbCount?.n ?? 0)).toBe(0);
  } finally {
    await rec.owner.unsafe(
      `ALTER SYSTEM SET synchronous_standby_names TO ${quotedSb.q}`,
    );
    await rec.owner`SELECT pg_reload_conf()`;
    await waitUntil(async () => {
      const [r] = await rec.owner<
        { ok: boolean }[]
      >`SELECT EXISTS (SELECT 1 FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')) AS ok`;
      return r?.ok === true;
    });
  }
}

async function assertDamageIsolation(
  rec: RecoveryDb,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  five: readonly RecoveryEvidence[],
) {
  const damaged = itemAt(five, 1);
  await rec.owner`
    UPDATE public.recovery_evidence SET bytes = '\\xdeadbeef'::bytea
    WHERE instance_id = ${hubInstance} AND object_id = ${damaged.objectId}
  `;
  expect(
    (
      await log.readTail({
        ...fence,
        partition: "work",
        localHead: EMPTY_RECOVERY_CHECKPOINT,
      })
    ).ok,
  ).toBe(true);
  expect(
    await log.readEvidence(fence, { objectId: damaged.objectId, revision: 1 }),
  ).toEqual({ ok: false, code: "payload-digest-mismatch" });
  for (const idx of [0, 3, 4] as const) {
    const keep = itemAt(five, idx);
    expect(
      accepted(
        await log.readEvidence(fence, { objectId: keep.objectId, revision: 1 }),
      ),
    ).toEqual(keep);
  }
}

async function assertPostgresRestoreAndTransfer(
  log: HostedRecoveryLog,
  coord: RecoveryCoordinatorPort,
  postgresAddress: string,
  initialFence: RecoveryFence,
  five: readonly RecoveryEvidence[],
  dir: string,
): Promise<RecoveryFence> {
  let fence = initialFence;
  await using pgHubDb = await disposableDatabase(
    postgresAddress,
    "storage",
    [],
    "C",
  );
  await provisionPostgres({
    instance,
    url: pgHubDb.url.toString(),
    timeoutMs: 5_000,
  });
  const hub1 = accepted(
    await recoverPostgresStorage(
      { instance, url: pgHubDb.url.toString(), timeoutMs: 5_000 },
      { log, coordinator: coord, expectedFence: fence, reason: "reconcile" },
    ),
  );
  fence = hub1.fence;
  expect((await hub1.recordDirectoryGrant(workGrant)).ok).toBe(true);
  await hub1.stop();
  hub1[Symbol.dispose]();

  await using olderPgHubDb = await disposableDatabase(
    postgresAddress,
    "storage",
    [],
    "C",
  );
  await provisionPostgres({
    instance,
    url: olderPgHubDb.url.toString(),
    timeoutMs: 5_000,
  });

  const dirTail = accepted(
    await log.readTail({
      ...fence,
      partition: "directory",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    }),
  );
  const lastDir = lastEntryOf(dirTail.entries);
  let serial = readSerial(lastDir.decidedTransition);
  let prevOp = lastDir.opId;
  let workHead = EMPTY_RECOVERY_CHECKPOINT;

  const clonedFive = five.map((e) => ({
    ...e,
    bytes: new Uint8Array(e.bytes),
  }));
  serial += 1;
  const op5 = randomUUID();
  const pending5 = log.append(
    appendInput(
      fence,
      workHead,
      op5,
      v2Transition(serial, prevOp, five),
      eventPayload("pg-batch-5"),
      { evidenceList: clonedFive },
    ),
  );
  for (const e of clonedFive) e.bytes.fill(0);
  workHead = accepted(await pending5);
  prevOp = op5;

  const single = makeText("effect:pg-mid", "pg-old-single");
  serial += 1;
  const opMid = randomUUID();
  workHead = accepted(
    await log.append(
      appendInput(
        fence,
        workHead,
        opMid,
        v1Transition(serial, prevOp),
        eventPayload("pg-old-mid"),
        { evidence: single },
      ),
    ),
  );
  prevOp = opMid;

  const two = makeBatch("pg2", 2);
  serial += 1;
  workHead = accepted(
    await log.append(
      appendInput(
        fence,
        workHead,
        randomUUID(),
        v2Transition(serial, prevOp, two),
        eventPayload("pg-batch-2"),
        { evidenceList: two },
      ),
    ),
  );

  const erased = itemAt(five, 2);
  expect(
    await log.purgeEvidence(fence, {
      objectId: erased.objectId,
      throughRevision: 1,
    }),
  ).toEqual({ ok: true, value: undefined });

  const restored = accepted(
    await recoverPostgresStorage(
      { instance, url: olderPgHubDb.url.toString(), timeoutMs: 5_000 },
      { log, coordinator: coord, expectedFence: fence, reason: "restore" },
    ),
  );
  fence = restored.fence;
  expect(
    accepted(
      await log.readEvidence(fence, { objectId: erased.objectId, revision: 1 }),
    ),
  ).toBeUndefined();
  for (const keep of [
    itemAt(five, 0),
    itemAt(five, 1),
    itemAt(five, 3),
    itemAt(five, 4),
    single,
    ...two,
  ]) {
    expect(
      accepted(
        await log.readEvidence(fence, { objectId: keep.objectId, revision: 1 }),
      ),
    ).toEqual(keep);
  }
  await restored.stop();
  restored[Symbol.dispose]();

  const { storage: sqStorage } = hubFiles(dir);
  const sqWithInstance = { ...sqStorage, instance };
  provision(sqWithInstance);
  await transferDatabase(
    postgresDatabase({ ...sqWithInstance, url: olderPgHubDb.url.toString() }),
    databaseOf(sqWithInstance),
  );
  using movedSq = new Database(sqWithInstance.databasePath, { readonly: true });
  expect(
    movedSq
      .query<{ through_rev: number }, [string]>(
        "SELECT through_rev FROM applied_purge WHERE object_id=?",
      )
      .get(erased.objectId)?.through_rev,
  ).toBe(1);
  expect(
    movedSq
      .query<{ entity: string }, []>(
        "SELECT entity FROM event_record WHERE family='topic-event' ORDER BY entity",
      )
      .all()
      .map((r) => r.entity),
  ).toEqual(["pg-batch-2", "pg-batch-5", "pg-old-mid"]);
  return fence;
}

/** The five texts, their entry and its head reach the standby together, and with
 * the standby away the primary keeps none of them. */
export async function runPostgresStandbySuite(standbyAddress: string) {
  await using rec = await recoveryDatabase(hubInstance, [...PARTITIONS]);
  const writerUrl = rec.login("writer");
  const log = rec.use(openPostgresRecoveryLog(writerUrl));
  const fence: RecoveryFence = {
    instanceId: hubInstance,
    coordinatorFenceToken: 1,
    recoveryEpoch: 0,
  };
  const five = makeBatch("pg-sb", 5);
  const head = accepted(
    await log.append(
      appendInput(
        fence,
        EMPTY_RECOVERY_CHECKPOINT,
        randomUUID(),
        v2Transition(1, null, five),
        emptyPayload(),
        { evidenceList: five },
      ),
    ),
  );
  await assertStandbyReplicated(rec, writerUrl, standbyAddress, five, head);
  await assertStandbyAwayRollsBack(rec, log, writerUrl, fence);
}

/** What the primary holds, in one snapshot: a killed writer's last commit may
 * still be on its way. */
function storedPostgresState(rec: RecoveryDb): Promise<StoredState> {
  return rec.owner.begin("isolation level repeatable read", async (query) => {
    const [head] = await query<{ seq: string; digest: string }[]>`
      SELECT seq, digest FROM public.anchor_head
      WHERE instance_id = ${hubInstance} AND p = 'work'
    `;
    if (!head) throw new HubFixtureError("no work head on the primary");
    const entries = await query<
      {
        seq: string;
        digest: string;
        opId: string;
        decidedTransition: string;
      }[]
    >`
      SELECT seq, entry_digest AS digest, op_id AS "opId", decided_transition AS "decidedTransition"
      FROM public.recovery_entry
      WHERE instance_id = ${hubInstance} AND p = 'work' ORDER BY recovery_entry.seq
    `;
    const texts = await query<{ objectId: string; bytes: Uint8Array }[]>`
      SELECT object_id AS "objectId", bytes FROM public.recovery_evidence
      WHERE instance_id = ${hubInstance}
    `;
    return {
      store: "primary",
      head: { ...head, seq: Number(head.seq) },
      entries: entries.map((row) => ({ ...row, seq: Number(row.seq) })),
      texts,
    };
  });
}

/** On databases of its own that end with it: each log and coordinator is a pool
 * of up to 10 sessions, and the test server has 100 for all files at once. */
async function assertHubWriterOnPostgres(postgresAddress: string) {
  // Hub coordinatorWriter hand-over (`evidenceList` in recovered.ts) + polite refusals on PG 18.
  await using hubWriterRec = await recoveryDatabase(hubInstance, [
    ...PARTITIONS,
  ]);
  const hwWriterUrl = hubWriterRec.login("writer");
  const hwOperatorUrl = hubWriterRec.login("operator");
  const hwLog = hubWriterRec.use(openPostgresRecoveryLog(hwWriterUrl));
  const hwCoord = hubWriterRec.use(
    openPostgresRecoveryCoordinator(hwOperatorUrl),
  );
  await using hwHubDb = await disposableDatabase(
    postgresAddress,
    "storage",
    [],
    "C",
  );
  const hwPgConfig = {
    instance,
    url: hwHubDb.url.toString(),
    timeoutMs: 5_000,
  };
  await provisionPostgres(hwPgConfig);
  const hwFence = await assertHubWriterMultiEvidence({
    prefix: "pg",
    config: { instance },
    openStore: openPostgresStore(hwPgConfig),
    log: hwLog,
    coordinator: hwCoord,
    expectedFence: {
      instanceId: hubInstance,
      coordinatorFenceToken: 1,
      recoveryEpoch: 0,
    },
    countLogRows: async () => {
      const r = await countRows(hubWriterRec);
      return {
        e: Number(r?.e ?? 0),
        p: Number(r?.p ?? 0),
        ev: Number(r?.ev ?? 0),
      };
    },
    countEvents: async (entity) => {
      const rows = await hwHubDb.owner<{ n: string }[]>`
        SELECT count(*) AS n FROM event_record
        WHERE family = 'topic-event' AND entity = ${entity}
      `;
      return Number(rows[0]?.n ?? 0);
    },
  });
  // A caller that reuses its buffers after `append` cannot change what is stored.
  const hwTail = accepted(
    await hwLog.readTail({
      ...hwFence,
      partition: "work",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    }),
  );
  const hwLast = lastEntryOf(hwTail.entries);
  const cloneItem = makeText("pg-clone:q1", "original-before-mutation");
  const originalCopy = new Uint8Array(cloneItem.bytes);
  const clonePayload = emptyPayload();
  const cloneAppend = hwLog.append(
    appendInput(
      hwFence,
      hwTail.head,
      "pg-clone-op",
      v2Transition(readSerial(hwLast.decidedTransition) + 1, hwLast.opId, [
        cloneItem,
      ]),
      clonePayload,
      { evidenceList: [cloneItem] },
    ),
  );
  cloneItem.bytes[0] = (cloneItem.bytes[0] ?? 0) ^ 0xff;
  clonePayload[0] = (clonePayload[0] ?? 0) ^ 0xff;
  accepted(await cloneAppend);
  expect(
    accepted(
      await hwLog.readEvidence(hwFence, {
        objectId: cloneItem.objectId,
        revision: 1,
      }),
    )?.bytes,
  ).toEqual(originalCopy);
}

export async function runPostgresMultiEvidenceSuite(postgresAddress: string) {
  await assertHubWriterOnPostgres(postgresAddress);

  await using rec = await recoveryDatabase(hubInstance, [...PARTITIONS]);
  const writerUrl = rec.login("writer");
  const operatorUrl = rec.login("operator");
  const log = rec.use(openPostgresRecoveryLog(writerUrl));
  const coord = rec.use(openPostgresRecoveryCoordinator(operatorUrl));
  let fence: RecoveryFence = {
    instanceId: hubInstance,
    coordinatorFenceToken: 1,
    recoveryEpoch: 0,
  };

  const smallLog = openPostgresRecoveryLog(writerUrl, { maxTailBytes: 1024 });
  try {
    await assertPostgresRefusals(rec, log, smallLog, fence);
  } finally {
    await smallLog.close();
  }

  const five = makeBatch("pg1", 5);
  const dir = mkdtempSync(join(tmpdir(), "jig-multi-ev-pg-"));
  try {
    fence = await assertPostgresRestoreAndTransfer(
      log,
      coord,
      postgresAddress,
      fence,
      five,
      dir,
    );
    await assertDamageIsolation(rec, log, fence, five);

    const relay = rec.relay(15);
    const relayUrl = rec.login("writer", relay.port);
    await runKillRounds(
      "postgres",
      relayUrl.toString(),
      undefined,
      async () => [await storedPostgresState(rec)],
      async () => {
        const cur = accepted(await coord.readCoordinator(hubInstance));
        const tail = accepted(
          await log.readTail({
            ...cur,
            partition: "work",
            localHead: EMPTY_RECOVERY_CHECKPOINT,
          }),
        );
        return {
          head: tail.head,
          opId: tail.entries.at(-1)?.opId ?? null,
          fence: cur,
        };
      },
      5,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
