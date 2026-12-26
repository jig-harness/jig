// Scope: the start of a Hub whose PostgreSQL log is ten times longer than the
// length taken for cutover.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openPostgresRecoveryLog } from "../../../packages/hub/src/recovery-log/postgres.ts";
import { instance } from "../../design/hub-storage-fixture.ts";
import { hub } from "./hub-start-fixture.ts";
import { fillLog, postgresAddress } from "./postgres-fixture.ts";

const { instanceId } = instance;

test.skipIf(!postgresAddress)(
  "a start verifies a log of 400,000 entries over a 10 ms round trip",
  async () => {
    // The audit that found the limit measured one partition of 40,000 entries
    // of 1.2 KB, three times what a start could read at this round trip. That
    // is the length taken for cutover, and this log is ten times longer.
    const length = 400_000;
    await using world = await hub();
    const head = await fillLog(world.log.owner, instanceId, length);
    {
      using db = new Database(world.local.config.databasePath);
      db.query(
        "UPDATE partition_head SET applied_seq=?,op_id=?,entry_digest=? WHERE p='work'",
      ).run(head.seq, head.opId, head.digest);
      db.query(
        "INSERT INTO recovery_position (singleton,fence,epoch,serial,op_id) VALUES (1,1,0,?,?)",
      ).run(head.seq, head.opId);
    }
    const { port } = world.log.relay(5);
    const began = performance.now();
    await using started = await world.start(port);
    const took = Math.round(performance.now() - began);
    console.log(`start on ${length} entries: ${took} ms`);
    expect(started.authority.anchorHeads.get("work")).toEqual({
      seq: head.seq,
      digest: head.digest,
    });
    expect(await started.authority.ready()).toBe(true);
    expect(await world.failures()).toEqual([]);

    // The limit holds for each statement, so it does not shrink as the log
    // grows: a fifth of the default is enough at this length.
    const tight = world.log.use(
      openPostgresRecoveryLog(world.log.login("writer", port), {
        timeoutMs: 1_000,
      }),
    );
    const read = await tight.readTail({
      ...started.authority.fence,
      partition: "work",
      localHead: head,
    });
    expect(read).toEqual({
      ok: true,
      value: { head: { seq: head.seq, digest: head.digest }, entries: [] },
    });

    // Far behind the first page, a changed payload is still found.
    await world.log.tamper();
    await world.log
      .owner`UPDATE public.recovery_payload SET bytes = '\\x00' WHERE digest =
      (SELECT payload_digest FROM public.recovery_entry WHERE p = 'work' AND seq = 271828)`;
    expect(
      await tight.readTail({
        ...started.authority.fence,
        partition: "work",
        localHead: head,
      }),
    ).toEqual({ ok: false, code: "payload-digest-mismatch", seq: 271_828 });
  },
  240_000,
);
