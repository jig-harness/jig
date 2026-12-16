/**
 * Finding the system's programs and what a runtime loads, from files and
 * listings made here: no program of the host is started.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  corePatternProblem,
  interpreterOf,
  librariesIn,
  systemProgram,
} from "./system-files.ts";

const scratch = mkdtempSync(join(tmpdir(), "system-files-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The start of a 64-bit ELF program with the given program header types and an interpreter. */
function elf(loader: string | null): Uint8Array {
  const bytes = new Uint8Array(512);
  const view = new DataView(bytes.buffer);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  view.setBigUint64(32, 64n, true);
  view.setUint16(54, 56, true);
  view.setUint16(56, 2, true);
  view.setUint32(64, 6, true);
  view.setUint32(64 + 56, loader === null ? 1 : 3, true);
  const text = new TextEncoder().encode(`${loader ?? ""}\0`);
  view.setBigUint64(64 + 56 + 8, 300n, true);
  view.setBigUint64(64 + 56 + 32, BigInt(text.length), true);
  bytes.set(text, 300);
  return bytes;
}

test("a kernel that hands a crashed program to a listening service is named, since no limit stops it", () => {
  expect(corePatternProblem("@/run/example.socket")).toContain("core_pattern");
  expect(corePatternProblem("@@/run/example.socket\n")).not.toBeNull();
  for (const bounded of ["core\n", "|/usr/lib/example %P\n", "/var/%p", ""])
    expect(corePatternProblem(bounded)).toBeNull();
});

describe("the loader a program names", () => {
  test("is its interpreter header's path", () => {
    expect(interpreterOf(elf("/lib64/ld-linux-x86-64.so.2"))).toBe(
      "/lib64/ld-linux-x86-64.so.2",
    );
  });

  test("is absent from a static program, a script and a cut-off file", () => {
    expect(interpreterOf(elf(null))).toBeNull();
    expect(interpreterOf(new TextEncoder().encode("#!/bin/sh\n"))).toBeNull();
    expect(interpreterOf(elf("/lib/ld.so").subarray(0, 80))).toBeNull();
    expect(interpreterOf(new Uint8Array(0))).toBeNull();
  });
});

describe("the libraries a loader lists", () => {
  test("are the ones it found in the system's directories", () => {
    const listing = [
      "\tlinux-vdso.so.1 (0x00007a618df62000)",
      "\tlibc.so.6 => /usr/lib/x86_64-linux-gnu/libc.so.6 (0x00007a618dc00000)",
      "\tlibm.so.6 => /lib64/libm.so.6 (0x00007a618dada000)",
      "\t/lib64/ld-linux-x86-64.so.2 (0x00007a618df64000)",
      "",
    ].join("\n");
    expect(librariesIn(listing)).toEqual({
      ok: true,
      value: ["/usr/lib/x86_64-linux-gnu/libc.so.6", "/lib64/libm.so.6"],
    });
  });

  test.each([
    ["\tlibssl.so.3 => not found\n", "libssl.so.3"],
    ["\tlibx.so => /home/example/lib/libx.so (0x0000)\n", "libx.so"],
    ["\tlibx.so => /usr/lib/../../home/libx.so (0x0000)\n", "libx.so"],
    ["\tlibc.so => ldd (0x0000)\n", "libc.so"],
  ])("%p is refused by name", (listing, name) => {
    const libraries = librariesIn(listing);
    expect(libraries).toMatchObject({
      ok: false,
      failure: { code: "not-confined" },
    });
    expect(!libraries.ok && libraries.failure.reason).toContain(name);
  });
});

// The rule reads an owner and permission bits, which Windows does not have.
describe.skipIf(process.platform === "win32")("a host program", () => {
  test("is found in the system's directories and never through PATH", () => {
    expect(systemProgram("env")).toMatchObject({ ok: true });
    expect(systemProgram("bun-of-nobody")).toMatchObject({
      ok: false,
      failure: { code: "not-confined" },
    });
  });

  test("that is not root's alone to change is refused", () => {
    const planted = mkdtempSync(join(scratch, "bin-"));
    writeFileSync(join(planted, "tool"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(join(planted, "tool"), join(planted, "link"));
    const owned = statSync(join(planted, "tool")).uid === 0;
    if (owned) chmodSync(join(planted, "tool"), 0o777);
    for (const name of ["tool", "link"]) {
      const found = systemProgram(name, [planted]);
      expect(found).toMatchObject({ ok: false });
      expect(!found.ok && found.failure.reason).toContain(name);
    }
  });
});
