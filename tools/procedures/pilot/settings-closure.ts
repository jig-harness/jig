/**
 * The modules a historical module needs to load, read at the head of a change
 * from its history alone. They are what a confined run of that code is given,
 * so a package or a file that is not in the repository has no place in it:
 * such an import is a dependency nobody verified, and the run is not made.
 *
 * Only static imports are followed, and an import of a type alone is none. A
 * module that loads another by a computed name, or reads a file by its own
 * place, finds nothing there in the run. It may catch that and go on with
 * another value than it would have had, so a module that is asked itself is
 * refused when its text does either. The modules it imports are not held to
 * that, since many do so in functions the run never calls: what such a module
 * finds missing can go unseen. The same is true of a path relative to the
 * working directory, in any module: the run starts in an empty directory, and
 * a text that is such a path looks like any other.
 */
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import type { History } from "../history.ts";
import { scanStaticImports } from "../resolve/paths.ts";

/** The most modules, and the most bytes of them together. */
const MOST_FILES = 2_000;
const MOST_BYTES = 32 * 1024 * 1024;
const MOST_FILE_BYTES = 2 * 1024 * 1024;
/** How many are read at once: each takes git processes of its own. */
const AT_ONCE = 16;

/** Files by repository path, in the order of their names. */
export type Modules = ReadonlyMap<string, Uint8Array>;

/** The part of a history that modules are read from. */
export type Files = Pick<History, "readFile"> &
  Partial<Pick<History, "readFiles">>;

interface Module {
  path: string;
  bytes: Uint8Array;
  imports: readonly string[];
}

const unavailable = (reason: string) => failed("unavailable", reason);

/** The bytes to look for imports in: the interpreter line a script may start with is no source to the scanner, so it is left blank. */
function scanned(bytes: Uint8Array): Uint8Array {
  if (bytes[0] !== 0x23 || bytes[1] !== 0x21) return bytes;
  const end = bytes.indexOf(0x0a);
  return end < 0 ? new Uint8Array() : bytes.subarray(end);
}

