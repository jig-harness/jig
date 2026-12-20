import { expect, test } from "bun:test";
import { SQL, type Socket } from "bun";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import type { RecoveryCheckpoint } from "../../../packages/hub/src/recovery-log/port.ts";
import { openPostgresRecoveryLog } from "../../../packages/hub/src/recovery-log/postgres.ts";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";
import { decision, initialFence } from "./fixture.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const sqlFiles = [
  "../../../design/hub-storage/anchor.sql",
  "../../../packages/hub/src/recovery-log/payload.sql",
  "../../../packages/hub/src/recovery-log/postgres.sql",
];
const entries = 400;

/** A TCP relay that holds each chunk for `delayMs` in each direction, and
 * counts the chunks that the client sent: its round trips. */
function delayedRelay(upstreamPort: number, delayMs: number) {
  let sent = 0;
  interface Link {
    up?: Socket;
    queue: Uint8Array[];
  }
  const server = Bun.listen<Link>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        client.data = { queue: [] };
        void Bun.connect({
          hostname: "127.0.0.1",
          port: upstreamPort,
          socket: {
            open(up) {
              client.data.up = up;
              for (const chunk of client.data.queue) up.write(chunk);
              client.data.queue = [];
            },
            data(_up, chunk) {
              const copy = chunk.slice();
              setTimeout(() => client.write(copy), delayMs);
            },
            close() {
              client.end();
            },
            error() {
              client.end();
            },
          },
        });
      },
      data(client, chunk) {
        sent += 1;
        const copy = chunk.slice();
        setTimeout(() => {
          if (client.data.up) client.data.up.write(copy);
          else client.data.queue.push(copy);
        }, delayMs);
      },
      close(client) {
        client.data.up?.end();
      },
    },
  });
  return {
    port: server.port,
    sent: () => sent,
    stop: () => server.stop(true),
  };
}

