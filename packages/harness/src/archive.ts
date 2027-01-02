// Scope: a folder of a release as one file: a plain tar whose bytes depend on
// the folder's files alone. Times, owners, order and modes are fixed, and
// nothing is compressed, so neither the machine nor the version of Bun
// changes it. Reading holds an archive to exactly the bytes this writes for
// what it holds. So a link, a path that leads outside, a file named twice, or
// a mode that the folder's digest would not show is refused before anything
// is unpacked.
import { incompatible, ok, type Outcome } from "./refusal.ts";

const BLOCK = 512;
/** Two empty blocks end an archive. */
const END = BLOCK * 2;

/** A folder's files: each path below it, `/` between its names, with the content. */
export type Files = ReadonlyMap<string, Buffer>;

/** A name that Windows keeps for a device, whatever follows its first dot. */
const DEVICE = /^(?:aux|con|nul|prn|(?:com|lpt)[0-9])(?:\.|$)/i;

/**
 * Names that every file system holds as written: plain ASCII, so none reads
 * two spellings of a letter as one, and nothing that Windows refuses or cuts.
 */
const isPath = (path: string): boolean =>
  path
    .split("/")
    .every(
      (name) =>
        /^[ -~]*[!-~]$/.test(name) &&
        !/["*:<>?\\|]/.test(name) &&
        !name.endsWith(".") &&
        !DEVICE.test(name),
    );

/**
 * A path that some file system cannot hold beside another one of the archive,
 * or undefined: it differs from it only in upper and lower case, or the one is
 * a folder of the other.
 */
function clashing(paths: readonly string[]): string | undefined {
  const files = new Set<string>();
  const folders = new Map<string, string>();
  for (const path of paths) {
    const folded = path.toLowerCase();
    if (files.has(folded) || folders.has(folded)) return path;
    files.add(folded);
    for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
      const folder = path.slice(0, at);
      const known = folders.get(folder.toLowerCase());
      if (files.has(folder.toLowerCase()) || (known ?? folder) !== folder)
        return path;
      folders.set(folder.toLowerCase(), folder);
    }
  }
  return undefined;
}

/** `path` in the header's two fields, split at a slash, or undefined when it is too long. */
function splitPath(path: string): { name: string; prefix: string } | undefined {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
    const prefix = path.slice(0, at);
    const name = path.slice(at + 1);
    if (Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155)
      return { name, prefix };
  }
  return undefined;
}

/** A file is a program when its first line names what runs it: so its mode is no fact of its own. */
export const modeOf = (content: Buffer): number =>
  content.subarray(0, 2).toString("latin1") === "#!" ? 0o755 : 0o644;

/** One file's header (POSIX ustar), or undefined for a path no archive holds. */
function header(path: string, content: Buffer): Buffer | undefined {
  const at = isPath(path) ? splitPath(path) : undefined;
  if (at === undefined) return undefined;
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, offset: number, width: number) =>
    block.write(
      `${value.toString(8).padStart(width - 1, "0")}\0`,
      offset,
      "ascii",
    );
  block.write(at.name, 0, "utf8");
  octal(modeOf(content), 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(content.length, 124, 12);
  octal(0, 136, 12);
  block.write("        ", 148, "ascii");
  block.write("0", 156, "ascii");
  block.write("ustar\x0000", 257, "latin1");
  block.write(at.prefix, 345, "utf8");
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

const padded = (size: number): number => Math.ceil(size / BLOCK) * BLOCK;

/** The archive of these files. */
export function archiveOf(files: Files): Outcome<Buffer> {
  const parts: Buffer[] = [];
  const paths = [...files.keys()].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  const clash = clashing(paths);
  if (clash !== undefined)
    return incompatible(
      `${JSON.stringify(clash)} cannot lie beside another path of the archive on every machine`,
    );
  for (const path of paths) {
    const content = files.get(path) ?? Buffer.alloc(0);
    const head = header(path, content);
    if (head === undefined)
      return incompatible(
        `${JSON.stringify(path)} cannot be a path in an archive`,
      );
    const padding = padded(content.length) - content.length;
    parts.push(head, content, Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(END));
  return ok(Buffer.concat(parts));
}

const field = (block: Buffer, from: number, length: number): string => {
  const bytes = block.subarray(from, from + length);
  const end = bytes.indexOf(0);
  return bytes.toString("utf8", 0, end < 0 ? length : end);
};

/** The files in `archive`, when it is exactly the archive of these files. */
export function filesOf(archive: Buffer): Outcome<Files> {
  const refused = incompatible(
    "the archive is not one that a release holds: it has a link, a path that leads outside, or something its files do not show",
  );
  const files = new Map<string, Buffer>();
  let at = 0;
  while (at + END < archive.length) {
    const block = archive.subarray(at, at + BLOCK);
    const size = field(block, 124, 12);
    if (!/^[0-7]{11}$/.test(size)) return refused;
    const prefix = field(block, 345, 155);
    const from = at + BLOCK;
    const to = from + Number.parseInt(size, 8);
    files.set(
      `${prefix === "" ? "" : `${prefix}/`}${field(block, 0, 100)}`,
      archive.subarray(from, to),
    );
    at = from + padded(to - from);
  }
  const exact = archiveOf(files);
  return exact.ok && exact.value.equals(archive) ? ok(files) : refused;
}
