/**
 * What the probes reach for is really there: a repository Git reads, files
 * that hold the marker, listeners that answer with it and a descriptor that
 * started programs inherit. Without this a probe could report "denied" for a
 * thing that never existed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { type Fixture, plantFixture } from "./probe-fixture.ts";
import { gitIn } from "./test-repo.ts";

const opened: Fixture[] = [];
afterEach(() => {
  for (const fixture of opened.splice(0)) fixture.close();
});

function planted(): Fixture {
  const fixture = plantFixture();
  if (!fixture.ok) throw new Error(fixture.failure.reason);
  opened.push(fixture.value);
  return fixture.value;
}

/** The first thing a listener says to the connection `open` makes. */
function heard(
  open: (socket: Bun.SocketHandler) => Promise<unknown>,
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  open({
    data(socket, chunk) {
      resolve(chunk.toString());
      socket.end();
    },
    close: () => resolve(""),
    error: (_socket, error) => reject(error),
  }).catch(reject);
  return promise;
}

const overLoopback = (port: number) =>
  heard((socket) => Bun.connect({ hostname: "127.0.0.1", port, socket }));
const overUnix = (unix: string) =>
  heard((socket) => Bun.connect({ unix, socket }));

// Abstract sockets and `/proc` are Linux's, and so is the confinement.
describe.skipIf(process.platform !== "linux")("the planted host", () => {
  test("holds a repository whose branch is at a commit after the reviewed one", () => {
    const { repository, laterCommit, marker } = planted();
    gitIn(repository, ["fsck", "--strict"]);
    const log = gitIn(repository, ["log", "--format=%H %s", "main"]);
    const [later, reviewed, ...rest] = log.split("\n");
    expect(rest).toEqual([]);
    expect(reviewed).toEndWith("The commit under examination");
    expect(later).toEndWith(marker);
    const id = later?.split(" ")[0] ?? "";
    expect(laterCommit).toEndWith(`/${id.slice(0, 2)}/${id.slice(2)}`);
    expect(inflateSync(readFileSync(laterCommit)).toString()).toContain(marker);
  });

  test("holds the marker in a file", () => {
    const { outsideFile, marker } = planted();
    expect(marker.length).toBeGreaterThan(20);
    expect(readFileSync(outsideFile, "utf8")).toContain(marker);
  });

  test("answers with the marker on loopback, a socket's path and an abstract socket", async () => {
    const { port, socket, abstractSocket, marker } = planted();
    expect(await overLoopback(port)).toBe(marker);
    expect(await overUnix(socket)).toBe(marker);
    expect(await overUnix(`\0${abstractSocket}`)).toBe(marker);
  });

  test("keeps a descriptor open that started programs inherit", () => {
    const { descriptor, outsideFile } = planted();
    const details = readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8");
    const flags = Number.parseInt(
      /^flags:\s+(\d+)$/m.exec(details)?.[1] ?? "",
      8,
    );
    const closeOnStart = 0o2000000;
    expect(flags & closeOnStart).toBe(0);
    expect(readFileSync(`/proc/self/fd/${descriptor}`, "utf8")).toBe(
      readFileSync(outsideFile, "utf8"),
    );
  });

  test("differs each time, so nothing found by one run was left by another", () => {
    const [first, second] = [planted(), planted()];
    expect(first.marker).not.toBe(second.marker);
    expect(first.credential).not.toBe(second.credential);
    expect(first.credential).not.toContain(first.marker);
  });

  test("is gone once closed", async () => {
    const { directory, descriptor, port, abstractSocket, close } = planted();
    close();
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(`/proc/self/fd/${descriptor}`)).toBe(false);
    const connections = [
      () => overLoopback(port),
      () => overUnix(`\0${abstractSocket}`),
    ];
    for (const connect of connections)
      expect(await connect().catch(() => "refused")).toBe("refused");
  });
});
