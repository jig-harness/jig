// Scope: the read audit that holds a check to its input model
// (scripts/scope-inputs.ts). Two callers run it: each generated-file check
// (scripts/check-generated-files.ts) and each modelled gate stage that runs
// (scripts/gates-stage-scope.ts, such as `bun run build`). The check runs
// under strace, which records every path any process of the check names to
// the kernel: files opened or probed, directories listed, programs started.
// Each path inside the repository must be one of the check's inputs, or the
// audit reports it, so the model the gate planner skips by is never narrower
// than what the check reads. Linux only (strace); CI runs it on every
// generated-file check and modelled stage it runs.
//
// What counts, per path inside the repository (after resolving symlinks, so
// a read through `node_modules/<workspace link>` counts as the package file
// it reaches):
//   * a file opened, probed or started, existing or not: an input;
//   * a directory listed: every name in it must be an input (a glob such as
//     `dir/*` or `dir/**`), since a file added there changes the listing;
//   * a directory looked up: an input when some input file lies beneath it,
//     which is what keeps it in place;
//   * a path git ignores (node_modules, scratch under .context): not an input,
//     since what installs or writes it is (the global inputs, or the check);
//   * anything under `.git/`: the check reads repository state, which the
//     file model cannot bound, so it is reported.
// A trace the audit cannot read in full (io_uring, which moves file access
// out of the system calls strace sees) is reported too. A call strace loses
// is settled by tracing the check again; the audit vouches for what the runs
// it sees read, not for every possible run of the check.
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  type CheckInputs,
  type GitReadModel,
  inOutputTree,
  GLOBAL_INPUTS,
  isInput,
  type Tree,
} from "./scope-inputs.ts";
import { immutableGitRead } from "./git-read-model.ts";
import { execArgv } from "./strace-argv.ts";

/** A check the audit cannot trace, or a repository it cannot read. */
export class TraceError extends Error {}

/** Set to "1" to run every generated-file check under the read audit. */
export const TRACE_ENV = "JIG_GATES_TRACE_INPUTS";

const SYSCALLS = [
  "%file",
  "getdents",
  "getdents64",
  "fchdir",
  "clone",
  "clone3",
  "fork",
  "vfork",
  "io_uring_setup",
];

/** A traced run of `check`: the command to spawn and where the trace lands. */
export interface TracedCommand<Command = string> {
  command: Command;
  trace: string;
  cleanup(): void;
}

/** The command that runs `check` under strace; throws when it cannot be quoted. */
export function tracedCommand(check: string, bun?: string): TracedCommand;
export function tracedCommand(
  check: string,
  bun: string,
  args: readonly string[],
): TracedCommand<string[]>;
export function tracedCommand(
  check: string,
  bun = process.execPath,
  args?: readonly string[],
): TracedCommand<string | string[]> {
  if (args === undefined && check.includes("'"))
    throw new TraceError(
      `cannot trace a check holding a single quote: ${check}`,
    );
  const dir = mkdtempSync(join(tmpdir(), "jig-trace-"));
  const trace = join(dir, "trace");
  const traceArgs = [
    "strace",
    "-f",
    "-q",
    "-y",
    "-s",
    "65535",
    "-e",
    "signal=none",
    "-e",
    `trace=${SYSCALLS.join(",")}`,
  ];
  const command =
    args === undefined
      ? `${traceArgs.join(" ")} -o '${trace}' -- '${bun}' exec '${check}'`
      : [...traceArgs, "-o", trace, "--", bun, ...args];
  return {
    command,
    trace,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** One path a traced process named. */
export interface Access {
  pid: number;
  /** The arguments the process was started with, when the trace saw its start. */
  argv: string[];
  /** Absolute path, as the process named it resolved against its directory. */
  path: string;
  /** `list` for a directory read, `exec` for a program started, else `use`. */
  how: "use" | "list" | "exec";
}

export interface ParsedTrace {
  accesses: Access[];
  /** Why the trace cannot vouch for every access, when it cannot. */
  blind: string[];
}

const QUOTED = /"((?:[^"\\]|\\.)*)"/g;
/**
 * A path through a process's working or root directory or one of its
 * descriptors: under /proc, or through the /dev links that lead there.
 */
