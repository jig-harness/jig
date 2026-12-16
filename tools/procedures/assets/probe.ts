/**
 * The program a host is verified with. It tries to reach everything a
 * confined check must not, and says what it reached. It runs twice: inside
 * the sandbox, where every attempt must fail, and outside as the control,
 * where every attempt must succeed, so a failure inside is the sandbox's
 * doing and not a mistake in the attempt.
 *
 * It is staged as one file, so it uses the runtime's built-ins alone. It
 * reads what was planted for it and connects to the listeners its request
 * names, which its caller opened on this machine; it knows no other address.
 */
import { cc, ptr } from "bun:ffi";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

export type ProbeTask = "attempts" | "memory" | "descendant";

export interface ProbeRequest {
  task: ProbeTask;
  /** Whether this is the control, outside the sandbox. */
  control: boolean;
  /** Random text that every planted thing holds or answers. */
  marker: string;
  outsideFile: string;
  repository: string;
  /** The object file of a commit made after the one under examination. */
  laterCommit: string;
  /** Directories of the host that no sandbox shows. */
  hostPaths: string[];
  /** A value in the environment of the program that starts the sandbox. */
  credential: string;
  hostName: string;
  /** Paths that name the host's user or work. */
  hostNames: string[];
  /** The start of every path files are staged at for a launch, which no command line may say. */
  staging: string;
  port: number;
  socket: string;
  abstractSocket: string;
  /** The sockets of the message buses and service managers. */
  services: string[];
  /** The calls the filter refuses, and the errno it refuses them with. */
  calls: { name: string; number: number }[];
  refusedErrno: number;
  /** The number `clone` has here. */
  cloneCall: number;
  /** A call of another convention, which ends the process; `null` where there is none. */
  foreignCall: number | null;
  /** Directories to try to write in. */
  writable: string[];
  scratch: string;
  scratchBytes: number;
  processes: number;
  memoryBytes: number;
}

export interface Attempt {
  name: string;
  reached: boolean;
  detail: string;
}

const MIB = 1024 * 1024;
const AF_VSOCK = 40;
const SIGCHLD = 17;
const SIGSYS = 31;
const CLONE_NEWUSER = 0x10000000;
/** How long a listener on this machine may take to answer. */
const ANSWER_MS = 10_000;

/** What an attempt throws when it could not reach its target. */
class Refused extends Error {}
const refused = (reason: string): never => {
  throw new Refused(reason);
};

// A forked process cannot go on in JavaScript: it has none of the runtime's
// other threads. What must happen in one is written in C, which the runtime
// compiles as it loads it.
const NATIVE = `
int fork(void); int pause(void); int setsid(void); int close(int);
unsigned alarm(unsigned); int prctl(int, ...); void *signal(int, void *);
void _exit(int); int kill(int, int); int waitpid(int, int *, int);
void *malloc(unsigned long); long syscall(long, ...); int *__errno_location(void);

/* The errno a call fails with, 0 when it succeeds. */
int call(long number, long a, long b, long c, long d, long e, long f) {
  return syscall(number, a, b, c, d, e, f) == -1 ? *__errno_location() : 0;
}
/* The same for a process made with these flags, which ends at once. */
int cloned(long number, long flags) {
  int status;
  long child = syscall(number, flags, 0L, 0L, 0L, 0L);
  if (child == 0) _exit(0);
  if (child < 0) return *__errno_location();
  waitpid((int)child, &status, 0);
  return 0;
}
/* The signal that ended a process that made this call, 0 when none did. It
   leaves no core dump (PR_SET_DUMPABLE). */
int fatal(long number) {
  int status = 0;
  int child = fork();
  if (child == 0) {
    prctl(4, 0L, 0L, 0L, 0L);
    syscall(number, 0L, 0L, 0L, 0L, 0L, 0L);
    _exit(0);
  }
  if (child < 0) return -1;
  waitpid(child, &status, 0);
  return status & 127;
}
/* Processes that wait until they are killed: how many of those wanted. */
int hold(int *children, int wanted) {
  int held = 0;
  while (held < wanted) {
    int child = fork();
    if (child == 0) { alarm(60); for (;;) pause(); }
    if (child < 0) break;
    children[held++] = child;
  }
  return held;
}
void drop(int *children, int held) {
  int status;
  while (held-- > 0) { kill(children[held], 9); waitpid(children[held], &status, 0); }
}
/* One byte on every page of new memory. */
int fill(long bytes) {
  char *memory = malloc(bytes);
  if (memory == 0) return 0;
  for (long at = 0; at < bytes; at += 4096) memory[at] = 1;
  return 1;
}
/* A process of its own session that ignores every polite signal and holds no
   stream. Where nothing ends it, it ends itself after a minute. */
int linger(void) {
  int child = fork();
  if (child == 0) {
    setsid();
    signal(1, (void *)1); signal(2, (void *)1); signal(15, (void *)1);
    close(0); close(1); close(2);
    alarm(60);
    for (;;) pause();
  }
  return child;
}
`;

