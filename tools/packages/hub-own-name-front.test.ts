// Scope: the front under a name the owner owns: who it takes a person from when
// a browser reaches it directly, how long that holds, which certificate it
// serves, and that the installed program opens one address only. Tailscale and
// the certificate authority are stand-ins; the connections and HTTPS are real.
import {
  afterAll,
  beforeAll,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { Agent, request } from "node:https";
import { connect as dial, isIP } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { readCertificate } from "../../packages/front/src/certificate.ts";
import { createOwnNameFront } from "../../packages/front/src/own-name.ts";
import {
  deviceAt,
  isAnotherDevice,
  personByConnection,
} from "../../packages/front/src/tailscale.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import { FRONT_SECRET, openHub } from "./hub-enrollment-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { within } from "./hub-server-inbox.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { frame, issue, terms } from "./hub-viewer-requests.ts";

const root = join(import.meta.dirname, "../..");
const NAME = "hub.example.test";
const ORIGIN = `https://${NAME}:8450`;
/** Linux lets a client use any 127.x address, so one that is not this
 * machine's own (127.0.0.1) stands for a device elsewhere on the tailnet. */
const PHONE = "127.0.0.2";
const onLinux = test.skipIf(process.platform !== "linux");

let directory = "";
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-own-name-"));
  for (const [file, name] of [
    ["first", NAME],
    ["second", NAME],
    ["other", "other.example.test"],
  ] as const)
    makeCertificate(file, name);
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function makeCertificate(file: string, name: string) {
  const run = Bun.spawnSync(
    [
      ..."openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256".split(
        " ",
      ),
      ...["-nodes", "-days", "2", "-subj", `/CN=${file}`],
      ...["-addext", `subjectAltName=DNS:${name}`],
      ...["-keyout", join(directory, `${file}.key`)],
      ...["-out", join(directory, `${file}.crt`)],
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(run, 0, "openssl req");
  chmodSync(join(directory, `${file}.key`), 0o600);
}
const pem = (file: string) => readFileSync(join(directory, file), "utf8");
const files = (name: string) => ({
  certificateFile: join(directory, `${name}.crt`),
  keyFile: join(directory, `${name}.key`),
});

const device = (person: string, id = "nPhone", tags?: string[]) => ({
  Node: { StableID: id, ...(tags ? { Tags: tags } : {}) },
  UserProfile: { LoginName: person },
});
const alice = device("alice@example.com");

/** Tailscale's local socket. `says` is its answer; undefined is its 404. */
async function tailscale(socketDirectory: string) {
  const state = {
    asked: [] as string[],
    says: alice as unknown,
    answer: undefined as ((reply: ServerResponse) => void) | undefined,
  };
  const server = createServer((incoming, reply) => {
    const url = new URL(incoming.url ?? "", "http://local-tailscaled.sock");
    expect(url.pathname).toBe("/localapi/v0/whois");
    state.asked.push(url.searchParams.get("addr") ?? "");
    if (state.answer) return state.answer(reply);
    if (state.says === undefined) reply.statusCode = 404;
    reply.end(
      state.says === undefined
        ? "no match for IP:port\n"
        : JSON.stringify(state.says),
    );
  });
  const socket = join(socketDirectory, "tailscaled.sock");
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return Object.assign(state, {
    socket,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  });
}

async function listening(server: {
  listen(port: number, host: string, done: () => void): unknown;
  address(): unknown;
}) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

/** The Hub, where a test needs only to see what reaches it. */
async function scriptedHub(
  answer = (reply: ServerResponse) => reply.end("page"),
) {
  const seen: (string | undefined)[] = [];
  const server = createServer((incoming, reply) => {
    seen.push(incoming.headers["x-jig-viewer"] as string | undefined);
    answer(reply);
  });
  const port = await listening(server);
  return {
    seen,
    origin: `http://127.0.0.1:${port}`,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

interface Asked {
  readonly from?: string;
  readonly headers?: Record<string, string>;
  readonly message?: object;
  readonly agent?: Agent;
}

async function openFront(
  scratch: { directory: string },
  hubUrl: string,
  certificate = files("first"),
) {
  const network = await tailscale(scratch.directory);
  const server = createOwnNameFront(
    {
      hubUrl,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
      tailscaleSocket: network.socket,
      ...certificate,
    },
    20,
  );
  const port = await listening(server);
  const ask = (path: string, { from = PHONE, ...asked }: Asked = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const body = asked.message && JSON.stringify(asked.message);
      const outgoing = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method: body ? "POST" : "GET",
          localAddress: from,
          servername: NAME,
          ca: [pem("first.crt"), pem("second.crt")],
          agent: asked.agent ?? false,
          headers: {
            Host: new URL(ORIGIN).host,
            ...(body
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": String(Buffer.byteLength(body)),
                }
              : {}),
            ...asked.headers,
          },
        },
        (reply) => {
          let text = "";
          reply.setEncoding("utf8");
          reply.on("data", (chunk) => (text += chunk));
          reply.on("end", () =>
            resolve({ status: reply.statusCode ?? 0, text }),
          );
          reply.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  return {
    network,
    port,
    ask,
    status: async (asked?: Asked) => (await ask("/", asked)).status,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
      network[Symbol.dispose]();
    },
  };
}

const forged = {
  "Tailscale-User-Login": "alice@example.com",
  "X-Forwarded-Host": new URL(ORIGIN).host,
  "X-Forwarded-For": "192.0.2.7",
  "X-Jig-Viewer": "alice@example.com",
};

onLinux(
  "only Tailscale's answer names the person, never a header",
  async () => {
    using scratch = enrollmentScratch();
    using hub = await scriptedHub();
    using front = await openFront(scratch, hub.origin);
    front.network.says = device("bob@example.com");
    expect(await front.status({ headers: forged })).toBe(200);
    expect(hub.seen).toEqual(["bob@example.com"]);
    expect(front.network.asked[0]).toMatch(/^127\.0\.0\.2:\d+$/);

    for (const nobody of [
      undefined, // an address Tailscale does not know
      device("tagged-devices", "nServer", ["tag:server"]),
      { ...alice, Node: { StableID: "nPhone", Tags: { tag: "server" } } },
      device(""),
      device("alice@example.com\r\nX-Jig-Viewer: eve"),
      { UserProfile: alice.UserProfile },
      { Node: alice.Node },
      null,
      "alice@example.com",
    ]) {
      front.network.says = nobody;
      expect([nobody, await front.status({ headers: forged })]).toEqual([
        nobody,
        403,
      ]);
    }
    expect(hub.seen).toHaveLength(1);
  },
);

onLinux(
  "no answer from Tailscale lets nobody in",
  async () => {
    using scratch = enrollmentScratch();
    using hub = await scriptedHub();
    using front = await openFront(scratch, hub.origin);
    const { network } = front;
    network.answer = (reply) => {
      reply.statusCode = 500;
      reply.end(JSON.stringify(alice));
    };
    expect(await front.status({ headers: forged })).toBe(403);
    network.answer = (reply) => reply.end("not JSON");
    expect(await front.status({ headers: forged })).toBe(403);
    // It accepts the question and stays silent: the wait is bounded.
    network.answer = () => undefined;
    expect(await within(front.status({ headers: forged }), 6_000)).toBe(403);
    network[Symbol.dispose]();
    rmSync(network.socket, { force: true });
    expect(await front.status({ headers: forged })).toBe(403);
    expect(hub.seen).toEqual([]);
  },
  15_000,
);

test("another account on this machine is nobody, whatever Tailscale says", async () => {
  using scratch = enrollmentScratch();
  using hub = await scriptedHub();
  using front = await openFront(scratch, hub.origin);
  expect(await front.status({ from: "127.0.0.1", headers: forged })).toBe(403);
  expect(front.network.asked).toEqual([]);
  // The same address as an IPv6 socket writes it, and the IPv6 one.
  const person = personByConnection(front.network.socket);
  for (const remoteAddress of [
    "::ffff:127.0.0.1",
    "::FFFF:127.0.0.1",
    "::ffff:7f00:1",
  ])
    expect(
      await person({ socket: { remoteAddress, remotePort: 50_000 } }),
    ).toBeUndefined();
  expect(front.network.asked).toEqual([]);
  expect(hub.seen).toEqual([]);
});

test("a front that can't read its machine's addresses asks nobody, and says why", async () => {
  using scratch = enrollmentScratch();
  using network = await tailscale(scratch.directory);
  const person = personByConnection(network.socket);
  const phone = { remoteAddress: "100.64.0.9", remotePort: 50_000 };
  using log = spyOn(console, "error").mockImplementation(() => undefined);
  {
    using _ = spyOn(os, "networkInterfaces").mockImplementation(() => {
      throw new Error("no netlink");
    });
    expect(await person({ socket: phone })).toBeUndefined();
  }
  expect(network.asked).toEqual([]);
  expect(log.mock.calls).toEqual([
    [expect.stringMatching(/addresses can't be read: .*no netlink.*NETLINK/)],
  ]);
  expect(await person({ socket: phone })).toBe("alice@example.com");
});

test("the front takes as an address exactly what Node does, one letter more or less", () => {
  using _ = spyOn(os, "networkInterfaces").mockReturnValue({});
  const letters = ["", ..."01569afgAF.:%,[]/- \n\0", "::", "00", "255.", "é"];
  const addresses = [
    ...[
      "",
      "192.0.2.7",
      "192.0.2.7%a",
      "255.255.255.255",
      "127.1",
      "0x7f.0.0.1",
      "1",
    ],
    ...["::", "::1", "1::", "fe80::1%eth0", "2001:DB8::a:7", "::192.0.2.7"],
    ...["1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "1::3:4:5:6:7:8", "::ffff:0:0"],
    ...["1:2:3:4:5:6:192.0.2.7", "1:2:3:4:5::192.0.2.7", "::ffff:192.0.2.7%a"],
  ];
  const near = addresses.flatMap((address) =>
    Array.from({ length: address.length + 1 }, (_, at) =>
      letters.flatMap((letter) =>
        [at, at + 1].map(
          (rest) => address.slice(0, at) + letter + address.slice(rest),
        ),
      ),
    ).flat(),
  );
  const proper = near.filter((one) => isIP(one) !== 0);
  expect(proper.length).toBeGreaterThan(1_000);
  expect(near.filter(isAnotherDevice)).toEqual(proper);
});

test("an IPv6 address is asked with its port, and an IPv4 one as itself", async () => {
  using scratch = enrollmentScratch();
  using network = await tailscale(scratch.directory);
  const person = personByConnection(network.socket);
  const from = (remoteAddress: string) =>
    person({ socket: { remoteAddress, remotePort: 50_000 } });
  expect(await from("fd7a:115c:a1e0::9")).toBe("alice@example.com");
  expect(await from("::ffff:100.64.0.9")).toBe("alice@example.com");
  expect(await deviceAt(network.socket, "fd7a:115c:a1e0::8", 1)).toEqual(alice);
  expect(network.asked).toEqual([
    "[fd7a:115c:a1e0::9]:50000",
    "100.64.0.9:50000",
    "[fd7a:115c:a1e0::8]:1",
  ]);
});

onLinux(
  "an open connection ends with its device, and never changes hands",
  async () => {
    using scratch = enrollmentScratch();
    using hub = await scriptedHub();
    using front = await openFront(scratch, hub.origin);
    const { network } = front;
    const ports = () =>
      new Set(network.asked.map((at) => at.split(":")[1])).size;
    const kept = () => new Agent({ keepAlive: true, maxSockets: 1 });
    for (const later of [
      undefined, // removed from the tailnet
      device("tagged-devices", "nPhone", ["tag:server"]),
      device("bob@example.com", "nOther"), // its address went to another device
      device("bob@example.com"), // the same device, signed in as someone else
      device("alice@example.com", "nOther"),
    ]) {
      const agent = kept();
      network.asked.length = 0;
      hub.seen.length = 0;
      network.says = alice;
      expect(await front.status({ agent })).toBe(200);
      expect(await front.status({ agent })).toBe(200);
      network.says = later;
      expect([later, await front.status({ agent })]).toEqual([later, 403]);
      // All three used the one connection, or this would prove nothing.
      expect([network.asked.length, ports()]).toEqual([3, 1]);
      expect(hub.seen).toEqual(["alice@example.com", "alice@example.com"]);
      agent.destroy();
    }
    // The refusal closes the connection, so the next one is asked afresh.
    const agent = kept();
    network.says = alice;
    expect(await front.status({ agent })).toBe(200);
    network.says = device("bob@example.com", "nOther");
    expect(await front.status({ agent })).toBe(403);
    expect(await front.status({ agent })).toBe(200);
    expect(hub.seen.at(-1)).toBe("bob@example.com");
    agent.destroy();
  },
);

onLinux(
  "a write works at an origin with a port, and at no other address",
  async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub", {
      dashboardOrigin: ORIGIN,
    });
    await hub.admin.allowViewer(terms);
    using front = await openFront(scratch, hub.listeners.feed.origin);
    const post = async (
      path: string,
      message: object,
      headers: Record<string, string> = {},
    ) => {
      const { status, text } = await front.ask(path, { message, headers });
      return { status, ...JSON.parse(text).payload };
    };
    const hello = await post(
      "/feed/hello",
      frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
    );
    expect(hello.principalId).toBe("front:alice:40example.com");
    const write = (Origin: string) =>
      post("/feed/tokens/issue", issue("one"), {
        Origin,
        "X-Jig-Csrf": hello.csrfToken,
      });
    // The same name on another port is another site.
    for (const origin of [`https://${NAME}`, `https://${NAME}:8451`])
      expect(await write(origin)).toMatchObject({
        status: 403,
        code: "csrf-failed",
      });
    expect((await write(ORIGIN)).status).toBe(200);
    for (const Host of [NAME, `${NAME}:8451`, "127.0.0.1"])
      expect([Host, await front.status({ headers: { Host } })]).toEqual([
        Host,
        421,
      ]);
  },
);

test("the first request of a connection decides whose it is, also when its answer is late", async () => {
  using scratch = enrollmentScratch();
  using network = await tailscale(scratch.directory);
  const person = personByConnection(network.socket);
  const socket = { remoteAddress: "100.64.0.9", remotePort: 50_000 };
  const waiting: ServerResponse[] = [];
  const bothAsked = Promise.withResolvers<void>();
  network.answer = (reply) => {
    if (waiting.push(reply) === 2) bothAsked.resolve();
  };
  const first = person({ socket });
  await until(() => waiting.length === 1);
  const second = person({ socket });
  await bothAsked.promise;
  const bob = device("bob@example.com", "nOther");
  waiting[1]?.end(JSON.stringify(bob));
  // Bob's answer is in before Alice's, and must not take her connection.
  expect(await within(second, 100)).toBeUndefined();
  waiting[0]?.end(JSON.stringify(alice));
  expect(await first).toBe("alice@example.com");
  expect(await second).toBeUndefined();
});

/** Puts a file in place at once, as a renewal should. */
function place(from: string, to: string) {
  writeFileSync(`${to}.next`, pem(from), { mode: 0o600 });
  renameSync(`${to}.next`, to);
}

/** The name on the certificate a new connection gets. */
function servedCertificate(port: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(
      {
        host: "127.0.0.1",
        port,
        servername: NAME,
        ca: [pem("first.crt"), pem("second.crt")],
      },
      () => {
        resolve(socket.getPeerCertificate().subject.CN);
        socket.destroy();
      },
    );
    socket.on("error", reject);
  });
}

async function until(reached: () => Promise<boolean> | boolean) {
  const deadline = performance.now() + 5_000;
  while (!(await reached())) {
    if (performance.now() > deadline) throw new Error("It did not happen");
    await Bun.sleep(10);
  }
}

onLinux(
  "a renewed certificate is taken while a held poll goes on",
  async () => {
    using scratch = enrollmentScratch();
    const held = Promise.withResolvers<ServerResponse>();
    using hub = await scriptedHub((reply) => {
      reply.write("held,");
      held.resolve(reply);
      return reply;
    });
    const current = {
      certificateFile: join(scratch.directory, "hub.crt"),
      keyFile: join(scratch.directory, "hub.key"),
    };
    place("first.crt", current.certificateFile);
    place("first.key", current.keyFile);
    using front = await openFront(scratch, hub.origin, current);
    const poll = front.ask("/feed/changes", { message: {} });
    const reply = await held.promise;
    // Between its two files a renewal leaves a pair that does not belong
    // together. The front keeps the last good one.
    place("second.crt", current.certificateFile);
    await Bun.sleep(100); // fixed-delay: several looks at the files
    expect(await servedCertificate(front.port)).toBe("first");
    place("second.key", current.keyFile);
    await until(async () => (await servedCertificate(front.port)) === "second");
    reply.end("done");
    expect(await poll).toEqual({ status: 200, text: "held,done" });
  },
);

test("a certificate that cannot serve the name says why", () => {
  const missing = { ...files("first"), certificateFile: join(directory, "no") };
  const why = (pair: Parameters<typeof readCertificate>[0]) => {
    try {
      readCertificate(pair, NAME);
      return "fine";
    } catch (error) {
      return String(error);
    }
  };
  expect(why(files("first"))).toBe("fine");
  expect(why(missing)).toContain("certificate is missing");
  expect(why(files("other"))).toContain(`is not for ${NAME}`);
  expect(
    why({ ...files("first"), keyFile: files("second").keyFile }),
  ).toContain("is not the key of");
  expect(
    why({ ...files("first"), certificateFile: files("first").keyFile }),
  ).toContain("holds no certificate");
  const days = (count: number) =>
    new Date(Temporal.Now.instant().epochMilliseconds + count * 86_400_000);
  try {
    setSystemTime(days(3));
    expect(why(files("first"))).toMatch(/expired on .*; renew it/);
    setSystemTime(days(-6));
    expect(why(files("first"))).toContain("is valid only from");
  } finally {
    setSystemTime();
  }
});

// Keep any duplicate allocations open until the kernel gives us a new port.
function nextFrontPort(tried: ReadonlySet<number>): number {
  const reservations: Bun.TCPSocketListener<undefined>[] = [];
  try {
    for (;;) {
      const listener = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data: () => undefined },
      });
      reservations.push(listener);
      if (!tried.has(listener.port)) return listener.port;
    }
  } finally {
    for (const listener of reservations) listener.stop(true);
  }
}

