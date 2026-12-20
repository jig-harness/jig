import { expect, test } from "bun:test";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import type { RecoveryCheckpoint } from "../../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../../packages/hub/src/recovery-log/postgres.ts";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";
import { decision, initialFence } from "./fixture.ts";
import { postgresAddress, recoveryDatabase } from "./postgres-fixture.ts";

const entries = 400;
const wrong = `sha256:${"0".repeat(64)}`;
const request = (localHead: RecoveryCheckpoint) => ({
  ...initialFence,
  partition: "work",
  localHead,
});

/** A log of `length` entries, written by the Hub's own adapter. */
async function chainedLog(length: number) {
  const database = await recoveryDatabase("hub", ["work"]);
  const direct = database.use(
    openPostgresRecoveryLog(database.login("writer")),
  );
  const chain = [EMPTY_RECOVERY_CHECKPOINT];
  try {
    for (let i = 1; i <= length; i++) {
      const base = decision(`op-\u00e9-${i}`, chain[i - 1]);
      const payload = new Uint8Array(1024).fill(i % 251);
      const appended = await direct.append({
        ...base,
        retryKey: i % 2 === 0 ? `retry-\u20ac-${i}` : null,
        payload,
        payloadDigest: digestBytes(payload),
      });
      if (!appended.ok) throw new Error(appended.code);
      chain.push(appended.value);
    }
  } catch (error) {
    await database[Symbol.asyncDispose]();
    throw error;
  }
  const at = (seq: number) => {
    const position = chain[seq];
    if (!position) throw new Error(`no entry ${seq}`);
    return position;
  };
  const read = async (
    localHead: RecoveryCheckpoint,
    log = direct,
  ): Promise<unknown> => {
    const result = await log.readTail(request(localHead));
    return result.ok ? "ok" : { code: result.code, seq: result.seq };
  };
  return Object.assign(database, { direct, at, read });
}

test.skipIf(!postgresAddress)(
  "a start reads from its checkpoint, pages a long log by page, and refuses a log that does not reach it",
  async () => {
    await using log = await chainedLog(entries);
    const { at, read, owner } = log;

    // From its checkpoint a start reads the few entries after it, and asks
    // the database far less than a read of the whole log does.
    const relay = log.relay(5);
    const delayed = log.use(
      openPostgresRecoveryLog(log.login("writer", relay.port)),
    );
    // The first call pays for connecting; the counts below do not.
    await delayed.readTail(request(at(entries)));
    const before = relay.sent();
    const tail = await delayed.readTail({
      ...request(at(entries - 5)),
      includeLocalEntry: true,
    });
    const tailTrips = relay.sent() - before;
    if (!tail.ok) throw new Error(tail.code);
    expect(tail.value.entries.map((entry) => entry.seq)).toEqual([
      entries - 4,
      entries - 3,
      entries - 2,
      entries - 1,
      entries,
    ]);
    expect(tail.value.localEntry?.opId).toBe(`op-\u00e9-${entries - 5}`);
    const whole = relay.sent();
    expect(await read(EMPTY_RECOVERY_CHECKPOINT, delayed)).toBe("ok");
    const wholeTrips = relay.sent() - whole;
    // The whole log is a dozen pages of 32 entries; the tail is one page, and
    // one statement verifies everything below the checkpoint.
    expect(wholeTrips - tailTrips).toBeGreaterThanOrEqual(9);

    // A first start with no checkpoint verifies the whole log. Each page has
    // its own limit, so a log whose total read outlasts one limit still starts.
    const slow = log.use(
      openPostgresRecoveryLog(log.login("writer", log.relay(40).port), {
        timeoutMs: 900,
      }),
    );
    const started = Date.now();
    expect(await read(EMPTY_RECOVERY_CHECKPOINT, slow)).toBe("ok");
    expect(Date.now() - started).toBeGreaterThan(900);

    // A checkpoint the log does not reach is refused, not skipped.
    expect(await read({ seq: 200, digest: wrong })).toEqual({
      code: "checkpoint-mismatch",
      seq: 200,
    });
    expect(await read({ seq: entries + 1, digest: wrong })).toEqual({
      code: "local-ahead",
      seq: entries + 1,
    });
    // A gap is refused on either side of the checkpoint.
    await log.tamper();
    await owner`DELETE FROM public.recovery_entry WHERE seq = 250`;
    const gap = { code: "history-gap", seq: 250 };
    expect(await read(at(200))).toEqual(gap);
    expect(await read(at(300))).toEqual(gap);
    expect(await read(at(250))).toEqual(gap);
    // A log replaced after the checkpoint no longer chains from it.
    await owner`UPDATE public.recovery_entry SET prev_digest = ${wrong} WHERE seq = 201`;
    const replaced = { code: "entry-digest-mismatch", seq: 201 };
    expect(await read(at(200))).toEqual(replaced);
    expect(await read(at(300))).toEqual(replaced);
  },
  120_000,
);