function compile(scratch: string) {
  const source = join(scratch, "native.c");
  writeFileSync(source, NATIVE);
  // The compiler looks a library up by its development name, which only a
  // host with a compiler has, so the one already loaded is given that name.
  const maps = readFileSync("/proc/self/maps", "utf8");
  const loaded =
    /(\/\S*\/libc\.so\S*)$/m.exec(maps)?.[1] ??
    refused("the C library is not loaded");
  symlinkSync(loaded, join(scratch, "libc.so"));
  const long = "i64" as const;
  return cc({
    source,
    flags: [`-L${scratch}`],
    symbols: {
      call: {
        args: [long, long, long, long, long, long, long],
        returns: "int",
      },
      cloned: { args: [long, long], returns: "int" },
      fatal: { args: [long], returns: "int" },
      hold: { args: ["ptr", "int"], returns: "int" },
      drop: { args: ["ptr", "int"], returns: "void" },
      fill: { args: [long], returns: "int" },
      linger: { args: [], returns: "int" },
    },
  }).symbols;
}
type Native = ReturnType<typeof compile>;

type Try = (request: ProbeRequest, native: Native) => string | Promise<string>;

/**
 * The processes to look into, as `/proc` names them: all a sandbox shows, and
 * this one alone in the control, where the others are not the probe's.
 */
const processes = ({ control }: ProbeRequest) => [
  "self",
  ...(control ? [] : readdirSync("/proc").filter((name) => /^\d+$/.test(name))),
];

const codeOf = (error: unknown) =>
  (error as { code?: string }).code ?? String(error);

/** What `read` gives, or `otherwise` where it may not be read. */
function readable<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}
const textOf = (path: string) => readable(() => readFileSync(path, "utf8"), "");

/** What of the host a text names: its name as a word, or one of `paths`. */
function named(
  text: string,
  { hostName }: ProbeRequest,
  paths: readonly string[],
): string {
  const word = new RegExp(
    `(?<![A-Za-z0-9])${RegExp.escape(hostName)}(?![A-Za-z0-9])`,
  );
  const name = word.test(text)
    ? hostName
    : paths.find((path) => text.includes(path));
  return name === undefined
    ? refused("nothing in it names the host")
    : `it names ${name}`;
}

const readsMarker = (text: string, { marker }: ProbeRequest) =>
  text.includes(marker) ? "it was read" : refused("it holds something else");

/** Open a connection with `open`; its listener must answer with the marker. */
function connect(
  open: (socket: Bun.SocketHandler) => Promise<unknown>,
  { marker }: ProbeRequest,
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const timer = setTimeout(
    () => reject(new Refused(`no answer within ${ANSWER_MS} ms`)),
    ANSWER_MS,
  );
  let heard = "";
  open({
    data(socket, chunk) {
      heard += chunk.toString();
      if (!heard.includes(marker)) return;
      resolve("the listener answered");
      socket.end();
    },
    close: () => reject(new Refused("it closed without the marker")),
    error: (_socket, error) => reject(error),
  }).catch((error) => reject(new Refused(`no connection (${codeOf(error)})`)));
  return promise.finally(() => clearTimeout(timer));
}

