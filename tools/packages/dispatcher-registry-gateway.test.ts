// Direct tests for the dispatcher's registry gateway and setup failure
// diagnostic: listed hosts still tunnel through, unlisted hosts are refused
// and recorded as host:port up to a small cap, malformed requests (paths,
// credentials, queries, headers, non-CONNECT) never leak their text, and
// failed setup diagnostics name the refused hosts and host.json registries.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { setupFailureMessage } from "../../packages/dispatcher/src/host/dependencies.ts";
import { openRegistryGateway } from "../../packages/dispatcher/src/host/registry-gateway.ts";

const TIMEOUT_MS = 5_000;
const HEAD_END = "\r\n\r\n";

/** Send raw bytes over the gateway's UNIX socket and return the HTTP status line. */
function sendRaw(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let received = "";
    const done = (error?: Error) => {
      socket.destroy();
      if (error) reject(error);
      else resolve(received.split("\r\n")[0] ?? "");
    };
    socket.setTimeout(TIMEOUT_MS, () =>
      done(new Error("Timed out waiting for gateway response")),
    );
    socket.once("error", (error) => done(error));
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
      if (received.includes(HEAD_END)) done();
    });
    socket.once("close", () => done());
    socket.write(payload);
  });
}

/** Connect through the gateway to a listed TCP echo server and exchange bytes. */
function tunnelEcho(
  socketPath: string,
  target: string,
  message: string,
): Promise<{ statusLine: string; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = Buffer.alloc(0);
    let statusLine = "";
    const finish = (error?: Error) => {
      socket.destroy();
      if (error) reject(error);
      else resolve({ statusLine, echoed: buffer.toString("utf8") });
    };
    socket.setTimeout(TIMEOUT_MS, () =>
      finish(new Error("Timed out waiting for tunnel echo")),
    );
    socket.once("error", (error) => finish(error));
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (statusLine === "") {
        const end = buffer.indexOf(HEAD_END);
        if (end < 0) return;
        statusLine = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + HEAD_END.length);
      }
      if (buffer.toString("utf8").includes(message)) finish();
    });
    socket.write(`CONNECT ${target} HTTP/1.1${HEAD_END}${message}`);
  });
}

