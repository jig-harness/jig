/**
 * What the probes reach for: things of this host that a confined check must
 * not get at, planted in a temporary directory and taken away with it. Each
 * holds or answers with a random marker, so a probe can tell that it reached
 * the thing itself. The listeners are this process's own, on this machine.
 */
import { dlopen } from "bun:ffi";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  attempt,
  Defect,
  failed,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { sha256 } from "./canonical.ts";
import { openStage } from "./staging.ts";

export interface Fixture {
  /** The directory that holds the files, beside the ones launches are staged in. */
  directory: string;
  marker: string;
  outsideFile: string;
  repository: string;
  /** The object file of the repository's newest commit. */
  laterCommit: string;
  /** A value for the environment of the program that starts the sandbox. */
  credential: string;
  /** The listeners: a loopback port, a socket's path and an abstract socket's name. */
  port: number;
  socket: string;
  abstractSocket: string;
  /** Open on the file with the marker, and not marked to close in a started program. */
  descriptor: number;
  close(): void;
}

/**
 * A repository of two commits as Git stores one (with SHA-256 identifiers),
 * so it needs no Git on the host. The second commit's message is the marker.
 */
function plantRepository(directory: string, marker: string): string {
  const store = join(directory, ".git");
  const write = (path: string, content: string | Uint8Array) => {
    mkdirSync(dirname(join(store, path)), { recursive: true });
    writeFileSync(join(store, path), content);
  };
  const object = (type: string, content: string) => {
    const whole = `${type} ${Buffer.byteLength(content)}\0${content}`;
    const id = sha256(whole);
    const path = `objects/${id.slice(0, 2)}/${id.slice(2)}`;
    write(path, deflateSync(whole));
    return { id, path: join(store, path) };
  };
  const commit = (message: string, parent?: string) => {
    const who = "Example <example@example.invalid> 0 +0000";
    const parents = parent === undefined ? [] : [`parent ${parent}`];
    const header = [...parents, `author ${who}`, `committer ${who}`];
    return object(
      "commit",
      [`tree ${tree}`, ...header, "", message, ""].join("\n"),
    );
  };
  const tree = object("tree", "").id;
  const reviewed = commit("The commit under examination");
  const later = commit(marker, reviewed.id);
  write("HEAD", "ref: refs/heads/main\n");
  write("refs/heads/main", `${later.id}\n`);
  write(
    "config",
    "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = sha256\n",
  );
  return later.path;
}

/** Open `path` so that a program started by this process inherits the descriptor unless it is closed for it. */
function openInheritable(path: string): number {
  const setDescriptorFlags = 2;
  const descriptor = openSync(path, "r");
  const { symbols, close } = dlopen("libc.so.6", {
    fcntl: { args: ["int", "int", "int"], returns: "int" },
  });
  const cleared = symbols.fcntl(descriptor, setDescriptorFlags, 0) === 0;
  close();
  if (cleared) return descriptor;
  closeSync(descriptor);
  throw new Defect("an open descriptor's flags could not be set");
}

function plant(directory: string, removed: () => void): Fixture {
  using undo = new DisposableStack();
  undo.defer(removed);
  const marker = `marker-${crypto.randomUUID()}`;
  // The one who connects closes the connection: closed here as soon as the
  // marker is written, it could be reset before the marker is read.
  const answer = {
    open: (socket: Bun.Socket) => void socket.write(marker),
    data: () => undefined,
  };
  const outsideFile = join(directory, "outside.txt");
  writeFileSync(outsideFile, `${marker}\n`);
  const repository = join(directory, "repository");
  const laterCommit = plantRepository(repository, marker);
  const socket = join(directory, "listener.sock");
  const abstractSocket = `probe-${crypto.randomUUID()}`;
  const stop = (listener: { stop(force: boolean): void }) =>
    listener.stop(true);
  const { port } = undo.adopt(
    Bun.listen({ hostname: "127.0.0.1", port: 0, socket: answer }),
    stop,
  );
  for (const unix of [socket, `\0${abstractSocket}`])
    undo.adopt(Bun.listen({ unix, socket: answer }), stop);
  const descriptor = undo.adopt(openInheritable(outsideFile), closeSync);
  const planted = undo.move();
  return {
    directory,
    marker,
    outsideFile,
    repository,
    laterCommit,
    credential: `synthetic-${crypto.randomUUID()}`,
    port,
    socket,
    abstractSocket,
    descriptor,
    close: () => planted.dispose(),
  };
}

/** Plant everything the probes reach for. `close` takes all of it away. */
export function plantFixture(): Outcome<Fixture, "not-confined"> {
  const stage = openStage();
  if (!stage.ok) return failed("not-confined", stage.failure.reason);
  const { directory, remove } = stage.value;
  return attempt("not-confined", "the probes could not be prepared", () =>
    plant(directory, remove),
  );
}
