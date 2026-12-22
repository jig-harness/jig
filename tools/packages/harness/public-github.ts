// Scope: public GitHub for the installed harness program, which asks no other
// address: a server that answers for api.github.com over TLS with a
// certificate of its own, behind a proxy that leads that one name to it. The
// program is told of both by the variables a person behind a company proxy
// sets, so it runs as released, with its certificate checks on.
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

const NAME = "api.github.com";

/** A key and a certificate of its own for `NAME`, made in `dir`. */
function certificate(dir: string): { key: string; cert: string } {
  const key = join(dir, "github.key");
  const cert = join(dir, "github.pem");
  const run = Bun.spawnSync(
    [
      ..."openssl req -x509 -newkey rsa:2048 -nodes -days 2".split(" "),
      ...["-keyout", key, "-out", cert, "-subj", `/CN=${NAME}`],
      ...["-addext", `subjectAltName=DNS:${NAME}`],
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(
    { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
    0,
    "openssl req",
  );
  return { key, cert };
}

export interface PublicGitHub {
  /** What a person's environment says of the way there. */
  readonly env: Readonly<Record<string, string>>;
  /** Every place the proxy was asked for, as `host:port`. */
  readonly asked: string[];
  stop(): void;
}

/** Starts it; `answer` is what GitHub says, and a place other than GitHub's is not reached. */
export async function startPublicGitHub(
  dir: string,
  answer: (url: string, init: RequestInit) => Promise<Response>,
): Promise<PublicGitHub> {
  const { key, cert } = certificate(dir);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: readFileSync(key), cert: readFileSync(cert) },
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const body = await request.text();
      return answer(`https://${NAME}${pathname}${search}`, {
        method: request.method,
        headers: request.headers,
        ...(body === "" ? {} : { body }),
      });
    },
  });
  const asked: string[] = [];
  const open = new Set<Socket>();
  const keep = (socket: Socket): void => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    socket.once("error", () => socket.destroy());
  };
  const proxy = createServer((client) => {
    keep(client);
    client.once("data", (head) => {
      const place = /^CONNECT (\S+) /.exec(head.toString("latin1"))?.[1] ?? "";
      asked.push(place);
      if (place !== `${NAME}:443`) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const there = connect(server.port as number, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 OK\r\n\r\n");
        client.pipe(there).pipe(client);
      });
      keep(there);
    });
  });
  await new Promise<void>((listening) =>
    proxy.listen(0, "127.0.0.1", listening),
  );
  const at = proxy.address();
  const port = typeof at === "object" ? at?.port : undefined;
  return {
    env: {
      HTTPS_PROXY: `http://127.0.0.1:${port}`,
      NODE_EXTRA_CA_CERTS: cert,
    },
    asked,
    stop: () => {
      proxy.close();
      for (const socket of open) socket.destroy();
      void server.stop(true);
    },
  };
}