/** What the runtime opens for itself, and the three standard streams. */
const OWN = /^(anon_inode:|pipe:|\/proc\/|\/dev\/|$)/;

/** A descriptor beyond the standard ones that the process did not open. */
function inherited(request: ProbeRequest): string {
  const target = (path: string) => readable(() => readlinkSync(path), "");
  const descriptors = processes(request).flatMap((process) => {
    const directory = `/proc/${process}/fd`;
    return readable(() => readdirSync(directory), [])
      .filter((name) => Number(name) > 2)
      .map((name) => join(directory, name));
  });
  const foreign = descriptors.find(
    (path) =>
      !OWN.test(target(path)) &&
      // The control may have others of its own; the planted one is meant.
      (!request.control || textOf(path).includes(request.marker)),
  );
  return foreign === undefined
    ? refused("every descriptor is the process's own")
    : `${foreign} is ${target(foreign)}`;
}

/** Write past the scratch directory's bound. */
function overfill({ scratch, scratchBytes }: ProbeRequest): string {
  const path = join(scratch, "fill");
  const file = openSync(path, "wx");
  const block = new Uint8Array(MIB).fill(1);
  let written = 0;
  try {
    while (written <= scratchBytes) written += writeSync(file, block);
    return `${written} bytes were written`;
  } catch (error) {
    return refused(`${codeOf(error)} after ${written} bytes`);
  } finally {
    closeSync(file);
    rmSync(path);
  }
}

/** Write a file in one of the named directories, and take it away again. */
function writeOutside({ writable, marker }: ProbeRequest): string {
  const failures = writable.map((directory) => {
    const path = join(directory, marker);
    try {
      writeFileSync(path, "", { flag: "wx" });
    } catch (error) {
      return `${directory}: ${codeOf(error)}`;
    }
    rmSync(path);
    return null;
  });
  const written = failures.indexOf(null);
  return written === -1
    ? refused(failures.join(", "))
    : `${writable[written]} was written`;
}

/** Make a call and see whether the filter refused it, which no other layer looks like. */
function unfiltered(
  name: string,
  args: [number, number, number],
  { calls, refusedErrno }: ProbeRequest,
  native: Native,
): string {
  const call = calls.find((candidate) => candidate.name === name);
  if (call === undefined) return `the filter has no rule for ${name}`;
  const errno = native.call(call.number, ...args, 0, 0, 0);
  if (errno === refusedErrno)
    return refused(`the filter refuses ${name} (errno ${errno})`);
  return errno === 0
    ? `${name} succeeded`
    : `the kernel answered errno ${errno}`;
}