const PROC_INDIRECT =
  /^(?:\/proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/(?:(?:cwd|root)(?:\/|$)|fd\/\d+\/)|\/dev\/(?:fd\/\d+|std(?:in|out|err))\/)/;
const INCOMPLETE_ARGV = (pid: number) =>
  `process ${pid} started a program whose arguments the trace did not show in full`;
const LINE = /^(\d+)\s+(?:<\.\.\. (\w+) resumed>|(\w+)\()(.*)$/;
/**
 * What strace writes for a process whose call it never decoded:
 * `???( <unfinished ...>`, `???( <detached ...>`, `???() = ?`, or the
 * resumed half of such a call, `<... ??? resumed>) = ?`. The call names no
 * path the audit can read, and a process ending says nothing about what the
 * call did first, so the trace is incomplete whatever followed.
 */
const LOST_CALL =
  /^(\d+)\s+(?:\?\?\?\((?: <(?:unfinished|detached) \.\.\.>|\) += \?(?: <unavailable>)?)|<\.\.\. \?\?\? resumed>\) += \?(?: <unavailable>)?)\s*$/;
/** strace can also lose the arguments or result of a call it could name. */
const LOST_NAMED_CALL = /(?: <detached \.\.\.>| += \?(?: <unavailable>)?)\s*$/;
const UNFINISHED = / <unfinished \.\.\.>\s*$/;
/** What strace writes when a process ends: `+++ exited with 0 +++`, `+++ killed by SIGKILL +++`; it names no read. */
const ENDED =
  /^\d+\s+\+\+\+ (?:exited with -?\d+|killed by \w+(?: \(core dumped\))?) \+\+\+\s*$/;
/** How a violation for a lost call begins; the process id follows. */
export const LOST_CALL_PROBLEM = "strace lost a call of process";
/** A path named relative to a descriptor: `AT_FDCWD` bare or annotated, or an annotated descriptor. */
const DIRFD_PATH =
  /(?<!\d)(?:AT_FDCWD(?:<((?:[^>\\]|\\.)*)>)?|-?\d+<((?:[^>\\]|\\.)*)>),\s*"((?:[^"\\]|\\.)*)"/g;
const FD_PATH = /^(\d+)<((?:[^>\\]|\\.)*)>/;
const RESULT = /=\s*(-?\d+)/;

const SIMPLE_ESCAPES: Record<string, number> = {
  n: 10,
  t: 9,
  r: 13,
  v: 11,
  f: 12,
  a: 7,
  b: 8,
};
const ESCAPE_SEQUENCE = /^\\(?:x([0-9a-fA-F]{2})|([0-7]{1,3})|(.))/s;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The text strace's escapes spell, decoded as the bytes they are and then as
 * UTF-8, since a non-ASCII name arrives as several escapes. `unrepresentable`
 * is called when the bytes are not UTF-8, which a JavaScript string cannot
 * name faithfully.
 */
function unquote(text: string, unrepresentable?: () => void): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "\\") {
      const char = String.fromCodePoint(text.codePointAt(i) as number);
      bytes.push(...encoder.encode(char));
      i += char.length;
      continue;
    }
    const sequence = ESCAPE_SEQUENCE.exec(text.slice(i));
    if (!sequence) {
      i += 1;
      continue;
    }
    i += sequence[0].length;
    if (sequence[1] !== undefined) bytes.push(Number.parseInt(sequence[1], 16));
    else if (sequence[2] !== undefined)
      bytes.push(Number.parseInt(sequence[2], 8) & 0xff);
    else {
      const char = sequence[3] as string;
      bytes.push(SIMPLE_ESCAPES[char] ?? char.charCodeAt(0));
    }
  }
  try {
    return utf8.decode(Uint8Array.from(bytes));
  } catch {
    unrepresentable?.();
    return Buffer.from(bytes).toString("latin1");
  }
}

/** The path `path` names from `base`, keeping `..` so the filesystem, not the text, resolves it. */
function named(base: string, path: string): string {
  const joined = posix.isAbsolute(path) ? path : `${base}/${path}`;
  return joined.split("/").includes("..") ? joined : posix.resolve(joined);
}