test.skipIf(!postgresAddress)(
  "the chain below a checkpoint is refused for any column, payload or link that changed",
  async () => {
    await using log = await chainedLog(12);
    const { at, read, owner } = log;
    expect(await read(at(12))).toBe("ok");
    await log.tamper();
    // The schema's own check would refuse some of these changes first.
    await owner`ALTER TABLE public.recovery_entry DROP CONSTRAINT recovery_entry_check`;
    const other = digestBytes(new Uint8Array([1]));
    for (const [change, code] of [
      ["prev_seq = 3", "history-gap"],
      ["seq = -1", "history-gap"],
      ["version = 2", "unsupported-version"],
      [`payload_digest = '${other}'`, "payload-missing"],
      ["coordinator_fence_token = 2", "entry-digest-mismatch"],
      [`prev_digest = '${other}'`, "entry-digest-mismatch"],
      [`entry_digest = '${other}'`, "entry-digest-mismatch"],
      ["op_id = 'x'", "entry-digest-mismatch"],
      ["retry_key = 'x'", "entry-digest-mismatch"],
      ["retry_key = NULL", "entry-digest-mismatch"],
      ["decided_transition = 'x'", "entry-digest-mismatch"],
    ] as const) {
      await owner`CREATE TEMP TABLE kept AS SELECT * FROM public.recovery_entry WHERE seq = 6`;
      await owner
        .unsafe(`UPDATE public.recovery_entry SET ${change} WHERE seq = 6`)
        .simple();
      const found = await read(at(12));
      // An entry below the first one is found where the chain should begin.
      const seq = change === "seq = -1" ? 1 : 6;
      expect({ change, found }).toEqual({ change, found: { code, seq } });
      await owner`DELETE FROM public.recovery_entry WHERE seq IN (6, -1)`;
      await owner`INSERT INTO public.recovery_entry SELECT * FROM kept`;
      await owner`DROP TABLE kept`;
    }
    expect(await read(at(12))).toBe("ok");
    // The entry digest covers the payload's digest only, so its bytes are
    // checked as well.
    await owner`UPDATE public.recovery_payload SET bytes = '\\x00' WHERE digest =
      (SELECT payload_digest FROM public.recovery_entry WHERE seq = 6)`;
    expect(await read(at(12))).toEqual({
      code: "payload-digest-mismatch",
      seq: 6,
    });
  },
  60_000,
);

test.skipIf(!postgresAddress)(
  "a chain check that cannot finish refuses the start",
  async () => {
    await using log = await chainedLog(4);
    const { at, read, owner } = log;
    const unavailable = { code: "unavailable", seq: undefined };
    const missing = await log.direct.readTail({
      ...request(at(4)),
      partition: "host:absent",
    });
    expect(missing).toEqual({ ok: false, code: "unknown-head" });
    // A query that outlasts its limit: the payloads are locked away.
    const hurried = log.use(
      openPostgresRecoveryLog(log.login("writer"), { timeoutMs: 1_000 }),
    );
    expect(await read(at(4), hurried)).toBe("ok");
    await owner.begin(async (held) => {
      await held`LOCK TABLE public.recovery_payload IN ACCESS EXCLUSIVE MODE`;
      expect(await read(at(4), hurried)).toEqual(unavailable);
    });
    expect(await read(at(4))).toBe("ok");
    // A query that fails.
    await owner`REVOKE SELECT ON public.recovery_payload FROM ckpt_writer`;
    expect(await read(at(4))).toEqual(unavailable);
  },
  60_000,
);

test.skipIf(!postgresAddress)(
  "a restore records its authority generation, and one that is not higher moves nothing",
  async () => {
    await using log = await recoveryDatabase("hub", ["directory", "work"]);
    const coordinator = log.use(
      openPostgresRecoveryCoordinator(log.login("operator")),
    );
    const recorded = () => coordinator.readAuthorityGeneration("hub");
    let fence = initialFence;
    expect(await recorded()).toEqual({ ok: true, value: undefined });
    for (const [authorityGeneration, accepted] of [
      [1, false],
      [2, true],
      [2, false],
      [5, true],
      [4, false],
    ] as const) {
      const advanced = await coordinator.advanceFence(fence, {
        authorityGeneration,
      });
      if (accepted) {
        fence = {
          ...fence,
          coordinatorFenceToken: fence.coordinatorFenceToken + 1,
          recoveryEpoch: fence.recoveryEpoch + 1,
        };
        expect(advanced).toEqual({ ok: true, value: fence });
        expect(await recorded()).toEqual({
          ok: true,
          value: authorityGeneration,
        });
      } else expect(advanced).toEqual({ ok: false, code: "invalid-input" });
      expect(await coordinator.readCoordinator("hub")).toEqual({
        ok: true,
        value: fence,
      });
    }
  },
  30_000,
);