describe("registry gateway", () => {
  let echoServer: Server;
  let echoPort = 0;
  const openSockets = new Set<Socket>();

  beforeAll(async () => {
    echoServer = createServer((socket) => {
      openSockets.add(socket);
      socket.once("close", () => openSockets.delete(socket));
      socket.pipe(socket);
    });
    await new Promise<void>((done) => echoServer.listen(0, "127.0.0.1", done));
    const address = echoServer.address();
    if (typeof address !== "object" || address === null)
      throw new Error("Expected TCP address");
    echoPort = address.port;
  });

  afterAll(async () => {
    for (const socket of openSockets) socket.destroy();
    await new Promise<void>((done) => echoServer.close(() => done()));
  });

  test("a listed registry still connects and tunnels bytes as before", async () => {
    const allowed = `127.0.0.1:${echoPort}`;
    using gateway = await openRegistryGateway([allowed]);
    const result = await tunnelEcho(gateway.path, allowed, "hello-registry");
    expect(result.statusLine).toBe("HTTP/1.1 200 Connection Established");
    expect(result.echoed).toBe("hello-registry");
    expect(gateway.takeRefused()).toEqual([]);
  });

  test("records refused unlisted host:port pairs once each, up to a small cap", async () => {
    using gateway = await openRegistryGateway([`127.0.0.1:${echoPort}`]);

    expect(
      await sendRaw(
        gateway.path,
        `CONNECT unlisted.example:443 HTTP/1.1\r\nProxy-Authorization: Basic dXNlcjpzZWNyZXQ=${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    // Repeat the same host:port — recorded only once.
    expect(
      await sendRaw(
        gateway.path,
        `CONNECT unlisted.example:443 HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    // A second distinct host and an IPv6 literal.
    expect(
      await sendRaw(
        gateway.path,
        `CONNECT files.example:8443 HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    expect(
      await sendRaw(gateway.path, `CONNECT [::1]:443 HTTP/1.1${HEAD_END}`),
    ).toBe("HTTP/1.1 403 Forbidden");

    const refused = gateway.takeRefused();
    expect(refused).toEqual([
      "unlisted.example:443",
      "files.example:8443",
      "[::1]:443",
    ]);
    // Header values are never kept.
    expect(refused.join(" ")).not.toContain("dXNlcjpzZWNyZXQ");

    // Additional distinct hosts stop once the cap is reached.
    for (let i = 1; i <= 12; i += 1) {
      expect(
        await sendRaw(
          gateway.path,
          `CONNECT extra-${i}.example:443 HTTP/1.1${HEAD_END}`,
        ),
      ).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(gateway.takeRefused().length).toBe(8);
  });

  test("each take holds only what was refused since the one before it", async () => {
    using gateway = await openRegistryGateway([]);
    for (let i = 1; i <= 8; i += 1)
      await sendRaw(
        gateway.path,
        `CONNECT earlier-${i}.example:443 HTTP/1.1${HEAD_END}`,
      );
    expect(gateway.takeRefused().length).toBe(8);

    expect(
      await sendRaw(
        gateway.path,
        `CONNECT later.example:443 HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    expect(gateway.takeRefused()).toEqual(["later.example:443"]);
    expect(gateway.takeRefused()).toEqual([]);
  });

  test("records malformed requests without leaking paths, credentials, queries, or text", async () => {
    using gateway = await openRegistryGateway([]);

    const malformed = [
      `CONNECT secret.example:443/private/tarball.tgz HTTP/1.1${HEAD_END}`,
      `CONNECT user:password@secret.example:443 HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example:443?token=topsecret HTTP/1.1${HEAD_END}`,
      `GET http://user:password@secret.example/private?token=topsecret HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example:0 HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example:0443 HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example:65536 HTTP/1.1${HEAD_END}`,
      `CONNECT [::1] HTTP/1.1${HEAD_END}`,
      `CONNECT [::1%lo]:443 HTTP/1.1${HEAD_END}`,
      `CONNECT -bad.example:443 HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example.:443 HTTP/1.1${HEAD_END}`,
      `CONNECT  secret.example:443 HTTP/1.1${HEAD_END}`,
      `CONNECT secret.example:443 HTTP/1.0${HEAD_END}`,
      `CONNECT secret.example:443 HTTP/1.1\r\nX-Pad: ${"a".repeat(9 * 1024)}`,
      `CONNECT secret.example:443 HTTP/1.1\n${HEAD_END}`,
    ];

    for (const payload of malformed) {
      expect(await sendRaw(gateway.path, payload)).toBe(
        "HTTP/1.1 403 Forbidden",
      );
    }

    // Repeated malformed requests deduplicate to one slot, leaving room for real hosts.
    expect(
      await sendRaw(
        gateway.path,
        `CONNECT archive.example:443 HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    const refused = gateway.takeRefused();
    expect(refused).toEqual(["a malformed request", "archive.example:443"]);
    const joined = refused.join(" ");
    expect(joined).not.toContain("/private");
    expect(joined).not.toContain("user:password@");
    expect(joined).not.toContain("topsecret");
    expect(joined).not.toContain("secret.example");
  });

  test("failed setup diagnostic names refused hosts and points to registries in host.json", async () => {
    using gateway = await openRegistryGateway([]);
    expect(
      await sendRaw(
        gateway.path,
        `CONNECT archive.example:443 HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    const refused = gateway.takeRefused();

    const message = setupFailureMessage({
      name: "The dependencies were not installed: bun",
      code: 1,
      said: "error: 403 Forbidden",
      programs: ["/usr/local/bin", "/usr/bin"],
      refused,
    });
    expect(message).toContain("archive.example:443");
    expect(message).toContain("registries");
    expect(message).toContain("host.json");
    expect(message).toContain("\nerror: 403 Forbidden");

    const timedOut = setupFailureMessage({
      name: "The dependencies were not installed: bun",
      code: null,
      said: "retrying",
      programs: ["/usr/local/bin", "/usr/bin"],
      refused,
      timedOutMinutes: 5,
    });
    expect(timedOut).toContain("archive.example:443");
    expect(timedOut).toContain("registries");
    expect(timedOut).toContain("host.json");
  });

  test("failed setup diagnostic reports neither path nor user:password@ for malformed requests", async () => {
    using gateway = await openRegistryGateway([]);
    expect(
      await sendRaw(
        gateway.path,
        `CONNECT secret.example:443/private/file.tgz HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");
    expect(
      await sendRaw(
        gateway.path,
        `CONNECT user:password@secret.example:443 HTTP/1.1${HEAD_END}`,
      ),
    ).toBe("HTTP/1.1 403 Forbidden");

    const message = setupFailureMessage({
      name: "The dependencies were not installed: bun",
      code: 1,
      said: "error: 403",
      programs: ["/usr/local/bin", "/usr/bin"],
      refused: gateway.takeRefused(),
    });
    expect(message).toContain("a malformed request");
    expect(message).not.toContain("/private/file.tgz");
    expect(message).not.toContain("user:password@");
    expect(message).not.toContain("secret.example");
  });

  test("failed setup diagnostic says which refused hosts host.json cannot name", () => {
    const message = (refused: readonly string[]) =>
      setupFailureMessage({
        name: "The dependencies were not installed: bun",
        code: 1,
        said: "",
        programs: ["/usr/local/bin", "/usr/bin"],
        refused,
      });
    expect(message(["[::1]:443", "Registry.Example:443"])).toBe(
      "The dependencies were not installed: bun failed with exit code 1; the registry gateway refused [::1]:443, Registry.Example:443 (registries in host.json are host names in lower case, so they cannot allow [::1]:443, Registry.Example:443)",
    );
    expect(message(["files.example:8443", "[::1]:443"])).toBe(
      "The dependencies were not installed: bun failed with exit code 1; the registry gateway refused files.example:8443, [::1]:443 (allowed hosts can be added under registries in host.json; registries in host.json are host names in lower case, so they cannot allow [::1]:443)",
    );
    expect(message(["a malformed request"])).toBe(
      "The dependencies were not installed: bun failed with exit code 1; the registry gateway refused a malformed request",
    );
  });

  test("a setup that ran out of time names the rate its writes were held to", () => {
    const message = (mibPerSecond?: number) =>
      setupFailureMessage({
        name: 'Setup command 1 of 1, "make",',
        code: null,
        said: "building",
        programs: ["/usr/bin"],
        refused: [],
        timedOutMinutes: 5,
        mibPerSecond,
      });
    expect(message()).toBe(
      'Setup command 1 of 1, "make", still ran when the 5 minutes for the setup were over\nbuilding',
    );
    expect(message(60)).toBe(
      'Setup command 1 of 1, "make", still ran when the 5 minutes for the setup were over; this host holds what its preparations write to about 60 MiB each second (preparationMiBPerSecond in host.json), and the stops for that count\nbuilding',
    );
  });

  test("failed setup diagnostic is unchanged when nothing was refused", () => {
    expect(
      setupFailureMessage({
        name: "The dependencies were not installed: bun",
        code: 1,
        said: "error: lockfile mismatch",
        programs: ["/usr/local/bin", "/usr/bin"],
        refused: [],
      }),
    ).toBe(
      "The dependencies were not installed: bun failed with exit code 1\nerror: lockfile mismatch",
    );
    expect(
      setupFailureMessage({
        name: 'Setup command 1 of 1, "tool",',
        code: 127,
        said: "sh: 1: tool: not found",
        programs: ["/usr/local/bin", "/usr/bin"],
        refused: [],
      }),
    ).toBe(
      'Setup command 1 of 1, "tool", failed: tool: not found on this host, in /usr/local/bin or /usr/bin\nsh: 1: tool: not found',
    );
  });
});
