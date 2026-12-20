import { expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instance } from "../../design/hub-storage-fixture.ts";
import { partitionCases } from "../../design/hub-storage-partition-cases.ts";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../../packages/hub/src/recovery-log/postgres.ts";
import { decision, initialFence } from "./fixture.ts";

const address = process.env.JIG_RECOVERY_POSTGRES_TEST_URL;
const standbyAddress = process.env.JIG_RECOVERY_POSTGRES_STANDBY_TEST_URL;
const sqlFiles = [
  "../../../design/hub-storage/anchor.sql",
  "../../../packages/hub/src/recovery-log/payload.sql",
  "../../../packages/hub/src/recovery-log/postgres.sql",
];

function disposable() {
  const url = new URL(address ?? "");
  if (url.hostname !== "127.0.0.1" || url.pathname !== "/jig_recovery_test")
    throw new Error(
      "The integration test requires a disposable local jig_recovery_test database",
    );
  return url;
}

test.skipIf(!address)(
  "replays acknowledged PostgreSQL writes and fences an unknown outcome",
  async () => {
    const url = disposable();
    if (!standbyAddress) {
      throw new Error(
        "Set JIG_RECOVERY_POSTGRES_STANDBY_TEST_URL to verify replay",
      );
    }
    const standbyUrl = new URL(standbyAddress);
    if (
      standbyUrl.hostname !== "127.0.0.1" ||
      standbyUrl.pathname !== "/jig_recovery_test" ||
      standbyUrl.port === url.port
    ) {
      throw new Error(
        "Provide a distinct local standby URL for jig_recovery_test",
      );
    }
    const owner = new SQL(url, { max: 1 });
    const roleUrl = (role: string) => {
      const login = new URL(url);
      login.username = role;
      login.password = "";
      return login;
    };
    const writerUrl = roleUrl("hub_writer");
    const writer = openPostgresRecoveryLog(writerUrl);
    const operator = openPostgresRecoveryCoordinator(
      roleUrl("recovery_operator"),
    );
    const events: string[] = [];
    const shortWriter = openPostgresRecoveryLog(writerUrl, {
      timeoutMs: 1_000,
      onDiagnostic: ({ kind }) => events.push(kind),
    });
    const writerDb = new SQL(writerUrl);
    const standby = new SQL(standbyUrl, { max: 1 });
    try {
      await install(owner);
      await owner`INSERT INTO public.coordinator VALUES ('hub', 1, 0)`;
      await owner`INSERT INTO public.anchor_head VALUES ('hub', 'work', 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`;

      const { payload, ...fixture } = decision("first");
      const input = { ...fixture, payload: new Uint8Array(payload) };
      const evidenceBytes = new TextEncoder().encode("private effect evidence");
      const evidenceKey = { objectId: "effect:sample", revision: 1 };
      const evidence = {
        ...evidenceKey,
        digest: digestBytes(evidenceBytes),
        bytes: evidenceBytes,
      };
      const callerInput = {
        ...input,
        payload: new Uint8Array(input.payload),
        evidence: { ...evidence, bytes: new Uint8Array(evidenceBytes) },
      };
      const pendingAppend = writer.append(callerInput);
      callerInput.opId = "changed";
      callerInput.payload.fill(0);
      callerInput.evidence.bytes.fill(0);
      const first = await pendingAppend;
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.code);
      const tailRequest = {
        ...initialFence,
        partition: "work",
        localHead: EMPTY_RECOVERY_CHECKPOINT,
      };
      const callerTail = {
        ...tailRequest,
        localHead: { ...tailRequest.localHead },
      };
      const pendingTail = writer.readTail(callerTail);
      callerTail.localHead.seq = 100;
      const { recoveryEpoch: _epoch, ...entry } = input;
      expect(await pendingTail).toEqual({
        ok: true,
        value: { head: first.value, entries: [{ ...entry, ...first.value }] },
      });
      expect(await writer.readPartitions(initialFence)).toEqual({
        ok: true,
        value: ["work"],
      });
      expect(
        await writer.withCurrentFence(initialFence, () => "signed"),
      ).toEqual({ ok: true, value: "signed" });
      expect(await writer.readEvidence(initialFence, evidenceKey)).toEqual({
        ok: true,
        value: evidence,
      });
      const purge = { objectId: evidenceKey.objectId, throughRevision: 1 };
      expect(await writer.purgeEvidence(initialFence, purge)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await writer.readPurgeMarkers(initialFence)).toEqual({
        ok: true,
        value: [purge],
      });
      expect(await writer.readEvidence(initialFence, evidenceKey)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await writer.append({ ...input, evidence })).toEqual({
        ok: false,
        code: "evidence-purged",
      });
      // Its place in the log is taken, so the entry is refused after the
      // evidence. Neither stays, and the refusal keeps its code.
      const unrecorded = { objectId: "effect:unrecorded", revision: 1 };
      expect(
        await writer.append({
          ...input,
          opId: "late",
          evidence: { ...evidence, ...unrecorded },
        }),
      ).toEqual({ ok: false, code: "checkpoint-mismatch" });
      expect(await writer.readEvidence(initialFence, unrecorded)).toEqual({
        ok: true,
        value: undefined,
      });
      await expect(
        writerDb`UPDATE public.coordinator SET recovery_epoch = 0`,
      ).rejects.toThrow();
      await expect(
        writerDb`SELECT public.recovery_advance_fence('hub', 1, 0, false)`,
      ).rejects.toThrow();
      expect(await operator.readRun("hub")).toEqual({
        ok: true,
        value: undefined,
      });
      expect(
        await writer.recordRun(
          { ...initialFence, coordinatorFenceToken: 2 },
          0,
        ),
      ).toEqual({ ok: false, code: "stale-fence" });
      for (const stoppedCommits of [null, 7]) {
        expect(await writer.recordRun(initialFence, stoppedCommits)).toEqual({
          ok: true,
          value: undefined,
        });
        expect(await operator.readRun("hub")).toEqual({
          ok: true,
          value: { coordinatorFenceToken: 1, stoppedCommits },
        });
      }
      await expect(
        writerDb`INSERT INTO public.anchor_head VALUES ('hub', 'host:direct', 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`,
      ).rejects.toThrow();

      // The routine itself refuses a head that only provisioning may create.
      for (const partition of ["directory", "host:", null])
        expect([
          ...(await writerDb`SELECT public.recovery_add_partition('hub', 1, 0, ${partition}) AS result`),
        ]).toEqual([{ result: "invalid-input" }]);

      const configured = await owner<
        { synchronous_standby_names: string }[]
      >`SHOW synchronous_standby_names`;
      const previous = configured[0]?.synchronous_standby_names ?? "";
      const [row] = await owner<
        { escaped: string }[]
      >`SELECT quote_literal(${previous}::text) AS escaped`;
      if (!row) throw new Error("Could not quote synchronous standby setting");
      try {
        await owner.unsafe(
          "ALTER SYSTEM SET synchronous_standby_names TO 'jig_missing_standby'",
        );
        await owner`SELECT pg_reload_conf()`;
        await waitFor(async () => {
          const [row] = await owner<{ ready: boolean }[]>`
          SELECT current_setting('synchronous_standby_names') = 'jig_missing_standby' AS ready
        `;
          return row?.ready === true;
        });
        const second = decision("second", first.value);
        expect(
          await shortWriter.append({
            ...second,
            payload: new Uint8Array(second.payload),
          }),
        ).toEqual({
          ok: false,
          code: "unavailable",
        });
        expect(events).toContain("deadline");
      } finally {
        await owner.unsafe(
          `ALTER SYSTEM SET synchronous_standby_names TO ${row.escaped}`,
        );
        await owner`SELECT pg_reload_conf()`;
        await waitFor(async () => {
          const [row] = await owner<{ ready: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')) AS ready
        `;
          return row?.ready === true;
        });
      }
      const callerFence = { ...initialFence };
      const pendingFence = operator.advanceFence(callerFence, "reconcile");
      callerFence.coordinatorFenceToken = 100;
      const advanced = await pendingFence;
      expect(advanced).toEqual({
        ok: true,
        value: { ...initialFence, coordinatorFenceToken: 2 },
      });
      expect(await writer.readTail(tailRequest)).toEqual({
        ok: false,
        code: "stale-fence",
      });
      let signedStale = false;
      expect(
        await writer.withCurrentFence(initialFence, () => {
          signedStale = true;
        }),
      ).toEqual({ ok: false, code: "stale-fence" });
      expect(signedStale).toBe(false);
      expect(
        await writer.readTail({
          ...tailRequest,
          coordinatorFenceToken: 2,
          localHead: first.value,
        }),
      ).toEqual({
        ok: true,
        value: { head: first.value, entries: [] },
      });
      let head = first.value;
      for (let seq = 2; seq <= 34; seq++) {
        const next = decision(`entry-${seq}`, head);
        const appended = await writer.append({
          ...next,
          coordinatorFenceToken: 2,
          payload: new Uint8Array(next.payload),
        });
        if (!appended.ok) throw new Error(appended.code);
        head = appended.value;
      }
      const activeTail = {
        ...tailRequest,
        coordinatorFenceToken: 2,
        localHead: first.value,
      };
      const replay = await writer.readTail(activeTail);
      if (!replay.ok) throw new Error(replay.code);
      expect(replay.value.head).toEqual(head);
      expect(replay.value.entries.map(({ seq }) => seq)).toEqual(
        Array.from({ length: 33 }, (_, index) => index + 2),
      );
      const smallReader = openPostgresRecoveryLog(writerUrl, {
        maxTailBytes: 512,
      });
      try {
        expect(await smallReader.readTail(activeTail)).toEqual({
          ok: false,
          code: "tail-limit-exceeded",
          seq: expect.any(Number),
        });
        expect(
          await smallReader.readTail({ ...activeTail, localHead: head }),
        ).toEqual({
          ok: true,
          value: { head, entries: [] },
        });
      } finally {
        await smallReader.close();
      }

      const [replica] = await standby<{ in_recovery: boolean }[]>`
        SELECT pg_is_in_recovery() AS in_recovery
      `;
      expect(replica?.in_recovery).toBe(true);
      const [position] = await owner<{ lsn: string }[]>`
        SELECT pg_current_wal_insert_lsn()::text AS lsn
      `;
      if (!position) throw new Error("Missing primary WAL position");
      await waitFor(async () => {
        const [row] = await standby<{ ready: boolean }[]>`
          SELECT pg_last_wal_replay_lsn() >= ${position.lsn}::pg_lsn AS ready
        `;
        return row?.ready === true;
      }, "standby replay");
      const entries = (db: SQL) => db`
        SELECT entry.*, payload.bytes
        FROM public.recovery_entry AS entry
        JOIN public.recovery_payload AS payload
          ON payload.instance_id = entry.instance_id AND payload.digest = entry.payload_digest
        WHERE entry.instance_id = 'hub' AND entry.p = 'work'
        ORDER BY entry.seq
      `;
      const primaryEntries = await entries(owner);
      expect(primaryEntries).toHaveLength(34);
      expect(await entries(standby)).toEqual(primaryEntries);

      await owner`UPDATE public.anchor_head SET digest = 'invalid' WHERE instance_id = 'hub'`;
      expect(await writer.readTail(activeTail)).toEqual({
        ok: false,
        code: "invalid-anchor-evidence",
      });
      await owner`UPDATE public.coordinator SET recovery_epoch = 9007199254740992 WHERE instance_id = 'hub'`;
      expect(await operator.readCoordinator("hub")).toEqual({
        ok: false,
        code: "invalid-anchor-evidence",
      });
      expect(await operator.readCoordinator("missing")).toEqual({
        ok: false,
        code: "unknown-head",
      });
    } finally {
      await Promise.all([
        writer.close(),
        operator.close(),
        shortWriter.close(),
        writerDb.close(),
        owner.close(),
        standby.close(),
      ]);
    }
  },
  30_000,
);

for (const [name, run] of Object.entries(partitionCases))
  test.skipIf(!address)(
    `PostgreSQL log: ${name}`,
    async () => {
      const url = disposable();
      const owner = new SQL(url, { max: 1 });
      const dir = mkdtempSync(join(tmpdir(), "jig-hub-partitions-pg-"));
      await install(owner);
      url.username = "hub_writer";
      const log = openPostgresRecoveryLog(url);
      url.username = "recovery_operator";
      const coordinator = openPostgresRecoveryCoordinator(url);
      const digest = EMPTY_RECOVERY_CHECKPOINT.digest;
      const insertHead = async (instanceId: string, partition: string) => {
        await owner`INSERT INTO public.coordinator VALUES (${instanceId}, 1, 0) ON CONFLICT DO NOTHING`;
        await owner`INSERT INTO public.anchor_head VALUES (${instanceId}, ${partition}, 0, ${digest})`;
      };
      try {
        await owner`TRUNCATE public.coordinator, public.purge_marker CASCADE`;
        for (const partition of ["directory", "work"])
          await insertHead(instance.instanceId, partition);
        await run(dir, { log, coordinator, insertHead });
      } finally {
        await Promise.all([log.close(), coordinator.close(), owner.close()]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

/** Apply the production schema and the documented grants once per run. */
let installation: Promise<void> | undefined;
function install(owner: SQL) {
  installation ??= (async () => {
    await owner`SET search_path TO public`;
    for (const file of sqlFiles)
      await owner
        .unsafe(await Bun.file(new URL(file, import.meta.url)).text())
        .simple();
    const readme = await Bun.file(
      new URL("../../../packages/hub/README.md", import.meta.url),
    ).text();
    const grants = readme.match(/```sql\n([\s\S]*?)\n```/)?.[1];
    if (!grants) throw new Error("The recovery anchor grants are missing");
    await owner
      .unsafe(
        "CREATE ROLE hub_writer LOGIN; CREATE ROLE recovery_operator LOGIN;",
      )
      .simple();
    await owner.unsafe(grants).simple();
  })();
  return installation;
}

async function waitFor(
  check: () => Promise<boolean>,
  operation = "synchronous replication configuration",
) {
  const deadline = performance.now() + 5_000;
  do {
    if (await check()) return;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${operation}`);
}
