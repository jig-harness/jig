/**
 * The system call filter of a confined check: a classic BPF program the
 * kernel runs on every call the check makes, whatever namespaces it is in. It
 * closes what namespaces leave open (virtual machine sockets, the host's
 * keyrings, the devices behind a socket made outside) and the calls that would build a way out (new namespaces, mounts,
 * tracing, loading code into the kernel).
 *
 * A refused call fails with `REFUSED_ERRNO`, an error none of these calls gives
 * by itself, so a probe can tell that the filter refused it and not another
 * layer. A call made through another architecture's interface, where the same
 * number means another call, ends the process. Only x86-64 and arm64 have a
 * table; every other architecture is refused, never left unfiltered.
 */
import { failed, ok, type Outcome } from "../../plugin/shared/outcome.ts";

/** ENOANO, "No anode": the kernel gives it for no call in the table. */
export const REFUSED_ERRNO = 55;

/** ENOSYS: the call does not exist. libc then makes threads and processes through `clone`, whose flags the filter can read. */
const ENOSYS = 38;

/** Calls refused whatever their arguments: the name, its number on x86-64 and on arm64, `null` where there is no such call. */
const REFUSED: readonly (readonly [string, number, number | null])[] = [
  // Every socket, so no protocol family is reachable. A pair made by
  // `socketpair` serves a child's standard streams. One made for datagrams
  // can still send to a Unix address: that nothing of the host listens at any
  // is the mount and network namespaces' doing, not this filter's.
  ["socket", 41, 198],
  ["connect", 42, 203],
  ["bind", 49, 200],
  ["listen", 50, 201],
  ["accept", 43, 202],
  ["accept4", 288, 242],
  // Keyrings belong to the user, not to a namespace.
  ["add_key", 248, 217],
  ["request_key", 249, 218],
  ["keyctl", 250, 219],
  // Another process's memory and descriptors.
  ["ptrace", 101, 117],
  ["process_vm_readv", 310, 270],
  ["process_vm_writev", 311, 271],
  ["pidfd_getfd", 438, 438],
  // Kernel interfaces with a history of escapes and no use in a check.
  ["bpf", 321, 280],
  ["perf_event_open", 298, 241],
  ["userfaultfd", 323, 282],
  ["io_uring_setup", 425, 425],
  ["io_uring_enter", 426, 426],
  ["io_uring_register", 427, 427],
  // Mounts: made, moved or listed.
  ["mount", 165, 40],
  ["umount2", 166, 39],
  ["pivot_root", 155, 41],
  ["chroot", 161, 51],
  ["open_tree", 428, 428],
  ["open_tree_attr", 467, 467],
  ["move_mount", 429, 429],
  ["fsopen", 430, 430],
  ["fsconfig", 431, 431],
  ["fsmount", 432, 432],
  ["fspick", 433, 433],
  ["mount_setattr", 442, 442],
  ["statmount", 457, 457],
  ["listmount", 458, 458],
  // Namespaces, besides the flags of `clone`.
  ["unshare", 272, 97],
  ["setns", 308, 268],
  // Code for the kernel.
  ["kexec_load", 246, 104],
  ["kexec_file_load", 320, 294],
  ["init_module", 175, 105],
  ["finit_module", 313, 273],
  ["delete_module", 176, 106],
  // A file by its handle, past every mount.
  ["name_to_handle_at", 303, 264],
  ["open_by_handle_at", 304, 265],
  // The kernel's log, which names the host.
  ["syslog", 103, 116],
  // Watches on files, whose number is bounded for the user on the whole host.
  ["inotify_init", 253, null],
  ["inotify_init1", 294, 26],
  ["fanotify_init", 300, 262],
];

/** Calls the filter decides by an argument, and `clone3`, which keeps its flags in memory the filter cannot read. */
interface DecidedCalls {
  clone: number;
  clone3: number;
  ioctl: number;
  socketpair: number;
  setrlimit: number;
  prlimit: number;
}

interface Architecture {
  /** The kernel's name for the calling convention (`AUDIT_ARCH_*`). */
  audit: number;
  /** The first number of another convention that shares `audit`: x32 on x86-64. */
  foreignFrom?: number;
  column: 1 | 2;
  decided: DecidedCalls;
}

const ARCHITECTURES: Readonly<Record<string, Architecture>> = {
  x64: {
    audit: 0xc000003e,
    foreignFrom: 0x40000000,
    column: 1,
    decided: {
      ...{ clone: 56, clone3: 435, ioctl: 16, socketpair: 53 },
      ...{ setrlimit: 160, prlimit: 302 },
    },
  },
  arm64: {
    audit: 0xc00000b7,
    column: 2,
    decided: {
      ...{ clone: 220, clone3: 435, ioctl: 29, socketpair: 199 },
      ...{ setrlimit: 164, prlimit: 261 },
    },
  },
};

/** `CLONE_NEWNS`, `NEWCGROUP`, `NEWUTS`, `NEWIPC`, `NEWUSER`, `NEWPID` and `NEWNET`. */
const NAMESPACE_FLAGS = 0x7e020000;
const AF_UNIX = 1;
/** `TIOCSTI` and `TIOCLINUX`: type into a terminal as if a person had. */
const TERMINAL_INPUT = [0x5412, 0x541c] as const;
/**
 * The second byte of a request names the kind of device it is for. These two
 * are a socket's: its network's devices and routes, and the wireless ones.
 * They answer for the network the socket was made in, whoever holds it.
 */
