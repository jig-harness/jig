import { SQL, type Socket } from "bun";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";

/** The owner's URL of a disposable server with a synchronous standby. */
export const postgresAddress = process.env.JIG_HUB_POSTGRES_TEST_URL;

const root = new URL("../../../", import.meta.url);
const sqlFiles = [
  "design/hub-storage/anchor.sql",
  "packages/hub/src/recovery-log/payload.sql",
  "packages/hub/src/recovery-log/postgres.sql",
];
// The cluster's roles are shared with the other recovery tests, so these have
// names of their own and may already exist.
const roles = { writer: "ckpt_writer", operator: "ckpt_operator" } as const;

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

/** A recovery log in its own database on the disposable server, so it can run
 * beside the installed walkthrough. Only this run's database is removed. */
export async function recoveryDatabase(
  instanceId: string,
  partitions: readonly string[],
) {
  const admin = new URL(postgresAddress ?? "");
  if (admin.hostname !== "127.0.0.1" || admin.pathname !== "/jig_hub_test")
    throw new HubFixtureError(
      "The test requires the disposable local jig_hub_test database's server",
    );
  const database = `jig_recovery_${crypto.randomUUID().replaceAll("-", "")}`;
  const url = new URL(admin);
  url.pathname = `/${database}`;
  const cleanups: (() => unknown)[] = [];
  const dispose = async () => {
    const errors: unknown[] = [];
    // A cleanup that fails does not keep the database or a connection.
    for (const cleanup of cleanups.splice(0).reverse())
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length > 0) throw errors[0];
  };
  try {
    const creator = new SQL(admin, { max: 1 });
    cleanups.push(() => creator.close());
    await creator`SELECT pg_advisory_lock(hashtext('jig_create_database'))`;
    try {
      for (const role of Object.values(roles)) {
        const [known] =
          await creator`SELECT 1 FROM pg_roles WHERE rolname=${role}`;
        if (!known) await creator.unsafe(`CREATE ROLE ${role} LOGIN`).simple();
      }
      await creator.unsafe(`CREATE DATABASE ${database}`).simple();
    } finally {
      await creator`SELECT pg_advisory_unlock(hashtext('jig_create_database'))`;
    }
    cleanups.push(() =>
      creator.unsafe(`DROP DATABASE ${database} WITH (FORCE)`).simple(),
    );
    const owner = new SQL(url, { max: 1 });
    cleanups.push(() => owner.close());
    await owner`SET search_path TO public`;
    for (const file of sqlFiles)
      await owner.unsafe(await Bun.file(new URL(file, root)).text()).simple();
    const readme = await Bun.file(
      new URL("packages/hub/README.md", root),
    ).text();
    const grants = (readme.match(/```sql\n([\s\S]*?)\n```/)?.[1] ?? "")
      .replaceAll("hub_writer", roles.writer)
      .replaceAll("recovery_operator", roles.operator);
    await owner.unsafe(grants).simple();
    await owner`INSERT INTO public.coordinator VALUES (${instanceId}, 1, 0)`;
    for (const partition of partitions)
      await owner`INSERT INTO public.anchor_head VALUES (${instanceId}, ${partition}, 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`;
    return {
      owner,
      login(role: keyof typeof roles, port: string | number = url.port) {
        const next = new URL(url);
        next.username = roles[role];
        next.password = "";
        next.port = String(port);
        return next;
      },
      /** A port that adds `delayMs` to each direction of the connection. */
      relay(delayMs: number) {
        const relay = delayedRelay(Number(url.port), delayMs);
        cleanups.push(relay.stop);
        return relay;
      },
      /** Closes with the database, before it is dropped. */
      use<T extends { close(): Promise<void> }>(resource: T): T {
        cleanups.push(() => resource.close());
        return resource;
      },
      /** Lets the owner damage the log as no role of the Hub can. */
      tamper: () => owner`SET session_replication_role = replica`,
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Fills `work` with entries of 1,200 bytes, chained in the database: the log
 * of one decision per entry, as the Hub's own appends write it. The tables are
 * unlogged only so that filling them does not wait for the standby. */
export async function fillLog(
  owner: SQL,
  instanceId: string,
  length: number,
): Promise<{ seq: number; digest: string; opId: string }> {
  await owner
    .unsafe(
      "ALTER TABLE public.recovery_entry SET UNLOGGED; ALTER TABLE public.recovery_payload SET UNLOGGED",
    )
    .simple();
  await owner
    .unsafe(`DO $$
    DECLARE
      previous text := '${digestBytes(new Uint8Array())}';
      prefix text := '21:jig-recovery-entry-v1'
        || octet_length('${instanceId}') || ':${instanceId}'
        || '4:work1:1';
      body bytea; body_digest text; transition text; made text;
      si text; sp text; op text;
    BEGIN
      SET LOCAL synchronous_commit = off;
      FOR i IN 1..${length} LOOP
        si := i::text;
        sp := (i - 1)::text;
        op := 'op-' || si;
        body := decode(repeat(md5(si), 75), 'hex');
        body_digest := 'sha256:' || encode(sha256(body), 'hex');
        transition := '{"kind":"sqlite-redo-v1","opId":"op-' || sp || '","serial":' || si || '}';
        made := 'sha256:' || encode(sha256(convert_to(
          prefix
          || octet_length(si) || ':' || si
          || octet_length(sp) || ':' || sp
          || octet_length(previous) || ':' || previous
          || '1:1'
          || octet_length(op) || ':' || op
          || '1:n'
          || octet_length(body_digest) || ':' || body_digest
          || octet_length(transition) || ':' || transition,
          'UTF8')), 'hex');
        INSERT INTO public.recovery_payload VALUES ('${instanceId}', body_digest, body);
        INSERT INTO public.recovery_entry VALUES ('${instanceId}', 'work', i, 1, i - 1, previous, made, 1, op, NULL, body_digest, transition);
        previous := made;
      END LOOP;
      UPDATE public.anchor_head SET seq = ${length}, digest = previous WHERE p = 'work';
    END $$`)
    .simple();
  const [head] = await owner<{ digest: string }[]>`
    SELECT digest FROM public.anchor_head WHERE p = 'work'`;
  if (!head) throw new HubFixtureError("the filled log has no head");
  return { seq: length, digest: head.digest, opId: `op-${length}` };
}