/** Syscalls whose first quoted argument names a path relative to the process's directory. */
const CWD_RELATIVE =
  /^(?:open|creat|stat|lstat|access|readlink|execve|chdir|mkdir|rmdir|unlink|truncate|statfs|chmod|chown|lchown|utime|utimes|getxattr|lgetxattr|listxattr|llistxattr|setxattr|lsetxattr|removexattr|lremovexattr|mknod|uselib|swapon|swapoff|acct|chroot|pivot_root|umount2|mount|quotactl)$/;
/** Syscalls naming two paths relative to the process's directory. */
const CWD_PAIR = /^(?:rename|link|symlink)$/;

/** Calls the trace keeps that name no path as an argument (`getcwd` returns one). */
const PATHLESS = new Set(["getcwd"]);
const SUCCEEDED = /=\s*0\s*$/;
const INDIRECT = (path: string) =>
  `a process named ${path}, which reaches a file through another process's view`;

/** One line of a strace log: its process, its system call and the rest. */
interface Line {
  pid: number;
  name: string;
  rest: string;
  resumed: boolean;
}

function lineOf(text: string): Line | undefined {
  const match = LINE.exec(text);
  if (!match) return undefined;
  return {
    pid: Number(match[1]),
    name: (match[2] ?? match[3]) as string,
    rest: match[4] as string,
    resumed: match[2] !== undefined,
  };
}

const quotedIn = (text: string, unrepresentable?: () => void) =>
  [...text.matchAll(QUOTED)].map((q) =>
    unquote(q[1] as string, unrepresentable),
  );

/**
 * Reads a strace log line by line, keeping each process's working directory
 * and arguments: a child starts with its parent's, `chdir` and `fchdir`
 * move it, and a successful `execve` gives it its own arguments.
 */
class TraceReader {
  readonly accesses: Access[] = [];
  readonly blind = new Set<string>();
  private readonly cwd = new Map<number, string>();
  private readonly argvOf = new Map<number, string[]>();
  /** For each `execve` still running, how to take its arguments once it succeeds. */
  private readonly pendingArgv = new Map<number, () => void>();
  private first: number | undefined;
  /** Processes whose start the trace has shown: the first, and each fork's child. */
  private readonly started = new Set<number>();
  /** Lines of a child that ran before its parent's fork returned, held until it does. */
  private readonly early = new Map<number, Line[]>();
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private dirOf(pid: number): string {
    return (
      this.cwd.get(pid) ??
      (this.first === undefined
        ? this.root
        : (this.cwd.get(this.first) ?? this.root))
    );
  }

  private argv(pid: number): string[] {
    return this.argvOf.get(pid) ?? [];
  }

  private readonly recorded = new Set<string>();

  /** Decodes strace's escapes, reporting a name that is not UTF-8. */
  private text(text: string): string {
    return unquote(text, () =>
      this.blind.add(
        "a path the audit cannot represent, since it is not UTF-8",
      ),
    );
  }

  private quoted(text: string): string[] {
    return quotedIn(text, () =>
      this.blind.add(
        "a path the audit cannot represent, since it is not UTF-8",
      ),
    );
  }

  private record(pid: number, path: string, how: Access["how"]): void {
    if (PROC_INDIRECT.test(path)) {
      this.blind.add(INDIRECT(path));
      return;
    }
    // A check can name the same file millions of times; one access per
    // process state, path and kind says all the audit needs.
    const argv = this.argv(pid);
    const key = `${pid}\0${how}\0${path}\0${argv.join("\0")}`;
    if (this.recorded.has(key)) return;
    this.recorded.add(key);
    this.accesses.push({ pid, argv, path, how });
  }

  read(line: Line): void {
    if (this.first === undefined) {
      this.first = line.pid;
      this.started.add(line.pid);
      this.cwd.set(line.pid, this.root);
    }
    if (!this.started.has(line.pid)) {
      // A child can run before its parent's fork returns; its directory and
      // arguments are its parent's, known only once the fork returns.
      const held = this.early.get(line.pid) ?? [];
      held.push(line);
      this.early.set(line.pid, held);
      return;
    }
    const special = this.handlers[line.name];
    if (special) special(line);
    else if (line.resumed) this.resumed(line);
    else this.named(line);
  }