const REQUEST_KIND = 0xff00;
const SOCKET_REQUESTS = [0x8900, 0x8b00] as const;
/** `RLIMIT_CORE`. The launch sets the one value that keeps a crash from starting a program of the host, and a process may always lower its own. */
const CORE_LIMIT = 4;

// What a program returns for a call.
const ALLOW = 0x7fff0000;
const KILL_PROCESS = 0x80000000;
const fail = (errno: number) => 0x00050000 | errno;

// Where the kernel puts a call's parts (`struct seccomp_data`). The calls
// decided here read their argument as a 32-bit number, so its low half is the
// whole of it: a check of the high half would let a caller hide behind it.
const CALL_NUMBER = 0;
const ARCHITECTURE = 4;
const argument = (index: number) => 16 + index * 8;

/** One instruction: the operation, how many to skip when it holds and when it does not, its operand. */
type Instruction = readonly [number, number, number, number];
const load = (offset: number): Instruction => [0x20, 0, 0, offset];
const answer = (action: number): Instruction => [0x06, 0, 0, action];
const EQUAL = 0x15;
const AT_LEAST = 0x35;
const ANY_BIT = 0x45;
/** Keep only the bits of `mask` in the loaded value. */
const keep = (mask: number): Instruction => [0x54, 0, 0, mask];

/** `action` when the loaded value compares to `operand`, else on to the next instruction. */
const when = (
  comparison: number,
  operand: number,
  action: number,
): Instruction[] => [[comparison, 0, 1, operand], answer(action)];

/** For the call `number` alone: load an argument, then `decide`, which must answer. */
function decideBy(
  number: number,
  index: number,
  decide: Instruction[],
): Instruction[] {
  return [
    [EQUAL, 0, decide.length + 1, number],
    load(argument(index)),
    ...decide,
  ];
}

/** The calls of `REFUSED` this architecture has. */
const refusedOn = ({ column }: Architecture) =>
  REFUSED.flatMap((row) => {
    const number = row[column];
    return number === null ? [] : [{ name: row[0], number }];
  });

function instructions(architecture: Architecture): Instruction[] {
  const { audit, foreignFrom, decided } = architecture;
  const refuse = fail(REFUSED_ERRNO);
  return [
    load(ARCHITECTURE),
    [EQUAL, 1, 0, audit],
    answer(KILL_PROCESS),
    load(CALL_NUMBER),
    ...(foreignFrom === undefined
      ? []
      : when(AT_LEAST, foreignFrom, KILL_PROCESS)),
    ...refusedOn(architecture).flatMap(({ number }) =>
      when(EQUAL, number, refuse),
    ),
    ...when(EQUAL, decided.clone3, fail(ENOSYS)),
    ...decideBy(decided.clone, 0, [
      ...when(ANY_BIT, NAMESPACE_FLAGS, refuse),
      answer(ALLOW),
    ]),
    ...decideBy(decided.socketpair, 0, [
      ...when(EQUAL, AF_UNIX, ALLOW),
      answer(refuse),
    ]),
    ...decideBy(decided.ioctl, 1, [
      ...TERMINAL_INPUT.flatMap((request) => when(EQUAL, request, refuse)),
      keep(REQUEST_KIND),
      ...SOCKET_REQUESTS.flatMap((kind) => when(EQUAL, kind, refuse)),
      answer(ALLOW),
    ]),
    ...decideBy(decided.setrlimit, 0, [
      ...when(EQUAL, CORE_LIMIT, refuse),
      answer(ALLOW),
    ]),
    ...decideBy(decided.prlimit, 1, [
      ...when(EQUAL, CORE_LIMIT, refuse),
      answer(ALLOW),
    ]),
    answer(ALLOW),
  ];
}

/** The program as the kernel and bubblewrap read it: 8 bytes an instruction, little-endian on both architectures. */
function assemble(program: readonly Instruction[]): Uint8Array {
  const bytes = new DataView(new ArrayBuffer(program.length * 8));
  program.forEach(([operation, held, not, operand], at) => {
    bytes.setUint16(at * 8, operation, true);
    bytes.setUint8(at * 8 + 2, held);
    bytes.setUint8(at * 8 + 3, not);
    bytes.setUint32(at * 8 + 4, operand, true);
  });
  return new Uint8Array(bytes.buffer);
}

export interface SyscallFilter {
  program: Uint8Array;
  /** The calls refused whatever their arguments, for a probe to try. */
  refused: readonly { name: string; number: number }[];
  /** The numbers a probe makes the conditional calls by. */
  decided: DecidedCalls;
  /** The first number of another calling convention, whose calls end the process; `null` where there is none. */
  foreignFrom: number | null;
}

/** The filter for `architecture`, as `process.arch` names it. */
export function syscallFilter(
  architecture: string,
): Outcome<SyscallFilter, "not-confined"> {
  const known = Object.hasOwn(ARCHITECTURES, architecture)
    ? ARCHITECTURES[architecture]
    : undefined;
  if (known === undefined)
    return failed(
      "not-confined",
      `there is no system call filter for the ${architecture} architecture`,
    );
  return ok({
    program: assemble(instructions(known)),
    refused: refusedOn(known),
    decided: known.decided,
    foreignFrom: known.foreignFrom ?? null,
  });
}
