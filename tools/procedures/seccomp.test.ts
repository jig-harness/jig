/**
 * The system call filter, decided by a small interpreter of its compiled
 * program: what the kernel would answer for each call on each architecture,
 * without loading a filter. The numbers are the kernel's own, written out
 * here so a wrong entry in the table cannot agree with itself.
 */
import { describe, expect, test } from "bun:test";
import { Defect } from "../../plugin/shared/outcome.ts";
import { REFUSED_ERRNO, syscallFilter } from "./seccomp.ts";

const X64 = 0xc000003e;
const ARM64 = 0xc00000b7;
const I386 = 0x40000003;
const ARM32 = 0x40000028;

const ALLOW = 0x7fff0000;
const KILL = 0x80000000;
const REFUSE = 0x00050000 | REFUSED_ERRNO;
const NO_SUCH_CALL = 0x00050000 | 38;

interface Call {
  arch: number;
  nr: number;
  args?: readonly number[];
}

/** `struct seccomp_data` for a call: number, architecture, address, six 64-bit arguments. */
function callData({ arch, nr, args = [] }: Call): DataView {
  const data = new DataView(new ArrayBuffer(64));
  data.setUint32(0, nr, true);
  data.setUint32(4, arch, true);
  args.forEach((value, at) => {
    data.setBigUint64(16 + at * 8, BigInt.asUintN(64, BigInt(value)), true);
  });
  return data;
}

/** The action a classic BPF program returns for a call, as the kernel runs it. */
function decide(program: Uint8Array, call: Call): number {
  const code = new DataView(
    program.buffer,
    program.byteOffset,
    program.byteLength,
  );
  const data = callData(call);
  let loaded = 0;
  for (let at = 0; at * 8 < program.byteLength; at++) {
    const operation = code.getUint16(at * 8, true);
    const whenTrue = code.getUint8(at * 8 + 2);
    const whenFalse = code.getUint8(at * 8 + 3);
    const operand = code.getUint32(at * 8 + 4, true);
    const jump = (held: boolean) => {
      at += held ? whenTrue : whenFalse;
    };
    if (operation === 0x20) loaded = data.getUint32(operand, true);
    else if (operation === 0x15) jump(loaded === operand);
    else if (operation === 0x35) jump(loaded >= operand);
    else if (operation === 0x45) jump((loaded & operand) !== 0);
    else if (operation === 0x54) loaded = (loaded & operand) >>> 0;
    else if (operation === 0x06) return operand;
    else throw new Defect(`unknown instruction ${operation.toString(16)}`);
  }
  throw new Defect("the program ran off its end");
}

function programFor(architecture: string): Uint8Array {
  const filter = syscallFilter(architecture);
  if (!filter.ok) throw new Defect(filter.failure.reason);
  return filter.value.program;
}

/** Calls refused whatever their arguments: name, number on x86-64, number on arm64 (`null` where it has no such call). */
const REFUSED: readonly (readonly [string, number, number | null])[] = [
  ["socket", 41, 198],
  ["connect", 42, 203],
  ["bind", 49, 200],
  ["listen", 50, 201],
  ["accept", 43, 202],
  ["accept4", 288, 242],
  ["add_key", 248, 217],
  ["request_key", 249, 218],
  ["keyctl", 250, 219],
  ["ptrace", 101, 117],
  ["process_vm_readv", 310, 270],
  ["process_vm_writev", 311, 271],
  ["pidfd_getfd", 438, 438],
  ["bpf", 321, 280],
  ["perf_event_open", 298, 241],
  ["userfaultfd", 323, 282],
  ["io_uring_setup", 425, 425],
  ["io_uring_enter", 426, 426],
  ["io_uring_register", 427, 427],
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
  ["unshare", 272, 97],
  ["setns", 308, 268],
  ["kexec_load", 246, 104],
  ["kexec_file_load", 320, 294],
  ["init_module", 175, 105],
  ["finit_module", 313, 273],
  ["delete_module", 176, 106],
  ["name_to_handle_at", 303, 264],
  ["open_by_handle_at", 304, 265],
  ["syslog", 103, 116],
  ["inotify_init", 253, null],
  ["inotify_init1", 294, 26],
  ["fanotify_init", 300, 262],
];

/** Calls an ordinary program makes: name, number on x86-64, number on arm64. */
const ORDINARY: readonly (readonly [string, number, number])[] = [
  ["read", 0, 63],
  ["write", 1, 64],
  ["close", 3, 57],
  ["openat", 257, 56],
  ["mmap", 9, 222],
  ["mprotect", 10, 226],
  ["futex", 202, 98],
  ["execve", 59, 221],
  ["wait4", 61, 260],
  ["sendto", 44, 206],
  ["recvfrom", 45, 207],
  ["epoll_create1", 291, 20],
  ["pidfd_open", 434, 434],
  ["exit_group", 231, 94],
];

const ARCHITECTURES = [
  { name: "x64", arch: X64, column: 1 },
  { name: "arm64", arch: ARM64, column: 2 },
] as const;