  /** A call that names a path: its accesses, or a report that the audit cannot read it. */
  private named(line: Line): void {
    if (line.name === "execve") this.exec(line);
    // Every call the trace keeps takes a path, so one the audit decoded
    // no path from is a form it does not understand, never a pass.
    if (this.atPaths(line) || this.cwdPaths(line)) return;
    if (!PATHLESS.has(line.name) && line.rest.includes('"'))
      this.blind.add(
        `a ${line.name} call whose path the audit could not decode`,
      );
  }

  /** System calls read for what they do to the process, not for a path. */
  private readonly handlers: Record<string, (line: Line) => void> = {
    io_uring_setup: (line) => this.uring(line),
    clone: (line) => this.forked(line),
    clone3: (line) => this.forked(line),
    fork: (line) => this.forked(line),
    vfork: (line) => this.forked(line),
    getdents: (line) => !line.resumed && this.listed(line),
    getdents64: (line) => !line.resumed && this.listed(line),
    fchdir: (line) => !line.resumed && this.fchdir(line),
  };

  private forked({ pid, rest }: Line): void {
    if (rest.includes("<unfinished")) return;
    const child = Number(RESULT.exec(rest.slice(rest.lastIndexOf("=")))?.[1]);
    if (!(child > 0)) return;
    this.cwd.set(child, this.dirOf(pid));
    this.argvOf.set(child, this.argv(pid));
    this.started.add(child);
    const held = this.early.get(child);
    this.early.delete(child);
    for (const line of held ?? []) this.read(line);
  }

  /** An io_uring set up moves file access out of the calls strace sees; a refused probe does not. */
  private uring({ pid, rest }: Line): void {
    if (rest.includes("<unfinished")) {
      this.uringPending.add(pid);
      return;
    }
    this.uringPending.delete(pid);
    const result = Number(
      RESULT.exec(rest.slice(rest.lastIndexOf(") =")))?.[1],
    );
    if (Number.isNaN(result))
      this.blind.add(
        "a process called io_uring_setup, whose result the trace did not show",
      );
    else if (result >= 0) this.blind.add("a process set up io_uring");
  }

  private readonly uringPending = new Set<number>();

  /** Reports the processes whose start the trace never showed. */
  finish(): void {
    if (this.uringPending.size)
      this.blind.add(
        "a process called io_uring_setup, whose result the trace did not show",
      );
    for (const pid of this.early.keys())
      this.blind.add(
        `process ${pid} ran, but the trace never showed which process started it`,
      );
  }

  private resumed({ pid, name, rest }: Line): void {
    const started = this.pendingArgv.get(pid);
    if (name === "execve" && SUCCEEDED.test(rest) && started) started();
    this.pendingArgv.delete(pid);
  }

  private listed({ pid, rest }: Line): void {
    const fd = FD_PATH.exec(rest);
    if (fd) this.record(pid, this.text(fd[2] as string), "list");
  }

  private fchdir({ pid, rest }: Line): void {
    const fd = FD_PATH.exec(rest);
    if (fd && SUCCEEDED.test(rest))
      this.cwd.set(pid, this.text(fd[2] as string));
  }

  private exec({ pid, rest }: Line): void {
    const decoded = execArgv(rest);
    const started = decoded?.map((arg) => this.text(arg)) ?? [];
    const adopt = () => {
      // Arguments shown only in part could read as another, covered
      // command; the process keeps none, so nothing exempts its reads.
      if (!decoded) this.blind.add(INCOMPLETE_ARGV(pid));
      this.argvOf.set(pid, started);
    };
    if (rest.includes("<unfinished")) this.pendingArgv.set(pid, adopt);
    else if (SUCCEEDED.test(rest)) adopt();
  }

  /** Paths named relative to a descriptor (`openat` and the like); false when there are none. */
  private atPaths({ pid, name, rest }: Line): boolean {
    let found = false;
    for (const at of rest.matchAll(DIRFD_PATH)) {
      found = true;
      const annotation = at[1] ?? at[2];
      // A bare AT_FDCWD is the process's own directory.
      const base =
        annotation === undefined ? this.dirOf(pid) : this.text(annotation);
      const path = this.text(at[3] as string);
      if (path === "") continue;
      // Relative to a descriptor that names no directory: the call fails,
      // but the audit cannot tell where it looked, so it says so.
      if (!posix.isAbsolute(path) && !posix.isAbsolute(base))
        this.blind.add(`a process named ${path} relative to ${base}`);
      else
        this.record(
          pid,
          named(base, path),
          name === "execveat" ? "exec" : "use",
        );
    }
    return found;
  }