/** A place of the module's own, or a load by anything but one fixed text. Of `import.meta` only `main` tells no place. */
const BY_PLACE =
  /\bimport\.meta\b(?!\.main\b)|\b__(?:dir|file)name\b|\b(?:import|require)\((?!\s*(?:"[^"]*"|'[^']*')\s*[,)])/;

/** The line the transpiler itself puts before a module that calls `require`. */
const ITS_OWN = /^var \{ ?require ?\} ?= ?import\.meta;/m;

/** Why a module that is asked itself cannot be; `null` when it can. Its comments and types do not count. */
function byPlace(path: string, bytes: Uint8Array): string | null {
  const loader = path.endsWith("x") ? "tsx" : "ts";
  const text = attempt("unreadable", `${path} could not be parsed`, () =>
    new Bun.Transpiler({ loader, target: "bun" }).transformSync(scanned(bytes)),
  );
  if (!text.ok) return text.failure.reason.replace(/\n[\s\S]*/, "");
  return BY_PLACE.test(text.value.replace(ITS_OWN, ""))
    ? `${path} finds a file by its own place or a computed name, which is not there in the run`
    : null;
}

function parseModule(
  path: string,
  bytes: Uint8Array,
): Outcome<Module, "unavailable"> {
  const found = scanStaticImports(path, scanned(bytes), "an import", "head");
  return found.ok
    ? ok({ path, bytes, imports: found.value })
    : unavailable(found.failure.reason);
}

async function moduleAt(
  history: Files,
  path: string,
): Promise<Outcome<Module, "unavailable">> {
  const read = await history.readFile("head", path, MOST_FILE_BYTES);
  if (!read.ok)
    return unavailable(
      read.failure.code === "not-found"
        ? `${path} is not there at the head`
        : read.failure.reason,
    );
  const { bytes, truncated } = read.value;
  if (truncated) return unavailable(`${path} is too long to run`);
  return parseModule(path, bytes);
}

function moduleFromBatch(
  path: string,
  entry:
    | Outcome<Uint8Array, "not-found" | "unreadable" | "too-large">
    | undefined,
): Outcome<Module, "unavailable"> {
  if (entry === undefined)
    return unavailable(`${path} is not there at the head`);
  if (!entry.ok) {
    if (entry.failure.code === "not-found")
      return unavailable(`${path} is not there at the head`);
    if (entry.failure.code === "too-large")
      return unavailable(`${path} is too long to run`);
    return unavailable(entry.failure.reason);
  }
  return parseModule(path, entry.value);
}

/** A wave's modules and the bytes they hold. */
interface Wave {
  modules: Module[];
  bytes: number;
}

/** Read a wave through `history.readFiles` in chunks bounded by `MOST_BYTES`. */
async function modulesBatched(
  readFiles: NonNullable<Files["readFiles"]>,
  paths: readonly string[],
  mostBytes: number,
): Promise<Outcome<Wave, "unavailable">> {
  const modules: Module[] = [];
  let bytes = 0;
  // `AT_ONCE * MOST_FILE_BYTES === MOST_BYTES`, so `readFiles` never fails on
  // the aggregate limit; the closure budget is checked as each module arrives.
  for (let at = 0; at < paths.length; at += AT_ONCE) {
    const some = paths.slice(at, at + AT_ONCE);
    const batch = await readFiles("head", some, {
      each: MOST_FILE_BYTES,
      together: MOST_BYTES,
    });
    if (!batch.ok) return unavailable(batch.failure.reason);
    for (const path of some) {
      const parsed = moduleFromBatch(path, batch.value.get(path));
      if (!parsed.ok) return parsed;
      bytes += parsed.value.bytes.length;
      if (bytes > mostBytes)
        return unavailable(`its code is over ${MOST_BYTES} bytes`);
      modules.push(parsed.value);
    }
  }
  return ok({ modules, bytes });
}

/** The modules at `paths`, or the first failure in their order, within `mostBytes`. */
async function modulesAt(
  history: Files,
  paths: readonly string[],
  mostBytes: number,
): Promise<Outcome<Wave, "unavailable">> {
  if (history.readFiles !== undefined)
    return modulesBatched(history.readFiles, paths, mostBytes);
  const modules: Module[] = [];
  let bytes = 0;
  for (let at = 0; at < paths.length; at += AT_ONCE) {
    const some = paths.slice(at, at + AT_ONCE);
    const read = await Promise.all(some.map((path) => moduleAt(history, path)));
    for (const one of read) {
      if (!one.ok) return one;
      bytes += one.value.bytes.length;
      if (bytes > mostBytes)
        return unavailable(`its code is over ${MOST_BYTES} bytes`);
      modules.push(one.value);
    }
  }
  return ok({ modules, bytes });
}

/** Every module that `entries` need to load at the head, themselves included. */
export async function modulesFor(
  history: Files,
  entries: readonly string[],
): Promise<Outcome<Modules, "unavailable">> {
  const files = new Map<string, Uint8Array>();
  let total = 0;
  const asked = new Set(entries);
  let next = [...asked].sort(byCodeUnit);
  while (next.length > 0) {
    if (files.size + next.length > MOST_FILES)
      return unavailable(`its code needs over ${MOST_FILES} modules`);
    const read = await modulesAt(history, next, MOST_BYTES - total);
    if (!read.ok) return read;
    total += read.value.bytes;
    for (const { path, bytes } of read.value.modules) {
      const reason = asked.has(path) ? byPlace(path, bytes) : null;
      if (reason !== null) return unavailable(reason);
      files.set(path, bytes);
    }
    const wanted = new Set(
      read.value.modules.flatMap((module) => module.imports),
    );
    next = [...wanted].filter((path) => !files.has(path)).sort(byCodeUnit);
  }
  return ok(new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))));
}
