// Scope: a preload for the install test's run of an installed artifact. It
// replaces the common ways a Bun program reaches the network, resolves a
// name, talks to a database or object store, runs a shell command, starts a
// child process or starts a worker with a function that records the attempt
// in the file named by JIG_NETWORK_DENIED_LOG and throws, so a program that
// catches the error is still reported. The list is: fetch, WebSocket,
// EventSource, the Bun and node socket, server, datagram and DNS functions
// (including dns.promises), Bun.redis, Bun.sql, Bun.s3 and their client
// classes, Bun.$, Bun.spawn, node:child_process and Worker (the global one and the
// worker_threads default export; a named import of it is rejected by the
// static check). `Bun.fetch` cannot be replaced (its property is
// read-only), so the static check on the artifact's bytes rejects it.
// This is a check on our own artifacts, not a sandbox: a program that
// reaches past these names, or writes a file by absolute path, is not
// stopped. It imports only built-ins: it runs inside the program's process.
import { appendFileSync } from "node:fs";
import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import workerThreads from "node:worker_threads";

/** What a denied call throws. */
class DeniedError extends Error {
  override name = "DeniedError";
}

const log = process.env.JIG_NETWORK_DENIED_LOG;

function deny(what: string): never {
  if (log) appendFileSync(log, `${what}\n`);
  throw new DeniedError(`denied during the install test: ${what}`);
}

/** Replace a function with one that denies; fail closed when it cannot be replaced. */
const patch = (target: object, name: string, what: string): void => {
  // A plain function, so `new` on a denied class also reaches `deny`.
  const denied = function denied() {
    return deny(what);
  };
  try {
    (target as Record<string, unknown>)[name] = denied;
  } catch {
    deny(`${what} cannot be replaced`);
  }
  if ((target as Record<string, unknown>)[name] !== denied)
    deny(`${what} cannot be replaced`);
};

patch(globalThis, "fetch", "fetch");
patch(globalThis, "WebSocket", "WebSocket");
patch(globalThis, "EventSource", "EventSource");
patch(globalThis, "Worker", "Worker");
patch(workerThreads, "Worker", "worker_threads.Worker");
for (const name of [
  "connect",
  "listen",
  "serve",
  "udpSocket",
  "spawn",
  "spawnSync",
  "$",
  "RedisClient",
  "SQL",
  "sql",
  "postgres",
  "S3Client",
])
  patch(Bun, name, `Bun.${name}`);
// Default client instances: any use, not only a call, is denied.
for (const name of ["redis", "s3"]) {
  const what = `Bun.${name}`;
  const trap = (): never => deny(what);
  (Bun as unknown as Record<string, unknown>)[name] = new Proxy(
    class Denied {},
    {
      get: trap,
      apply: trap,
      construct: trap,
    },
  );
}
for (const name of Object.keys(Bun.dns))
  if (typeof (Bun.dns as Record<string, unknown>)[name] === "function")
    patch(Bun.dns, name, `Bun.dns.${name}`);
patch(net.Socket.prototype, "connect", "net.Socket.connect");
patch(net.Server.prototype, "listen", "net.Server.listen");
patch(http.Server.prototype, "listen", "http.Server.listen");
patch(dgram, "createSocket", "dgram.createSocket");
const DNS_FUNCTIONS = /^(lookup|lookupService|reverse|resolve\w*)$/;
for (const [owner, label] of [
  [dns, "dns"],
  [dns.promises, "dns.promises"],
] as const)
  for (const name of Object.keys(owner))
    if (
      DNS_FUNCTIONS.test(name) &&
      typeof (owner as Record<string, unknown>)[name] === "function"
    )
      patch(owner, name, `${label}.${name}`);
for (const name of [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
])
  patch(childProcess, name, `child_process.${name}`);
syncBuiltinESMExports();