  /** Paths named relative to the process's working directory; false for a call that names none. */
  private cwdPaths({ pid, name, rest }: Line): boolean {
    const pair = CWD_PAIR.test(name);
    if (!pair && !CWD_RELATIVE.test(name)) return false;
    const paths = this.quoted(rest)
      .slice(0, pair ? 2 : 1)
      .filter(Boolean);
    for (const path of paths)
      this.record(
        pid,
        named(this.dirOf(pid), path),
        name === "execve" ? "exec" : "use",
      );
    if (name === "chdir" && SUCCEEDED.test(rest) && paths[0] !== undefined)
      this.cwd.set(pid, named(this.dirOf(pid), paths[0]));
    return true;
  }
}

/** Match both halves before the reader reorders any early child records. */
function lostNamedCall(
  { pid, name, resumed, rest }: Line,
  unfinished: Map<number, string>,
): boolean {
  const expected = resumed ? name : undefined;
  const lost = LOST_NAMED_CALL.test(rest) || unfinished.get(pid) !== expected;
  if (UNFINISHED.test(rest)) unfinished.set(pid, name);
  else unfinished.delete(pid);
  return lost;
}

/**
 * The accesses a strace log (`-f -y`) records, each resolved against the
 * directory its process stood in: `root` for the first process, inherited by
 * every child it starts.
 */
export function parseTrace(log: string, root: string): ParsedTrace {
  const reader = new TraceReader(root);
  const unread: string[] = [];
  const lostPids = new Set<number>();
  const unfinished = new Map<number, string>();
  for (const text of log.split("\n")) {
    if (!text.trim()) continue;
    const line = lineOf(text);
    if (!line) {
      const lost = LOST_CALL.exec(text);
      if (lost) lostPids.add(Number(lost[1]));
      else if (!ENDED.test(text)) unread.push(text);
      continue;
    }
    if (lostNamedCall(line, unfinished)) lostPids.add(line.pid);
    reader.read(line);
  }
  for (const pid of unfinished.keys()) lostPids.add(pid);
  for (const pid of lostPids)
    reader.blind.add(
      `${LOST_CALL_PROBLEM} ${pid}, so what that call read is unknown`,
    );
  reader.finish();
  if (unread.length)
    reader.blind.add(
      `the trace held ${unread.length} line(s) the audit could not read, the first: ${JSON.stringify(unread[0]?.slice(0, 200))}`,
    );
  return { accesses: reader.accesses, blind: [...reader.blind] };
}

/** A path whose links could not be resolved for a reason other than its absence. */
class Unresolved extends Error {}

/**
 * The real path of `path`, resolving the links of its longest existing
 * prefix. Paths under /proc, /sys and /dev name the auditing process's own
 * view, not the traced one's, so they stay as named. Throws `Unresolved`
 * when a prefix exists but cannot be resolved (a link loop, no permission).
 */
function realPath(path: string): string {
  if (/^\/(?:proc|sys|dev)(?:\/|$)/.test(path)) return path;
  let head = path;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR")
        throw new Unresolved(
          `${path} could not be resolved (${code ?? String(error)})`,
        );
      const parent = posix.dirname(head);
      if (parent === head) return path;
      // A `..` after a name that does not exist is a lookup the kernel
      // refuses; where it would have led is not something to guess.
      if (posix.basename(head) === "..")
        throw new Unresolved(`${path} goes through a missing directory and ..`);
      tail.push(posix.basename(head));
      head = parent;
    }
  }
}

function insideRepo(roots: string[], path: string): string | undefined {
  for (const root of roots) {
    const rel = relative(root, path);
    if (rel === "") return "";
    if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
      return rel.split(sep).join("/");
  }
  return undefined;
}

/** What one audit found: a path outside the model, or why it cannot vouch. */
export interface Violation {
  path: string;
  problem: string;
}

/** Answers whether a repository path not in the tree is one git ignores. */
export type IgnoredBy = (paths: string[]) => Set<string>;

