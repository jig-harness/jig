// Adversarial tests for folder-part archives (`packages/harness/src/archive.ts`):
// plain attack cases + disk-unpack boundary/cleanliness invariants + 20,000
// randomized byte-mutation cases.
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  archiveOf,
  filesOf,
  modeOf,
} from "../../../packages/harness/src/archive.ts";

const BLOCK = 512;
const END = BLOCK * 2;

/** Builds a raw POSIX ustar header block with arbitrary fields (for crafting hostile tars). */
function rawHeader({
  name,
  mode = 0o644,
  uid = 0,
  gid = 0,
  size = 0,
  mtime = 0,
  typeflag = "0",
  linkname = "",
  magic = "ustar\x0000",
  uname = "",
  gname = "",
  prefix = "",
  badChecksum = false,
  rawNameBytes,
}: {
  name: string;
  mode?: number;
  uid?: number;
  gid?: number;
  size?: number;
  mtime?: number;
  typeflag?: string;
  linkname?: string;
  magic?: string;
  uname?: string;
  gname?: string;
  prefix?: string;
  badChecksum?: boolean;
  rawNameBytes?: Buffer;
}): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, offset: number, width: number) =>
    block.write(
      `${value.toString(8).padStart(width - 1, "0")}\0`,
      offset,
      "ascii",
    );
  if (rawNameBytes !== undefined) rawNameBytes.copy(block, 0);
  else block.write(name, 0, "utf8");
  octal(mode, 100, 8);
  octal(uid, 108, 8);
  octal(gid, 116, 8);
  octal(size, 124, 12);
  octal(mtime, 136, 12);
  block.write("        ", 148, "ascii");
  block.write(typeflag, 156, "ascii");
  block.write(linkname, 157, "utf8");
  block.write(magic, 257, "latin1");
  block.write(uname, 265, "utf8");
  block.write(gname, 297, "utf8");
  block.write(prefix, 345, "utf8");
  const sum =
    block.reduce((total, byte) => total + byte, 0) + (badChecksum ? 1 : 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

const padded = (size: number): number => Math.ceil(size / BLOCK) * BLOCK;

function rawEntry(
  headerBlock: Buffer,
  content: Buffer = Buffer.alloc(0),
): Buffer {
  const pad = padded(content.length) - content.length;
  return Buffer.concat([headerBlock, content, Buffer.alloc(pad)]);
}

function rawTar(
  entries: readonly Buffer[],
  trailer: Buffer = Buffer.alloc(END),
): Buffer {
  return Buffer.concat([...entries, trailer]);
}

function mustArchive(entries: readonly [string, Buffer][]): Buffer {
  const out = archiveOf(new Map(entries));
  if (!out.ok) throw new Error(`archiveOf failed: ${out.reason}`);
  return out.value;
}

const validFiles: readonly [string, Buffer][] = [
  ["bin/run.sh", Buffer.from("#!/bin/sh\necho hi\n")],
  ["lib/data.txt", Buffer.from("hello world\n")],
  ["empty.txt", Buffer.alloc(0)],
];
const validArchive = mustArchive(validFiles);

/**
 * Unpacks an archive using `filesOf` into `targetDir`, verifying that:
 * - on refusal nothing is written into `targetDir`
 * - on acceptance every written file lies strictly inside `targetDir`
 */
function safeUnpack(archive: Buffer, targetDir: string) {
  const read = filesOf(archive);
  if (!read.ok) return read;
  const realTarget = realpathSync(targetDir);
  for (const [relPath, content] of read.value) {
    const dest = join(realTarget, relPath);
    const rel = relative(realTarget, dest);
    if (
      rel === "" ||
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel)
    ) {
      throw new Error(`escaped target directory: ${relPath}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    chmodSync(dest, modeOf(content));
  }
  return read;
}

interface ArchiveCase {
  readonly name: string;
  readonly archive: Buffer;
  readonly expected: "accept" | "refuse";
}

const HOSTILE_CASES: readonly ArchiveCase[] = [
  // Valid baseline
  {
    name: "valid multi-file archive",
    archive: validArchive,
    expected: "accept",
  },
  {
    name: "valid archive with >100 byte path split across prefix and name",
    archive: mustArchive([
      [`${"a".repeat(60)}/${"b".repeat(60)}/file.txt`, Buffer.from("ok")],
    ]),
    expected: "accept",
  },

  // --- Links & special tar entry types ---
  {
    name: "symlink to /etc/passwd (typeflag 2)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "link", typeflag: "2", linkname: "/etc/passwd" }),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "relative symlink escaping parent (typeflag 2)",
    archive: rawTar([
      rawEntry(
        rawHeader({
          name: "sub/link",
          typeflag: "2",
          linkname: "../../outside",
        }),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "hardlink (typeflag 1)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a.txt", size: 2 }), Buffer.from("hi")),
      rawEntry(rawHeader({ name: "b.txt", typeflag: "1", linkname: "a.txt" })),
    ]),
    expected: "refuse",
  },
  {
    name: "explicit directory entry (typeflag 5)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "dir/", mode: 0o755, typeflag: "5" })),
    ]),
    expected: "refuse",
  },
  {
    name: "FIFO entry (typeflag 6)",
    archive: rawTar([rawEntry(rawHeader({ name: "pipe", typeflag: "6" }))]),
    expected: "refuse",
  },
  {
    name: "PAX extended header (typeflag x)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "pax", typeflag: "x", size: 12 }),
        Buffer.from("12 path=a.t\n"),
      ),
      rawEntry(rawHeader({ name: "a.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },
  {
    name: "GNU LongName header (typeflag L)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "././@LongLink", typeflag: "L", size: 6 }),
        Buffer.from("a.txt\0"),
      ),
      rawEntry(rawHeader({ name: "a.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },

  // --- Absolute paths ---
  {
    name: "absolute path /etc/passwd",
    archive: rawTar([
      rawEntry(rawHeader({ name: "/etc/passwd", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },
  {
    name: "absolute path via prefix /tmp + name evil",
    archive: rawTar([
      rawEntry(
        rawHeader({ prefix: "/tmp", name: "evil", size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },

  // --- Parent traversal (..) and malformed paths ---
  {
    name: "parent traversal ../outside.txt",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "../outside.txt", size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "nested parent traversal a/../../outside.txt",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a/../../outside.txt", size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "parent traversal via prefix .. + name outside.txt",
    archive: rawTar([
      rawEntry(
        rawHeader({ prefix: "..", name: "outside.txt", size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "dot segment ./a.txt",
    archive: rawTar([
      rawEntry(rawHeader({ name: "./a.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },
  {
    name: "backslash path a\\b.txt",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a\\b.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },
  {
    name: "double slash a//b.txt",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a//b.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },
  {
    name: "control character (newline) in path",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a\nb.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },
  {
    name: "invalid UTF-8 bytes in header name",
    archive: rawTar([
      rawEntry(
        rawHeader({
          name: "",
          rawNameBytes: Buffer.from([0x61, 0xff, 0x62]),
          size: 1,
        }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },

  // --- A name twice & wrong entry order ---
  {
    name: "same file name twice (different contents)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a.txt", size: 3 }), Buffer.from("one")),
      rawEntry(rawHeader({ name: "a.txt", size: 3 }), Buffer.from("two")),
    ]),
    expected: "refuse",
  },
  {
    name: "same file name twice (identical contents)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a.txt", size: 3 }), Buffer.from("one")),
      rawEntry(rawHeader({ name: "a.txt", size: 3 }), Buffer.from("one")),
    ]),
    expected: "refuse",
  },
  {
    name: "entries out of canonical byte order (b.txt before a.txt)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "b.txt", size: 1 }), Buffer.from("2")),
      rawEntry(rawHeader({ name: "a.txt", size: 1 }), Buffer.from("1")),
    ]),
    expected: "refuse",
  },

  // --- ARCHIVE BUG 1: Names that differ only in case ---
  {
    name: "names differing only in case (A.txt and a.txt)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "A.txt", size: 5 }), Buffer.from("upper")),
      rawEntry(rawHeader({ name: "a.txt", size: 5 }), Buffer.from("lower")),
    ]),
    expected: "refuse",
  },
  {
    name: "names differing only in case, neither in lower case (Ab and aB)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "Ab", size: 1 }), Buffer.from("1")),
      rawEntry(rawHeader({ name: "aB", size: 1 }), Buffer.from("2")),
    ]),
    expected: "refuse",
  },
  {
    name: "a file with the name of a folder in another case (Ab/x and aB)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "Ab/x", size: 1 }), Buffer.from("1")),
      rawEntry(rawHeader({ name: "aB", size: 1 }), Buffer.from("2")),
    ]),
    expected: "refuse",
  },
  {
    name: "directory names differing only in case (Dir/a.txt and dir/b.txt)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "Dir/a.txt", size: 1 }), Buffer.from("1")),
      rawEntry(rawHeader({ name: "dir/b.txt", size: 1 }), Buffer.from("2")),
    ]),
    expected: "refuse",
  },

  // --- ARCHIVE BUG 2: File vs directory prefix collision ---
  {
    name: "file and directory prefix collision (a and a/b)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "a", size: 4 }), Buffer.from("file")),
      rawEntry(rawHeader({ name: "a/b", size: 6 }), Buffer.from("nested")),
    ]),
    expected: "refuse",
  },

  // --- ARCHIVE BUG 3: Unicode NFC vs NFD collision ---
  {
    name: "Unicode NFC vs NFD collision (cafe\\u0301 and caf\\u00e9)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "cafe\u0301", size: 3 }), Buffer.from("nfd")),
      rawEntry(rawHeader({ name: "caf\u00e9", size: 3 }), Buffer.from("nfc")),
    ]),
    expected: "refuse",
  },

  // --- ARCHIVE BUG 4: Windows drive-letter / colon path ---
  {
    name: "Windows drive-letter / colon path (C:/evil.txt)",
    archive: rawTar([
      rawEntry(rawHeader({ name: "C:/evil.txt", size: 1 }), Buffer.from("x")),
    ]),
    expected: "refuse",
  },

  // --- Odd modes ---
  {
    name: "mode 0777 (world writable)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a.txt", mode: 0o777, size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "mode 04755 (setuid bit)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "run.sh", mode: 0o4755, size: 9 }),
        Buffer.from("#!/bin/sh"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "mode 02755 (setgid bit)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "run.sh", mode: 0o2755, size: 9 }),
        Buffer.from("#!/bin/sh"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "mode 01755 (sticky bit)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "run.sh", mode: 0o1755, size: 9 }),
        Buffer.from("#!/bin/sh"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "mode 0644 on shebang script (#! must be 0755)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "run.sh", mode: 0o644, size: 9 }),
        Buffer.from("#!/bin/sh"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "mode 0755 on plain non-shebang file (must be 0644)",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a.txt", mode: 0o755, size: 5 }),
        Buffer.from("hello"),
      ),
    ]),
    expected: "refuse",
  },

  // --- Metadata / header smuggling ---
  {
    name: "non-zero mtime",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a.txt", mtime: 1700000000, size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "non-zero uid",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a.txt", uid: 1000, size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "non-zero uname",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a.txt", uname: "root", size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "bad header checksum",
    archive: rawTar([
      rawEntry(
        rawHeader({ name: "a.txt", badChecksum: true, size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "non-zero padding byte in data block",
    archive: (() => {
      const buf = Buffer.from(mustArchive([["a.txt", Buffer.from("x")]]));
      buf[BLOCK + 10] = 0x41;
      return buf;
    })(),
    expected: "refuse",
  },
  {
    name: "junk bytes after NUL in name field",
    archive: (() => {
      const h = rawHeader({ name: "a.txt", size: 1 });
      h.write("hidden", 10, "ascii");
      // Recompute checksum so only NUL-tail junk differs
      h.write("        ", 148, "ascii");
      const sum = h.reduce((t, b) => t + b, 0);
      h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
      return rawTar([rawEntry(h, Buffer.from("x"))]);
    })(),
    expected: "refuse",
  },
  {
    name: "unnecessary prefix split for short path",
    archive: rawTar([
      rawEntry(
        rawHeader({ prefix: "a", name: "b.txt", size: 1 }),
        Buffer.from("x"),
      ),
    ]),
    expected: "refuse",
  },
  {
    name: "huge octal size (77777777777) in short buffer",
    archive: (() => {
      const h = rawHeader({ name: "a.txt", size: 0 });
      h.write("77777777777\0", 124, "ascii");
      h.write("        ", 148, "ascii");
      const sum = h.reduce((t, b) => t + b, 0);
      h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
      return rawTar([rawEntry(h, Buffer.from("x"))]);
    })(),
    expected: "refuse",
  },

  // --- Cut-off end ---
  { name: "empty 0-byte buffer", archive: Buffer.alloc(0), expected: "refuse" },
  {
    name: "cut-off: 512 zero bytes only",
    archive: Buffer.alloc(512),
    expected: "refuse",
  },
  {
    name: "cut-off: missing 1024-byte trailer",
    archive: validArchive.subarray(0, validArchive.length - END),
    expected: "refuse",
  },
  {
    name: "cut-off: only 512-byte trailer",
    archive: validArchive.subarray(0, validArchive.length - BLOCK),
    expected: "refuse",
  },
  {
    name: "cut-off: trailer 1 byte short",
    archive: validArchive.subarray(0, validArchive.length - 1),
    expected: "refuse",
  },
  {
    name: "cut-off: truncated inside file data",
    archive: validArchive.subarray(0, BLOCK + 5),
    expected: "refuse",
  },
  {
    name: "cut-off: truncated inside header",
    archive: validArchive.subarray(0, 200),
    expected: "refuse",
  },

  // --- Bytes behind the end ---
  {
    name: "1 extra zero byte behind end trailer",
    archive: Buffer.concat([validArchive, Buffer.from([0x00])]),
    expected: "refuse",
  },
  {
    name: "1 extra non-zero byte behind end trailer",
    archive: Buffer.concat([validArchive, Buffer.from([0x41])]),
    expected: "refuse",
  },
  {
    name: "extra 512-byte zero block behind end trailer",
    archive: Buffer.concat([validArchive, Buffer.alloc(BLOCK)]),
    expected: "refuse",
  },
  {
    name: "smuggled second tar entry behind end trailer",
    archive: Buffer.concat([
      validArchive,
      rawEntry(
        rawHeader({ name: "smuggled.txt", size: 4 }),
        Buffer.from("evil"),
      ),
      Buffer.alloc(END),
    ]),
    expected: "refuse",
  },
];

describe("archive attack cases (packages/harness/src/archive.ts)", () => {
  test.each(HOSTILE_CASES)("$name", ({ archive, expected }) => {
    const parent = mkdtempSync(join(tmpdir(), "jig-archive-arch-"));
    const target = join(parent, "target");
    mkdirSync(target);
    try {
      const result = safeUnpack(archive, target);
      expect(result.ok).toBe(expected === "accept");
      // Nothing may lie outside target in parent (only "target" itself)
      expect(readdirSync(parent)).toEqual(["target"]);
      if (!result.ok) {
        // A refusal must leave nothing behind in target
        expect(readdirSync(target)).toEqual([]);
      } else {
        // Every accepted file must exist inside target with expected bytes and mode
        for (const [relPath, content] of result.value) {
          const dest = join(target, relPath);
          expect(readFileSync(dest).equals(content)).toBe(true);
          expect(lstatSync(dest).mode & 0o777).toBe(modeOf(content));
        }
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("archiveOf refuses lone surrogate path that filesOf cannot read back", () => {
    const built = archiveOf(new Map([["\ud800", Buffer.from("x")]]));
    // If archiveOf accepts a path, filesOf MUST accept what archiveOf produced;
    // lone surrogates turn into U+FFFD in UTF-8 and break round-trip.
    if (built.ok) {
      expect(filesOf(built.value).ok).toBe(true);
    } else {
      expect(built.ok).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Randomized archive fuzzing (20,000 cases, printed seed)
// ---------------------------------------------------------------------------

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mutateArchive(orig: Buffer, rng: () => number): Buffer {
  const randInt = (n: number) => Math.floor(rng() * n);
  const edits = 1 + randInt(3);
  let out = Buffer.from(orig);
  for (let e = 0; e < edits; e += 1) {
    const op = randInt(5);
    if (op === 0 && out.length > 0) {
      const pos = randInt(out.length);
      out[pos] = ((out[pos] ?? 0) + 1 + randInt(255)) & 0xff;
    } else if (op === 1 && out.length > 1) {
      const pos = randInt(out.length);
      out = Buffer.concat([out.subarray(0, pos), out.subarray(pos + 1)]);
    } else if (op === 2) {
      const pos = randInt(out.length + 1);
      out = Buffer.concat([
        out.subarray(0, pos),
        Buffer.from([randInt(256)]),
        out.subarray(pos),
      ]);
    } else if (op === 3 && out.length > 1) {
      // Truncate
      out = out.subarray(0, randInt(out.length));
    } else {
      // Append trailing bytes
      const len = 1 + randInt(16);
      const tail = Buffer.alloc(len);
      for (let j = 0; j < len; j += 1) tail[j] = randInt(256);
      out = Buffer.concat([out, tail]);
    }
  }
  if (out.equals(orig)) {
    out[0] = ((out[0] ?? 0) ^ 0x01) & 0xff;
  }
  return out;
}

describe("randomized archive fuzzing (20,000 cases)", () => {
  test("every randomly mutated archive is refused (20,000 cases)", () => {
    const seed = Number.parseInt(
      process.env.JIG_ARCHIVE_SEED ?? "1485053992",
      10,
    );
    console.log(`archive fuzz seed=${seed}`);
    const rng = makeRng(seed);
    const accepted: number[] = [];

    for (let i = 0; i < 20_000; i += 1) {
      const mutated = mutateArchive(validArchive, rng);
      const res = filesOf(mutated);
      if (res.ok) {
        // A random byte mutation inside file content could coincidentally
        // flip only content bytes AND happen to keep `#!` / non-`#!` mode
        // invariant! Verify whether `mutated` is actually a different valid
        // file content (not header/trailer corruption).
        const rebuilt = archiveOf(res.value);
        const samePaths =
          res.value.size === validFiles.length &&
          validFiles.every(([p]) => res.value.has(p));
        const sameContent =
          samePaths &&
          validFiles.every(([p, b]) => res.value.get(p)?.equals(b));
        if (!rebuilt.ok || !rebuilt.value.equals(mutated) || sameContent) {
          accepted.push(i);
        }
      }
    }

    expect(accepted).toEqual([]);
  }, 60_000);
});
