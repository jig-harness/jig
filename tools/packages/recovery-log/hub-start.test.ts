import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSystemClock } from "../../../packages/hub/src/adapters/system-clock.ts";
import type { LogEntry } from "../../../packages/hub/src/core/log-record.ts";
import { createBoundedLogger } from "../../../packages/hub/src/core/logger.ts";
import { FAILURE_EVENT } from "../../../packages/hub/src/program/failure-fields.ts";
import { connectRecovery } from "../../../packages/hub/src/program/recovery.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../../packages/hub/src/recovery-log/postgres.ts";
import { recoverHubStorage } from "../../../packages/hub/src/storage/index.ts";
import {
  fixture,
  grant,
  instance,
  observation,
  trusted,
} from "../../design/hub-storage-fixture.ts";
import { offerToRunner } from "../../design/hub-storage-recovery-fixture.ts";
import {
  fillLog,
  postgresAddress,
  recoveryDatabase,
} from "./postgres-fixture.ts";

const { instanceId } = instance;

/** The program's own start, with its logger, over a Hub database and a
 * PostgreSQL log that hold the same partitions. */
async function hub() {
  const stack = new AsyncDisposableStack();
  try {
    const local = stack.use(fixture());
    const partitions = local.db
      .query<{ p: string }, []>("SELECT p FROM partition_head")
      .all();
    const log = stack.use(
      await recoveryDatabase(
        instanceId,
        partitions.map(({ p }) => p),
      ),
    );
    const lines: LogEntry[] = [];
    // The fixture's grants and leases live around this time.
    const clock = { ...createSystemClock(), wallMs: () => 220 };
    const logger = createBoundedLogger({
      clock,
      writer: {
        write: async (batch) => {
          lines.push(...batch);
        },
      },
      events: {
        "hub.recovery": { kind: { codes: ["deadline", "database-error"] } },
        "hub.recovery-failure": FAILURE_EVENT,
      },
    });
    const start = (port?: number, beforeFence?: () => Promise<void>) =>
      connectRecovery(
        {
          url: log.login("writer", port).href,
          readOperatorUrl: () => log.login("operator", port).href,
        },
        local.config,
        clock,
        logger,
        "reconcile",
        beforeFence ? { beforeFence } : {},
      );
    /** The pauses and stopped recoveries logged since the last call. */
    const failures = async () => {
      await logger.idle();
      return lines
        .splice(0)
        .filter(({ event }) => event === "hub.recovery-failure")
        .map(({ fields }) => fields);
    };
    return {
      local,
      log,
      start,
      failures,
      [Symbol.asyncDispose]: () => stack.disposeAsync(),
    };
  } catch (error) {
    await stack.disposeAsync();
    throw error;
  }
}

type Hub = Awaited<ReturnType<typeof hub>>;
type Started = Awaited<ReturnType<Hub["start"]>>;

const subject = (name: string) => ({ ...grant, subject: name, revision: 1 });

/** Several decisions in each of three partitions. */
async function decide({ authority }: Started) {
  await offerToRunner(authority, undefined, 100_000);
  for (const name of ["second", "third", "fourth"]) {
    expect(await authority.recordDirectoryGrant(subject(name))).toMatchObject({
      ok: true,
    });
    expect(
      await authority.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: { ...observation, itemId: name },
      }),
    ).toMatchObject({ ok: true });
  }
}

const kinds = {
  directory: "directory",
  work: "work",
  "tracker:tracker": "tracker",
} as const;

