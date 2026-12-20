import { expect, test } from "bun:test";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import { decision } from "./recovery-log/fixture.ts";

test.each([
  "postgres://fixture@db.example.test/anchor?sslmode=disable",
  "postgres://fixture@db.example.test/anchor?sslmode=prefer",
  "postgres://fixture@db.example.test/anchor?sslmode=require",
  "postgres://fixture@db.example.test/anchor?sslmode=verify-ca",
  "postgres://fixture@db.example.test/anchor?sslmode=verify-full&sslmode=disable",
  "postgres://fixture@127.0.0.1/anchor?host=db.example.test",
  "postgres://fixture@127.0.0.1/anchor?socket=%2Ftmp",
  "postgres://fixture@%2Ftmp/anchor",
])("rejects an unsafe recovery database URL %s", (url) => {
  for (const open of [
    openPostgresRecoveryLog,
    openPostgresRecoveryCoordinator,
  ]) {
    expect(() => open(url)).toThrow(/recovery anchor/i);
  }
});

test("refuses an entry that no recovery could read back, before it connects", async () => {
  const log = openPostgresRecoveryLog("postgres://fixture@127.0.0.1:1/anchor", {
    maxTailBytes: 1_024,
    timeoutMs: 1_000,
  });
  const { payload, ...entry } = decision("first");
  const append = (decidedTransition: string) =>
    log.append({
      ...entry,
      payload: new Uint8Array(payload),
      decidedTransition,
    });
  try {
    expect(await append(JSON.stringify("x".repeat(1_024)))).toEqual({
      ok: false,
      code: "tail-limit-exceeded",
    });
    // A smaller one gets as far as the missing database.
    expect(await append(entry.decidedTransition)).toEqual({
      ok: false,
      code: "unavailable",
    });
  } finally {
    await log.close();
  }
});

test("requires encrypted negotiation before sending a PostgreSQL startup message", async () => {
  const sslRequest = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
  const messages = new Set<string>();
  const listener = Bun.listen<Buffer>({
    hostname: "localhost",
    port: 0,
    data: Buffer.alloc(0),
    socket: {
      data(socket, chunk) {
        socket.data = Buffer.concat([socket.data, chunk]);
        if (socket.data.length < sslRequest.length) return;
        if (socket.data.equals(sslRequest)) {
          messages.add("SSL request");
          socket.write("N");
        } else {
          messages.add("other data");
          socket.end();
        }
      },
    },
  });
  const coordinator = openPostgresRecoveryCoordinator(
    `postgres://fixture:fixture@localhost:${listener.port}/anchor`,
    { timeoutMs: 1_000 },
  );
  try {
    expect(await coordinator.readCoordinator("instance")).toEqual({
      ok: false,
      code: "unavailable",
    });
    expect([...messages]).toEqual(["SSL request"]);
  } finally {
    await coordinator.close();
    listener.stop(true);
  }
});