test.skipIf(!address)(
  "a start reads from its checkpoint, pages a long log by page, and refuses a log that does not reach it",
  async () => {
    const admin = new URL(address ?? "");
    if (admin.hostname !== "127.0.0.1" || admin.pathname !== "/jig_hub_test")
      throw new Error(
        "The test requires the disposable local jig_hub_test database's server",
      );
    // Its own database, so it can run beside the installed walkthrough.
    const url = new URL(admin);
    // A name nobody else holds, and only this run's database is removed.
    const database = `jig_checkpoint_${crypto.randomUUID().replaceAll("-", "")}`;
    url.pathname = `/${database}`;
    const creator = new SQL(admin, { max: 1 });
    await creator.unsafe(`CREATE DATABASE ${database}`).simple();
    const owner = new SQL(url, { max: 1 });
    const login = (role: string, port = Number(url.port)) => {
      const next = new URL(url);
      next.username = role;
      next.password = "";
      next.port = String(port);
      return next;
    };
    const relays: ReturnType<typeof delayedRelay>[] = [];
    const logs: ReturnType<typeof openPostgresRecoveryLog>[] = [];
    try {
      await owner`SET search_path TO public`;
      for (const file of sqlFiles)
        await owner
          .unsafe(await Bun.file(new URL(file, import.meta.url)).text())
          .simple();
      const readme = await Bun.file(
        new URL("../../../packages/hub/README.md", import.meta.url),
      ).text();
      const grants = (readme.match(/```sql\n([\s\S]*?)\n```/)?.[1] ?? "")
        .replaceAll("hub_writer", "ckpt_writer")
        .replaceAll("recovery_operator", "ckpt_operator");
      // The cluster's roles are shared with the other recovery tests.
      for (const role of ["ckpt_writer", "ckpt_operator"])
        await owner
          .unsafe(`CREATE ROLE ${role} LOGIN`)
          .simple()
          .catch(() => undefined);
      await owner.unsafe(grants).simple();
      await owner`INSERT INTO public.coordinator VALUES ('hub', 1, 0)`;
      await owner`INSERT INTO public.anchor_head VALUES ('hub', 'work', 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`;

      const direct = openPostgresRecoveryLog(login("ckpt_writer"));
      logs.push(direct);
      const chain: RecoveryCheckpoint[] = [EMPTY_RECOVERY_CHECKPOINT];
      const at = (seq: number) => {
        const position = chain[seq];
        if (!position) throw new Error(`no entry ${seq}`);
        return position;
      };
      for (let i = 1; i <= entries; i++) {
        const base = decision(`op-${i}`, at(i - 1));
        const payload = new Uint8Array(1024).fill(i % 251);
        const appended = await direct.append({
          ...base,
          payload,
          payloadDigest: digestBytes(payload),
        });
        if (!appended.ok) throw new Error(appended.code);
        chain.push(appended.value);
      }
      const request = (localHead: RecoveryCheckpoint) => ({
        ...initialFence,
        partition: "work",
        localHead,
      });

      // From its checkpoint a start reads the few entries after it, and asks
      // the database far less than a read of the whole log does.
      const relay = delayedRelay(Number(url.port), 5);
      relays.push(relay);
      const delayed = openPostgresRecoveryLog(login("ckpt_writer", relay.port));
      logs.push(delayed);
      // The first call pays for connecting; the counts below do not.
      await delayed.readTail(request(at(entries)));
      const before = relay.sent();
      const tail = await delayed.readTail({
        ...request(at(entries - 5)),
        includeLocalEntry: true,
      });
      const tailTrips = relay.sent() - before;
      expect(tail.ok).toBe(true);
      if (!tail.ok) return;
      expect(tail.value.entries.map((entry) => entry.seq)).toEqual([
        entries - 4,
        entries - 3,
        entries - 2,
        entries - 1,
        entries,
      ]);
      expect(tail.value.localEntry?.opId).toBe(`op-${entries - 5}`);
      const whole = relay.sent();
      expect(
        (await delayed.readTail(request(EMPTY_RECOVERY_CHECKPOINT))).ok,
      ).toBe(true);
      const wholeTrips = relay.sent() - whole;
      // The whole log is a dozen pages of 32 entries; the tail is one page.
      expect(wholeTrips - tailTrips).toBeGreaterThanOrEqual(10);

      // A first start with no checkpoint verifies the whole log. Each page has
      // its own limit, so a log whose total read outlasts one limit still starts.
      const slow = delayedRelay(Number(url.port), 40);
      relays.push(slow);
      const paged = openPostgresRecoveryLog(login("ckpt_writer", slow.port), {
        timeoutMs: 900,
      });
      logs.push(paged);
      const started = Date.now();
      const full = await paged.readTail(request(EMPTY_RECOVERY_CHECKPOINT));
      expect(Date.now() - started).toBeGreaterThan(900);
      expect(full.ok).toBe(true);

      // A checkpoint the log does not reach is refused, not skipped.
      const refused = async (localHead: RecoveryCheckpoint) => {
        const result = await direct.readTail(request(localHead));
        return result.ok ? "ok" : result.code;
      };
      const wrong = { seq: 200, digest: `sha256:${"0".repeat(64)}` };
      expect(await refused(wrong)).toBe("checkpoint-mismatch");
      expect(await refused({ seq: entries + 1, digest: wrong.digest })).toBe(
        "local-ahead",
      );
      // Even when the checkpoint's own entry is intact, a gap after it is refused.
      await owner`SET session_replication_role = replica`;
      await owner`DELETE FROM public.recovery_entry WHERE instance_id = 'hub' AND p = 'work' AND seq = 250`;
      expect(await refused(at(200))).toBe("history-gap");
      expect(await refused(at(300))).toBe("ok");
      // A log replaced after the checkpoint no longer chains from it.
      await owner`UPDATE public.recovery_entry SET prev_digest = ${wrong.digest} WHERE instance_id = 'hub' AND p = 'work' AND seq = 201`;
      expect(await refused(at(200))).toBe("entry-digest-mismatch");
    } finally {
      for (const log of logs) await log.close();
      for (const relay of relays) relay.stop();
      await owner.close();
      await creator.unsafe(`DROP DATABASE ${database} WITH (FORCE)`).simple();
      await creator.close();
    }
  },
  120000,
);