async function frontReady(output: ReadableStream<Uint8Array>, origin: string) {
  const ready = `"open":${JSON.stringify(origin)}`;
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of output.values({ preventCancel: true })) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes(ready)) return true;
  }
  return false;
}

test("the installed front listens on the one private address only", async () => {
  await prepareProtocol();
  using scratch = enrollmentScratch();
  using network = await tailscale(scratch.directory);
  const cwd = scratch.directory;
  await buildPackage(root, "packages/front", join(cwd, "front"));
  writeFileSync(join(cwd, "secret"), FRONT_SECRET, { mode: 0o600 });
  const config = {
    hubUrl: "http://127.0.0.1:1",
    frontSecretFile: join(cwd, "secret"),
    listenAddress: "127.0.0.1",
    tailscaleSocket: network.socket,
    ...files("first"),
  };
  const env = installEnv(cwd, join(cwd, "denied.log"));
  const configure = (port: number, overrides: object) => {
    writeFileSync(
      join(cwd, "front.json"),
      JSON.stringify({
        ...config,
        dashboardOrigin: `https://${NAME}:${port}`,
        ...overrides,
      }),
    );
  };
  const spawn = <Stderr extends "pipe" | Bun.BunFile>(stderr: Stderr) => {
    return Bun.spawn(
      [
        ...[process.execPath, "--no-install", "--no-env-file"],
        ...["front/main.js", "start", "front.json"],
      ],
      { cwd, env, stdout: "pipe", stderr },
    );
  };
  const start = async () => {
    const deadline = performance.now() + 10_000;
    const tried = new Set<number>();
    let collision: Error | undefined;
    while (tried.size < 3 && performance.now() < deadline) {
      const port = nextFrontPort(tried);
      tried.add(port);
      configure(port, {});

      // A file makes the front's words available even if a pipe stays open.
      const stderrPath = join(cwd, `front-${port}.stderr`);
      if (performance.now() >= deadline) break;
      const child = spawn(Bun.file(stderrPath));
      const ready = await within(
        Promise.race([
          frontReady(child.stdout, `https://${NAME}:${port}`),
          child.exited.then(() => false),
        ]),
        Math.max(0, deadline - performance.now()),
      );
      if (ready && performance.now() < deadline) return { child, port };

      child.kill("SIGKILL");
      const stderr = readFileSync(stderrPath, "utf8").trimEnd();
      const reason =
        ready === false
          ? "exited or closed stdout"
          : "readiness deadline expired";
      const error = new Error(
        `front start on port ${port}: ${reason}\n${stderr}`,
      );
      if (
        ready === undefined ||
        !/^jig-front: listen\b.*\bEADDRINUSE\b/m.test(stderr)
      ) {
        throw error;
      }
      collision = error;
      await within(child.exited, Math.max(0, deadline - performance.now()));
    }
    throw (
      collision ?? new Error("front readiness deadline expired before launch")
    );
  };
  const { child, port } = await start();
  await using _front = {
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await child.exited;
    },
  };
  const refusal = async (overrides: object) => {
    configure(port, overrides);
    const child = spawn("pipe");
    const stderr = await child.stderr.text();
    const exitCode = (await within(child.exited, 5_000)) ?? null;
    expectSpawnExit({ exitCode, stdout: "", stderr }, 1, "a refused start");
    return stderr;
  };
  expect(await servedCertificate(port)).toBe("first");
  if (process.platform === "linux") {
    const elsewhere = Promise.withResolvers<string | undefined>();
    const probe = dial(port, PHONE, () => elsewhere.resolve("connected"));
    probe.on("error", (error) =>
      elsewhere.resolve("code" in error ? String(error.code) : error.message),
    );
    const result = await elsewhere.promise;
    probe.destroy();
    expect(result).toBe("ECONNREFUSED");
  }
  child.kill("SIGTERM");
  const exitCode = (await within(child.exited, 5_000)) ?? null;
  expectSpawnExit({ exitCode, stdout: "", stderr: "" }, 0, "stop");

  expect(await refusal({ certificateFile: join(cwd, "none") })).toContain(
    "certificate is missing",
  );
  expect(
    await refusal({ dashboardOrigin: `http://${NAME}:${port}` }),
  ).toContain("https://");
  expect(await refusal({ socketPath: join(cwd, "front.sock") })).toContain(
    "exactly",
  );
  network.says = undefined;
  for (const listenAddress of ["0.0.0.0", "::", "localhost"])
    expect(await refusal({ listenAddress })).toContain(
      `Tailscale does not know ${listenAddress}`,
    );
  // In a sticky directory such as /tmp anyone could put the socket first.
  for (const mode of [0o777, 0o1777]) {
    chmodSync(cwd, mode);
    expect(await refusal({})).toContain("another account");
  }
});