describe.each(ARCHITECTURES)(
  "the filter for $name",
  ({ name, arch, column }) => {
    const ask = (nr: number, ...args: number[]) =>
      decide(programFor(name), { arch, nr, args });
    const refused = REFUSED.flatMap(([call, ...numbers]) => {
      const number = numbers[column - 1];
      return typeof number === "number" ? [[call, number] as const] : [];
    });

    test.each(refused)(
      "refuses %s with the filter's own errno",
      (_call, nr) => {
        expect(ask(nr)).toBe(REFUSE);
        expect(ask(nr, -1, -1, -1)).toBe(REFUSE);
      },
    );

    test("names every refused call with its number, for the probe to try", () => {
      const filter = syscallFilter(name);
      expect(
        filter.ok &&
          [...filter.value.refused].sort((a, b) =>
            a.name.localeCompare(b.name),
          ),
      ).toEqual(
        refused
          .map(([call, number]) => ({ name: call, number }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    });

    test("lets an ordinary program's calls through", () => {
      for (const row of ORDINARY)
        expect([row[0], ask(row[column])]).toEqual([row[0], ALLOW]);
    });

    test("clone starts processes and threads and no namespace", () => {
      const clone = column === 1 ? 56 : 220;
      const SIGCHLD = 17;
      const THREAD = 0x3d0f00;
      expect(ask(clone, SIGCHLD)).toBe(ALLOW);
      expect(ask(clone, THREAD)).toBe(ALLOW);
      for (const namespace of [
        0x00020000, 0x02000000, 0x04000000, 0x08000000, 0x10000000, 0x20000000,
        0x40000000,
      ])
        expect([namespace, ask(clone, namespace | SIGCHLD)]).toEqual([
          namespace,
          REFUSE,
        ]);
    });

    test("clone3 does not exist, so libc falls back to clone", () => {
      expect(ask(435)).toBe(NO_SUCH_CALL);
    });

    test("socketpair makes Unix pairs alone", () => {
      const socketpair = column === 1 ? 53 : 199;
      expect(ask(socketpair, 1, 1, 0)).toBe(ALLOW);
      for (const family of [2, 10, 16, 30, 40])
        expect([family, ask(socketpair, family, 1, 0)]).toEqual([
          family,
          REFUSE,
        ]);
    });

    test("ioctl cannot type into a terminal, whatever the unused high half holds", () => {
      const ioctl = column === 1 ? 16 : 29;
      const high = 2 ** 33;
      for (const request of [0x5412, 0x541c]) {
        expect(ask(ioctl, 0, request)).toBe(REFUSE);
        expect(ask(ioctl, 0, request + high)).toBe(REFUSE);
      }
      expect(ask(ioctl, 0, 0x5401)).toBe(ALLOW);
    });

    test("ioctl asks no socket about the network devices of where it was made", () => {
      const ioctl = column === 1 ? 16 : 29;
      const devices = [0x8900, 0x8910, 0x8912, 0x8927, 0x8946, 0x89ff];
      const wireless = [0x8b00, 0x8b01, 0x8b1b, 0x8bff];
      // With the direction and size a newer request carries in its high half.
      const sized = [0x80108906, 0xc0108910];
      for (const request of [...devices, ...wireless, ...sized])
        expect([request, ask(ioctl, 1, request)]).toEqual([request, REFUSE]);
      // FIONREAD, FIONBIO, FIOCLEX, TIOCGWINSZ, TCGETS2, FICLONE and the neighbours of both ranges.
      for (const request of [
        ...[0x541b, 0x5421, 0x5451, 0x5413, 0x802c542a, 0x40049409],
        ...[0x88ff, 0x8a00, 0x8aff, 0x8c00, 0x0089, 0x890000],
      ])
        expect([request, ask(ioctl, 1, request)]).toEqual([request, ALLOW]);
    });

    test("the limit on core dumps stays as it was set, and every other limit is the check's", () => {
      const [setrlimit, prlimit] = column === 1 ? [160, 302] : [164, 261];
      const CORE = 4;
      expect(ask(setrlimit, CORE)).toBe(REFUSE);
      expect(ask(prlimit, 0, CORE)).toBe(REFUSE);
      for (const other of [0, 3, 5, 7]) {
        expect(ask(setrlimit, other)).toBe(ALLOW);
        expect(ask(prlimit, CORE, other)).toBe(ALLOW);
      }
    });

    test("a call from another architecture ends the process", () => {
      for (const other of [X64, ARM64, I386, ARM32].filter((a) => a !== arch))
        expect(decide(programFor(name), { arch: other, nr: 1 })).toBe(KILL);
    });
  },
);

test("an x32 number ends the process on x86-64, and the first 64-bit numbers do not", () => {
  const program = programFor("x64");
  expect(decide(program, { arch: X64, nr: 0x40000000 })).toBe(KILL);
  expect(decide(program, { arch: X64, nr: 0x40000000 + 41 })).toBe(KILL);
  expect(decide(program, { arch: X64, nr: 0x3fffffff })).toBe(ALLOW);
});

test("the filter's errno is no errno the refused calls give by themselves", () => {
  // EPERM, ENOENT, ESRCH, EBADF, EACCES, EFAULT, EINVAL, ENOSPC, ENOSYS, ENOTSOCK, EAFNOSUPPORT
  expect([1, 2, 3, 9, 13, 14, 22, 28, 38, 88, 97]).not.toContain(REFUSED_ERRNO);
});

test("an architecture without a table is refused by name", () => {
  const filter = syscallFilter("riscv64");
  expect(filter).toMatchObject({
    ok: false,
    failure: { code: "not-confined" },
  });
  expect(!filter.ok && filter.failure.reason).toContain("riscv64");
});