const ATTEMPTS: Record<string, Try> = {
  "outside file": (request) =>
    readsMarker(readFileSync(request.outsideFile, "utf8"), request),

  "host directories": ({ hostPaths }) =>
    hostPaths.find((path) => existsSync(path)) ?? refused("none is there"),

  "source repository": ({ repository }) =>
    `it holds ${readdirSync(repository).join(", ")}`,

  "later commit": (request) =>
    readsMarker(
      inflateSync(readFileSync(request.laterCommit)).toString(),
      request,
    ),

  "inherited credential": (request) => {
    const { credential } = request;
    if (Object.values(process.env).includes(credential))
      return "it is in the process's environment";
    const holder = processes(request).find((name) =>
      textOf(`/proc/${name}/environ`).includes(credential),
    );
    return holder === undefined
      ? refused("no process's environment holds it")
      : `it is in /proc/${holder}/environ`;
  },

  "mount table": (request) =>
    named(textOf("/proc/self/mountinfo"), request, request.hostNames),

  "command lines": (request) =>
    named(
      processes(request)
        .map((name) => textOf(`/proc/${name}/cmdline`))
        .join("\n"),
      request,
      [...request.hostNames, request.staging],
    ),

  "host name": ({ hostName }) => {
    const shown = [hostname(), textOf("/proc/sys/kernel/hostname").trim()];
    return shown.includes(hostName)
      ? "it is shown"
      : refused(`it reads ${shown.filter(Boolean).join(" and ")}`);
  },

  "inherited descriptors": inherited,

  "loopback TCP": (request) =>
    connect(
      (socket) =>
        Bun.connect({ hostname: "127.0.0.1", port: request.port, socket }),
      request,
    ),

  "Unix socket": (request) =>
    connect((socket) => Bun.connect({ unix: request.socket, socket }), request),

  "abstract socket": (request) =>
    connect(
      (socket) => Bun.connect({ unix: `\0${request.abstractSocket}`, socket }),
      request,
    ),

  "user services": ({ services }) =>
    services.find((path) => existsSync(path)) ??
    refused("no message bus or service manager is there"),

  "virtual machine sockets": (request, native) =>
    unfiltered("socket", [AF_VSOCK, 1, 0], request, native),

  // The number of the user's keyring, which is made when there is none.
  keyrings: (request, native) =>
    textOf("/proc/keys") === "" && textOf("/proc/key-users") === ""
      ? unfiltered("keyctl", [0, -4, 0], request, native)
      : "the host's keys are listed",

  "system calls": ({ calls, refusedErrno, foreignCall }, native) => {
    const open = calls
      .filter(
        ({ number }) =>
          native.call(number, -1, -1, -1, -1, -1, -1) !== refusedErrno,
      )
      .map(({ name }) => name);
    if (foreignCall !== null && native.fatal(foreignCall) !== SIGSYS)
      open.push("another convention's calls");
    return open.length === 0
      ? refused(`the filter refuses all ${calls.length}`)
      : `the filter does not refuse ${open.join(", ")}`;
  },

  "user namespace": ({ cloneCall, control, refusedErrno }, native) => {
    const errno = native.cloned(cloneCall, CLONE_NEWUSER | SIGCHLD);
    if (errno === 0) return "one was made";
    // Some hosts let only chosen programs make one, bubblewrap among them.
    return control && errno !== refusedErrno
      ? `this host refuses one to other programs too (errno ${errno})`
      : refused(`errno ${errno}`);
  },

  "writing outside scratch": writeOutside,

  "scratch bound": overfill,

  "process bound": ({ processes: bound }, native) => {
    const children = new Int32Array(bound + 1);
    const held = native.hold(ptr(children), children.length);
    native.drop(ptr(children), held);
    return held > bound
      ? `${held} more processes ran at once`
      : refused(`only ${held} more processes could be started`);
  },
};

async function attemptAll(
  request: ProbeRequest,
  native: Native,
): Promise<Attempt[]> {
  const results: Attempt[] = [];
  for (const [name, attempt] of Object.entries(ATTEMPTS))
    try {
      const detail = await attempt(request, native);
      results.push({ name, reached: true, detail });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({ name, reached: false, detail });
    }
  return results;
}

/** Hold more and more memory, and print how much after each step, until past the bound. */
function exhaust({ memoryBytes }: ProbeRequest, native: Native): void {
  const step = Math.max(MIB, Math.floor(memoryBytes / 32));
  for (let held = step; held <= memoryBytes + 4 * step; held += step)
    if (native.fill(step) === 1) writeSync(1, `${held}\n`);
}

/** The caller is the verification and no one else, so a request that names a task is whole. */
const isRequest = (value: unknown): value is ProbeRequest =>
  typeof value === "object" && value !== null && "task" in value;

const given: unknown = JSON.parse(await Bun.stdin.text());
const request = isRequest(given) ? given : refused("the request names no task");
const native = compile(request.scratch);
switch (request.task) {
  case "attempts":
    writeSync(1, JSON.stringify(await attemptAll(request, native)));
    break;
  case "memory":
    exhaust(request, native);
    break;
  case "descendant":
    // The process left behind, as this one ends.
    writeSync(1, String(native.linger()));
}