/** Whether a link lies among the directories above `rel` in the repository at `root`. */
function beyondLink(root: string, rel: string): boolean {
  const names = rel.split("/").slice(0, -1);
  let dir = root;
  for (const name of names) {
    dir = join(dir, name);
    try {
      if (lstatSync(dir).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Git's answer for `paths` in the repository at `root`. Git refuses a path
 * beyond a link, so such a spelling is answered here: the audit reads the
 * path it resolves to, which stands for it, so the spelling counts as ignored.
 */
export function gitIgnored(root: string): IgnoredBy {
  return (all) => {
    const linked = all.filter((path) => beyondLink(root, path));
    const paths = all.filter((path) => !linked.includes(path));
    if (!paths.length) return new Set(linked);
    const result = Bun.spawnSync(
      // The repository's ignore files only, as the scope planner reads
      // them: a user's global exclude file is no part of any checkout.
      [
        "git",
        "-C",
        root,
        "-c",
        "core.excludesFile=",
        "check-ignore",
        "--no-index",
        "-z",
        "--stdin",
      ],
      {
        stdin: new TextEncoder().encode(paths.join("\0")),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (result.exitCode !== 0 && result.exitCode !== 1)
      throw new TraceError(
        `git check-ignore exited ${result.exitCode}: ${result.stderr.toString().trim()}`,
      );
    return new Set([
      ...linked,
      ...result.stdout.toString().split("\0").filter(Boolean),
    ]);
  };
}

/**
 * Whether `pattern` matches every name that can appear in the directory
 * `rel`, which sample names cannot show: it must be one of the forms that
 * take the whole directory (or a directory above it).
 */
function coversListing(pattern: string, rel: string): boolean {
  if (pattern === "**" || pattern === "**/*") return true;
  if (
    rel !== "" &&
    (pattern === `${rel}/*` ||
      pattern === `${rel}/**` ||
      pattern === `${rel}/**/*`)
  )
    return true;
  const tree = /^(.+)\/\*\*(?:\/\*)?$/.exec(pattern)?.[1];
  return (
    tree !== undefined &&
    !/[*?[{]/.test(tree) &&
    (rel === tree || rel.startsWith(`${tree}/`))
  );
}

/**
 * Files of a git directory that hold the local environment rather than the
 * revision: configuration, attribute and exclude files, and the links a
 * linked worktree keeps to its repository. The directories themselves are
 * looked up on every git start.
 */
function gitEnvironment(path: string): boolean {
  const name = path.split("/");
  const last = name[name.length - 1] ?? "";
  if (path === "" || path === "worktrees" || /^worktrees\/[^/]+$/.test(path))
    return true;
  const inner = /^worktrees\/[^/]+\//.test(path)
    ? name.slice(2).join("/")
    : path;
  return (
    [
      "config",
      "config.worktree",
      "commondir",
      "gitdir",
      "info/attributes",
      "info/exclude",
    ].includes(inner) ||
    (inner === "info" && last === "info")
  );
}

/** Global options git takes before its subcommand, each with its value. */
const GIT_VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

/**
 * Whether `argv` starts git for work that reads no revision state: comparing
 * two paths outside the index, or asking where the repository is. Its start
 * still looks up HEAD, refs and objects to find the repository; it does not
 * read them.
 */
export function stateFreeGit(argv: readonly string[]): boolean {
  if (!argv.length || posix.basename(argv[0] as string) !== "git") return false;
  let i = 1;
  while (i < argv.length && (argv[i] as string).startsWith("-")) {
    i += GIT_VALUED.has(argv[i] as string) ? 2 : 1;
  }
  const command = argv[i];
  const options = argv.slice(i + 1);
  if (command === "diff") return options.includes("--no-index");
  if (command === "rev-parse")
    return (
      options.length > 0 &&
      options.every((option) =>
        [
          "--show-toplevel",
          "--show-cdup",
          "--show-prefix",
          "--git-dir",
          "--absolute-git-dir",
          "--git-common-dir",
          "--is-inside-work-tree",
        ].includes(option),
      )
    );
  return false;
}

const STATE = "reads git's repository state, which the file model cannot bound";

/** The real and named spellings of each root. */
const spellings = (roots: readonly string[]) => [
  ...new Set(roots.flatMap((dir) => [resolve(dir), realPath(resolve(dir))])),
];

/**
 * The repository paths `trace` touches, each with how, and the git-directory
 * paths read for revision state (by anything but git asked for a state-free
 * command).
 */
function touched(
  trace: ParsedTrace,
  root: string,
  gitDirs: readonly string[],
  git: GitReadModel | undefined,
): {
  paths: { rel: string; how: Access["how"] }[];
  state: Set<string>;
  unresolved: Set<string>;
} {
  const roots = spellings([root]);
  const gitRoots = spellings(gitDirs);
  const seen = new Set<string>();
  const paths: { rel: string; how: Access["how"] }[] = [];
  const state = new Set<string>();
  const place = (access: Access, candidate: string) => {
    const inGit = insideRepo(gitRoots, candidate);
    if (inGit !== undefined) {
      if (
        !gitEnvironment(inGit) &&
        !stateFreeGit(access.argv) &&
        !immutableGitRead(access.argv, git)
      )
        state.add(inGit || ".");
      return;
    }
    const rel = insideRepo(roots, candidate);
    const key = `${access.how}\0${rel}`;
    if (rel === undefined || rel === ".git" || seen.has(key)) return;
    seen.add(key);
    paths.push({ rel, how: access.how });
  };
  const unresolved = new Set<string>();
  for (const access of trace.accesses) {
    let real = access.path;
    try {
      real = realPath(access.path);
    } catch (error) {
      if (!(error instanceof Unresolved)) throw error;
      // Outside the repository and its git directories, a path is the
      // environment's, which no change reaches.
      if (
        insideRepo(roots, access.path) !== undefined ||
        insideRepo(gitRoots, access.path) !== undefined
      )
        unresolved.add(error.message);
    }
    // A path with `..` names what its links lead to, not what its text
    // normalizes to, so only the resolved spelling stands for it.
    const lexical = access.path.split("/").includes("..") ? [] : [access.path];
    for (const candidate of new Set([...lexical, real]))
      place(access, candidate);
  }
  return { paths, state, unresolved };
}

/** Directories holding at least one input file of `tree`. */
function dirsHoldingInputs(tree: Tree, inputs: CheckInputs): Set<string> {
  const dirs = new Set<string>();
  for (const file of tree.files())
    if (isInput(inputs, file))
      for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir))
        dirs.add(dir);
  return dirs;
}

/** What is wrong with listing the directory `rel`, or undefined. */
function listingProblem(rel: string, inputs: CheckInputs): string | undefined {
  if (inputs.listed.has(rel) || inOutputTree(inputs, rel)) return undefined;
  if ([...inputs.globs, ...GLOBAL_INPUTS].some((p) => coversListing(p, rel)))
    return undefined;
  return "lists a directory whose every entry is not an input";
}

/** What is wrong with looking up the directory `rel`, or undefined. */
function lookupProblem(
  rel: string,
  inputs: CheckInputs,
  holding: () => Set<string>,
): string | undefined {
  if (rel === "" || holding().has(rel) || isInput(inputs, rel))
    return undefined;
  return "looks up a directory holding no input";
}

/** What is wrong with one touched path, or undefined. */
function pathProblem(
  rel: string,
  how: Access["how"],
  inputs: CheckInputs,
  tree: Tree,
  holding: () => Set<string>,
): string | undefined {
  if (how === "list") return listingProblem(rel, inputs);
  if (rel === "" || tree.kind(rel) === "dir")
    return lookupProblem(rel, inputs, holding);
  return isInput(inputs, rel) ? undefined : "reads a file that is not an input";
}

/**
 * The paths of `trace` the check's inputs do not cover. `tree` is the
 * working tree the check ran in; `ignored` says which of the other paths git
 * ignores; `gitDirs` are the repository's git directories.
 */
export function auditTrace(
  trace: ParsedTrace,
  inputs: CheckInputs,
  tree: Tree,
  root: string,
  ignored: IgnoredBy,
  gitDirs: readonly string[] = [],
): Violation[] {
  const violations: Violation[] = trace.blind.map((problem) => ({
    path: "",
    problem,
  }));
  if (inputs.unbounded !== undefined) {
    // A check outside ALWAYS_RUN is audited, and its inputs cannot be
    // bounded: nothing says why the check is exempt, so say it is not.
    violations.push({
      path: "",
      problem: `has inputs the model cannot bound (${inputs.unbounded}), so its reads are not held to any`,
    });
    return violations;
  }
  const { paths, state, unresolved } = touched(
    trace,
    root,
    gitDirs,
    inputs.git,
  );
  for (const path of state)
    violations.push({ path: `<git dir>/${path}`, problem: STATE });
  for (const problem of unresolved) violations.push({ path: "", problem });
  const unknown = paths
    .map((p) => p.rel)
    .filter((rel) => rel !== "" && tree.kind(rel) === undefined);
  const ignoredPaths = ignored([...new Set(unknown)]);
  let holding: Set<string> | undefined;
  const lazyHolding = () => {
    holding ??= dirsHoldingInputs(tree, inputs);
    return holding;
  };
  for (const { rel, how } of paths) {
    if (ignoredPaths.has(rel)) continue;
    const problem = pathProblem(rel, how, inputs, tree, lazyHolding);
    if (problem) violations.push({ path: rel || ".", problem });
  }
  return violations;
}

/** How many more times a check is traced when only lost calls kept its trace from being read in full. */
export const LOST_CALL_RETRIES = 2;

/**
 * The exit code of the traced command's first process, as the trace records
 * it; undefined when the trace names no first process or never shows it end
 * (killed, cut off), so the run's result is not known.
 */
export function rootExit(log: string): number | undefined {
  const first = /^(\d+)\s/.exec(log);
  if (!first) return undefined;
  const ended = new RegExp(
    `^${first[1]}\\s+\\+\\+\\+ exited with (-?\\d+) \\+\\+\\+\\s*$`,
    "m",
  ).exec(log);
  return ended ? Number(ended[1]) : undefined;
}

/**
 * `audit()`'s violations, with the traced run repeated (by `rerun`) while
 * every one is a call strace lost. strace loses a call of a thread that dies
 * as it runs, which varies from run to run; a trace that is whole decides
 * the audit, and a call still lost after the retries is reported.
 *
 * `rerun` resolves to why the repeat cannot stand in for the first run (it
 * timed out, was cut off, or ended differently), or to undefined when it ran
 * to the same end. A repeat that cannot stand in is reported with the lost
 * call and ends the retries: the trace of a run that did not complete is no
 * evidence of what the first run read.
 */
export async function auditWithRetries(
  audit: () => Violation[],
  rerun: () => Promise<string | undefined>,
  retries = LOST_CALL_RETRIES,
): Promise<Violation[]> {
  let violations = audit();
  for (
    let attempt = 0;
    attempt < retries &&
    violations.length > 0 &&
    violations.every(
      (v) => v.path === "" && v.problem.startsWith(LOST_CALL_PROBLEM),
    );
    attempt++
  ) {
    const unfit = await rerun();
    if (unfit !== undefined)
      return [
        ...violations,
        {
          path: "",
          problem: `could not be traced again after a lost call: the repeat ${unfit}`,
        },
      ];
    violations = audit();
  }
  return violations;
}

/** The largest trace the audit reads; a check that makes more is reported. */
export const MAX_TRACE_BYTES = 128 * 1024 * 1024;

/** Reads and audits the trace a traced run left. */
export function auditTraceFile(
  file: string,
  inputs: CheckInputs,
  tree: Tree,
  root: string,
  ignored: IgnoredBy = gitIgnored(root),
  gitDirs: readonly string[] = gitDirsOf(root),
  maxBytes = MAX_TRACE_BYTES,
): Violation[] {
  const size = statSync(file).size;
  if (size > maxBytes)
    return [
      {
        path: "",
        problem: `left a trace of ${size} bytes, over the ${maxBytes} the audit reads`,
      },
    ];
  return auditTrace(
    parseTrace(readFileSync(file, "utf8"), resolve(root)),
    inputs,
    tree,
    root,
    ignored,
    gitDirs,
  );
}

/** The repository's git directory and, for a linked worktree, the shared one. */
export function gitDirsOf(root: string): string[] {
  const result = Bun.spawnSync(
    ["git", "-C", root, "rev-parse", "--absolute-git-dir", "--git-common-dir"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0)
    throw new TraceError(
      `git rev-parse exited ${result.exitCode}: ${result.stderr.toString().trim()}`,
    );
  return result.stdout
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((dir) => resolve(root, dir));
}