test.skipIf(!postgresAddress)(
  "a start refuses a log that lost or changed anything below its checkpoint",
  async () => {
    await using world = await hub();
    const { owner } = world.log;
    {
      await using started = await world.start();
      await decide(started);
    }
    await world.log.tamper();
    await owner`CREATE TABLE kept_entry AS SELECT * FROM public.recovery_entry`;
    await owner`CREATE TABLE kept_payload AS SELECT * FROM public.recovery_payload`;
    const silent: string[] = [];
    for (const [p, partition] of Object.entries(kinds)) {
      const [head] = await owner<{ seq: string }[]>`
        SELECT seq FROM public.anchor_head WHERE p = ${p}`;
      const last = Number(head?.seq);
      expect(last).toBeGreaterThanOrEqual(3);
      for (const [name, code, seq, damage] of [
        [
          "the first entry is lost",
          "history-gap",
          1,
          () =>
            owner`DELETE FROM public.recovery_entry WHERE p = ${p} AND seq = 1`,
        ],
        [
          "an entry between is lost",
          "history-gap",
          2,
          () =>
            owner`DELETE FROM public.recovery_entry WHERE p = ${p} AND seq = 2`,
        ],
        [
          "everything below is lost",
          "history-gap",
          1,
          () =>
            owner`DELETE FROM public.recovery_entry WHERE p = ${p} AND seq < ${last}`,
        ],
        [
          "an entry changed",
          "entry-digest-mismatch",
          1,
          () =>
            owner`UPDATE public.recovery_entry SET decided_transition = 'x' WHERE p = ${p} AND seq = 1`,
        ],
        [
          "a payload changed",
          "payload-digest-mismatch",
          1,
          () =>
            owner`UPDATE public.recovery_payload SET bytes = '\\x00' WHERE digest =
            (SELECT payload_digest FROM public.recovery_entry WHERE p = ${p} AND seq = 1)`,
        ],
        [
          "a payload is lost",
          "payload-missing",
          1,
          () =>
            owner`DELETE FROM public.recovery_payload WHERE digest =
            (SELECT payload_digest FROM public.recovery_entry WHERE p = ${p} AND seq = 1)`,
        ],
      ] as const) {
        await damage();
        const outcome = await world.start().then(
          async (started) => {
            await started[Symbol.asyncDispose]();
            return "started";
          },
          (error: { code?: string }) => error.code,
        );
        const logged = await world.failures();
        if (outcome === "started") silent.push(`${p}: ${name}`);
        else {
          expect(outcome).toBe("recovery-unsafe");
          expect({ name, logged }).toEqual({
            name,
            logged: [{ code, partition, seq }],
          });
        }
        await owner`DELETE FROM public.recovery_entry`;
        await owner`DELETE FROM public.recovery_payload`;
        await owner`INSERT INTO public.recovery_entry SELECT * FROM kept_entry`;
        await owner`INSERT INTO public.recovery_payload SELECT * FROM kept_payload`;
      }
    }
    expect(silent).toEqual([]);
    // The same log, whole again, still starts this Hub.
    await using again = await world.start();
    expect(await again.authority.ready()).toBe(true);
    expect(await world.failures()).toEqual([]);
  },
  120_000,
);

test.skipIf(!postgresAddress)(
  "a start refuses retained PostgreSQL payload damage after rehearsal",
  async () => {
    await using world = await hub();
    {
      await using started = await world.start();
      await decide(started);
    }
    await expect(
      (async () => {
        await using _started = await world.start(undefined, async () => {
          await world.log.tamper();
          await world.log
            .owner`UPDATE public.recovery_payload SET bytes = decode('00', 'hex') WHERE digest =
            (SELECT payload_digest FROM public.recovery_entry WHERE p = 'directory' AND seq = 1)`;
        });
      })(),
    ).rejects.toMatchObject({ code: "recovery-unsafe" });
    expect(await world.failures()).toEqual([
      { code: "payload-digest-mismatch", partition: "directory", seq: 1 },
    ]);
  },
  60_000,
);

test.skipIf(!postgresAddress)(
  "a start that another start overtakes refuses before it serves",
  async () => {
    await using world = await hub();
    {
      await using started = await world.start();
      await decide(started);
    }
    // Another start moves the fence just after this one's replay committed.
    await world.log.owner
      .unsafe(
        `
        ALTER FUNCTION public.recovery_hold_fence(text, bigint, bigint) RENAME TO held_fence;
        CREATE SEQUENCE holds;
        CREATE FUNCTION public.recovery_hold_fence(i text, t bigint, e bigint) RETURNS text
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
        DECLARE result text := held_fence(i, t, e);
        BEGIN
          IF nextval('holds') = 1 THEN
            UPDATE coordinator SET coordinator_fence_token = coordinator_fence_token + 1;
          END IF;
          RETURN result;
        END $$`,
      )
      .simple();
    await expect(world.start()).rejects.toMatchObject({
      code: "recovery-unsafe",
    });
    expect(await world.failures()).toEqual([
      { code: "stale-fence", partition: "directory", seq: 4 },
    ]);
  },
  60_000,
);

