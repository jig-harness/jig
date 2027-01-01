// What a recovery log in PostgreSQL still says after it was closed.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnostic } from "../failure.ts";
import { connect } from "../recovery-connection.ts";

/** One message of PostgreSQL's protocol. */
function message(type: string, body: Buffer = Buffer.alloc(0)) {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
}
const int16 = (value: number) => Buffer.from([value >> 8, value & 255]);
const int32 = (value: number) => Buffer.concat([int16(0), int16(value)]);
const READY = message("Z", Buffer.from("I"));
const SIGNED_IN = Buffer.concat([message("R", int32(0)), READY]);

/** A text column of a result without a table. */
const column = (name: string) =>
  Buffer.concat([
    Buffer.from(`${name}\0`),
    int32(0),
    int16(0),
    int32(25),
    Buffer.from([255, 255, 255, 255, 255, 255]),
    int16(0),
  ]);
const field = (text: string) =>
  Buffer.concat([int32(text.length), Buffer.from(text)]);

/** What the server says to each message of the first query, which asks for the
 * session's own process. */
const ANSWERS: Readonly<Record<string, Buffer>> = {
  P: message("1"),
  D: Buffer.concat([
    message("t", int16(0)),
    message("T", Buffer.concat([int16(2), column("pid"), column("started")])),
  ]),
  B: message("2"),
  E: Buffer.concat([
    message("D", Buffer.concat([int16(2), field("7"), field("now")])),
    message("C", Buffer.from("SELECT 1\0")),
  ]),
  S: READY,
};

/** Sign a session in, answer its first query and nothing after it. */
function stall(socket: Socket) {
  let left = Buffer.alloc(0);
  let isSignedIn = false;
  let hasAnswered = false;
  socket.on("data", (bytes: Buffer) => {
    left = Buffer.concat([left, bytes]);
    for (;;) {
      const head = isSignedIn ? 1 : 0;
      if (left.length < head + 4) return;
      const end = head + left.readUInt32BE(head);
      if (left.length < end) return;
      const type = left.toString("latin1", 0, head);
      left = left.subarray(end);
      if (!isSignedIn) {
        isSignedIn = true;
        socket.write(SIGNED_IN);
        continue;
      }
      if (hasAnswered && type !== "S") return;
      socket.write(ANSWERS[type] ?? "");
      if (type === "E") hasAnswered = true;
    }
  });
}
const TOO_MANY = message(
  "E",
  Buffer.from("SFATAL\0VFATAL\0C53300\0Mtoo many clients\0\0"),
);

test("a log that was closed no longer tells the start what its clean-up meets", async () => {
  const cleanUp = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let isOver = false;
  // Its first sessions sign in and stall. Those that come after the deadline, to
  // end the stalled one, are refused late.
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (!isOver) {
      stall(socket);
      return;
    }
    socket.once("data", async () => {
      cleanUp.resolve();
      await closed.promise;
      socket.end(TOO_MANY);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const url = `postgres://hub:x@127.0.0.1:${port}/log?sslmode=disable`;
  const met: unknown[] = [];
  const logged = Promise.withResolvers<void>();
  // The deadline, the end of the first session and the refused clean-up.
  let due = 3;
  try {
    const connection = connect(
      { url, readOperatorUrl: () => url },
      {
        log() {
          isOver = true;
          due -= 1;
          if (due === 0) logged.resolve();
        },
      },
      (problem) => met.push(problem),
    );
    const read = await connection.log.readTail({
      instanceId: "hub",
      coordinatorFenceToken: 1,
      recoveryEpoch: 0,
      partition: "work",
      localHead: { seq: 0, digest: `sha256:${"0".repeat(64)}` },
    });
    expect(read).toEqual({ ok: false, code: "unavailable" });
    expect(met).toContainEqual({ code: "deadline" });
    await cleanUp.promise;
    await connection[Symbol.asyncDispose]();
    const before = [...met];
    closed.resolve();
    // The log of the Hub still has it.
    await logged.promise;
    expect(met).toEqual(before);
  } finally {
    server.close();
  }
}, 20_000);

// Root may enter every directory, and Windows has no such mode.
test.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
  "a log or a copy that cannot be looked at is named",
  () => {
    const root = mkdtempSync(join(tmpdir(), "jig-look-"));
    const logPath = join(root, "log", "recovery-log.sqlite");
    const copyPath = join(root, "copy", "recovery-copy.sqlite");
    for (const name of ["log", "copy"]) mkdirSync(join(root, name));
    try {
      for (const [name, path] of [
        ["log", logPath],
        ["copy", copyPath],
      ] as const) {
        chmodSync(join(root, name), 0);
        let said = "nothing";
        try {
          connect({ logPath, copyPath }, { log: () => undefined });
        } catch (error) {
          said = diagnostic(error);
        }
        expect(said).toStartWith(`log-unavailable: ${path}: `);
        chmodSync(join(root, name), 0o700);
      }
    } finally {
      for (const name of ["log", "copy"]) chmodSync(join(root, name), 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