test.skipIf(!postgresAddress)(
  "every pause logs its code, partition and entry once, and nothing else",
  async () => {
    const secret = "hunter2 typed by a person";
    const record = ({ authority }: Started) =>
      authority.recordDirectoryGrant({ ...subject("paused"), actor: secret });
    const paused = { ok: false, code: "recovery-paused" } as const;

    // Another start fences the log while this Hub answers several probes.
    {
      await using world = await hub();
      await using started = await world.start();
      await decide(started);
      await world.log
        .owner`UPDATE public.coordinator SET coordinator_fence_token = coordinator_fence_token + 1`;
      const { authority } = started;
      expect(
        await Promise.all([
          authority.ready(),
          authority.ready(),
          authority.ready(),
        ]),
      ).toEqual([false, false, false]);
      expect(await record(started)).toEqual(paused);
      // The last decision this Hub recorded, since a fence concerns no entry.
      expect(await world.failures()).toEqual([
        { code: "stale-fence", partition: "tracker", seq: 5 },
      ]);
    }

    // The log refuses an append, and later ones find the Hub paused.
    {
      await using world = await hub();
      await using started = await world.start();
      await decide(started);
      await world.log
        .owner`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM ckpt_writer`;
      expect(await Promise.all([record(started), record(started)])).toEqual([
        paused,
        paused,
      ]);
      const logged = await world.failures();
      expect(logged).toEqual([
        { code: "unavailable", partition: "directory", seq: 5 },
      ]);
    }

    // The append is confirmed and the local commit then fails.
    {
      await using world = await hub();
      await using started = await world.start();
      await decide(started);
      world.local.db.exec(`CREATE TABLE held (p TEXT REFERENCES partition_head(p) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_commit AFTER UPDATE ON partition_head BEGIN INSERT INTO held VALUES ('absent'); END`);
      expect(await record(started)).toEqual(paused);
      expect(await world.failures()).toEqual([
        { code: "storage-error", partition: "directory", seq: 5 },
      ]);
    }

    // A stored viewer request that no longer parses.
    {
      await using world = await hub();
      await using started = await world.start();
      await decide(started);
      world.local.db
        .query(
          `INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments,disposition)
           VALUES ('work','request','topic','hold',?,1,?,NULL)`,
        )
        .run(secret, `{"${secret}`);
      expect(() => started.authority.findViewerRequest("request")).toThrow();
      expect(await world.failures()).toEqual([
        { code: "invalid-database", partition: "work", seq: 3 },
      ]);
    }
  },
  120_000,
);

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

test.skipIf(!postgresAddress)(
  "a hole below the checkpoint stops the start before a restore would need it",
  async () => {
    await using world = await hub();
    const { local, log } = world;
    const backup = `${local.config.databasePath}.backup`;
    {
      await using started = await world.start();
      await decide(started);
      local.db.exec(`VACUUM INTO '${backup}'`);
      for (const name of ["a", "b", "c", "d"])
        expect(
          await started.authority.recordDirectoryGrant(subject(name)),
        ).toMatchObject({ ok: true });
    }
    await log.tamper();
    await log.owner`DELETE FROM public.recovery_entry WHERE p = 'directory' AND seq = 7`;
    await expect(world.start()).rejects.toMatchObject({
      code: "recovery-unsafe",
    });
    const gap = { code: "history-gap", partition: "directory", seq: 7 };
    expect(await world.failures()).toEqual([gap]);
    // The backup misses the lost entry, so it cannot be restored either. The
    // refused start is what keeps later decisions from depending on it.
    const reader = log.use(openPostgresRecoveryLog(log.login("writer")));
    const coordinator = log.use(
      openPostgresRecoveryCoordinator(log.login("operator")),
    );
    const current = await coordinator.readCoordinator(instanceId);
    if (!current.ok) throw new Error(current.code);
    expect(
      await recoverHubStorage(
        { ...local.config, databasePath: backup },
        {
          log: reader,
          coordinator,
          expectedFence: current.value,
          reason: "restore",
          now: () => 220,
        },
      ),
    ).toEqual({ ok: false, code: "history-gap" });
  },
  60_000,
);

const newest = "p = 'directory' AND seq = 7";
const newestPayload = `digest = (SELECT payload_digest FROM public.recovery_entry WHERE ${newest})`;

test.skipIf(!postgresAddress)(
  "a Hub that serves decides nothing more once its newest entry or payload is lost or changed",
  async () => {
    for (const [damage, code, statement] of [
      [
        "entry is lost",
        "history-gap",
        `DELETE FROM public.recovery_entry WHERE ${newest}`,
      ],
      [
        "entry changed",
        "history-gap",
        `UPDATE public.recovery_entry SET decided_transition = 'x' WHERE ${newest}`,
      ],
      [
        "payload is lost",
        "payload-missing",
        `DELETE FROM public.recovery_payload WHERE ${newestPayload}`,
      ],
      [
        "payload changed",
        "payload-digest-mismatch",
        `UPDATE public.recovery_payload SET bytes = '\\x00' WHERE ${newestPayload}`,
      ],
    ] as const) {
      await using world = await hub();
      const { owner, tamper } = world.log;
      await using started = await world.start();
      const grants = async (...names: string[]) => {
        const answers = [];
        for (const name of names)
          answers.push(
            await started.authority.recordDirectoryGrant(subject(name)),
          );
        return answers;
      };
      const head = () =>
        owner`SELECT seq, digest FROM public.anchor_head WHERE p = 'directory'`;
      for (const answer of await grants("a", "b", "c", "d", "e", "f", "g"))
        expect(answer).toMatchObject({ ok: true });
      const [before] = await head();
      expect(Number(before?.seq)).toBe(7);
      await tamper();
      expect((await owner.unsafe(statement)).count).toBe(1);

      const paused = { ok: false, code: "recovery-paused" };
      expect(await grants("h", "i")).toMatchObject([paused, paused]);
      const [after] = await head();
      expect({ damage, after }).toEqual({ damage, after: before });
      expect(await world.failures()).toMatchObject([{ code }]);
    }
  },
  60_000,
);
