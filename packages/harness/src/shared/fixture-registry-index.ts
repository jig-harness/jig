/**
 * A rebuildable name index for the flat fixture store. Registry folders stay
 * authoritative. SQLite serializes admissions across test processes and gives
 * collection a bounded ordered range without sorting the directory each run.
 */
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  type Dir,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  errnoCode,
  failureFields,
  swallow,
} from "../../../../plugin/shared/errors.ts";
import {
  encodeIdentity,
  isOwnIdentity,
  ownIdentity,
  type ProcessIdentity,
} from "../../../../plugin/shared/liveness.ts";
import { log } from "../../../../plugin/shared/log.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";

const FIXTURE_REGISTRY_LIMIT = 100_000;

export function fixtureRegistryLimit(): number {
  const configured = process.env.JIG_TEST_FIXTURE_REGISTRY_LIMIT;
  if (configured === undefined || !/^[1-9][0-9]*$/.test(configured))
    return FIXTURE_REGISTRY_LIMIT;
  const limit = Number(configured);
  return Number.isSafeInteger(limit) ? limit : FIXTURE_REGISTRY_LIMIT;
}

export function testFixtureRegistryRoot(home = homedir()): string {
  return join(home, ".local", "state", "jig", "test-fixtures-v1");
}

const SCHEMA = `
    CREATE TABLE fixture_registry_names (name TEXT PRIMARY KEY COLLATE BINARY) WITHOUT ROWID;
    CREATE TABLE fixture_registry_index (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      witness TEXT,
      count INTEGER NOT NULL DEFAULT 0,
      collection_cursor TEXT,
      admission_cursor TEXT
    );
    INSERT INTO fixture_registry_index (id) VALUES (1);
    CREATE TRIGGER fixture_registry_added AFTER INSERT ON fixture_registry_names BEGIN
      UPDATE fixture_registry_index SET count = count + 1 WHERE id = 1;
    END;
    CREATE TRIGGER fixture_registry_removed AFTER DELETE ON fixture_registry_names BEGIN
      UPDATE fixture_registry_index SET count = count - 1 WHERE id = 1;
    END;
    PRAGMA user_version = 1;
`;

function openIndex(store: string, busyMs: number): Database {
  const file = indexPath(store);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, "a", 0o600));
  const db = new Database(file, { create: false });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs};`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function versionOf(db: Database): number | undefined {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()
    ?.user_version;
}

/** A prior collector wrote the last folder as a JSON string. */
function legacyCursor(store: string): string | null {
  const file = `${store}.cursor`;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 4096) return null;
    const name: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof name === "string" &&
      name !== "" &&
      name !== "." &&
      name !== ".." &&
      !name.includes("/") &&
      !name.includes("\0") &&
      (process.platform !== "win32" || !name.includes("\\"))
      ? name
      : null;
  } catch (error) {
    swallow(
      error,
      "an unreadable legacy fixture cursor starts from the beginning",
    );
    return null;
  }
}

function ensureSchema(db: Database, store: string): void {
  const version = versionOf(db);
  if (version === 0) {
    db.exec(SCHEMA);
    new FixtureNameIndex(db).advance("collection_cursor", legacyCursor(store));
  } else if (version !== 1)
    throw new JigError(
      "fixture-index",
      `Unsupported fixture name index version ${version}`,
    );
}

function indexPath(store: string): string {
  return `${store}.index.sqlite`;
}

/** A top-level creation or removal changes the directory's witness. */
function witness(store: string): string {
  const stat = lstatSync(store, { bigint: true, throwIfNoEntry: false });
  return stat
    ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}`
    : "absent";
}

/** Walk entries with kernel-backed directory buffering; return false when a visitor stopped early. */
export function visitFixtureRegistryNames(
  store: string,
  visit: (name: string) => boolean,
): boolean {
  let dir: Dir;
  try {
    dir = opendirSync(store);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return true;
    throw error;
  }
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync())
      if (visit(entry.name) === false) return false;
    return true;
  } finally {
    dir.closeSync();
  }
}

type Cursor = "collection_cursor" | "admission_cursor";
interface FixtureNamePage {
  names: string[];
  complete: boolean;
  after: string | null;
}

export class FixtureNameIndex {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  count(): number {
    const count = this.db
      .query<{ count: number }, []>(
        "SELECT count FROM fixture_registry_index WHERE id = 1",
      )
      .get()?.count;
    if (count === undefined || !Number.isSafeInteger(count) || count < 0)
      throw new JigError(
        "fixture-index",
        "The index has a missing or invalid registry count",
      );
    return count;
  }

  add(name: string): void {
    this.db
      .query("INSERT OR IGNORE INTO fixture_registry_names (name) VALUES (?)")
      .run(name);
  }

  remove(name: string): void {
    this.db
      .query("DELETE FROM fixture_registry_names WHERE name = ?")
      .run(name);
  }

  page(cursor: Cursor, limit: number): FixtureNamePage {
    // The cursor is a key, so a vanished cursor entry need not be retained.
    const after =
      this.db
        .query<{ value: string | null }, []>(
          `SELECT ${cursor} AS value FROM fixture_registry_index WHERE id = 1`,
        )
        .get()?.value ?? null;
    const size = Math.max(0, Math.ceil(limit));
    const forward = this.db
      .query<{ name: string }, [string, number]>(
        "SELECT name FROM fixture_registry_names WHERE name > ? ORDER BY name LIMIT ?",
      )
      .all(after ?? "", size);
    const wrapped =
      forward.length < size
        ? this.db
            .query<{ name: string }, [string, number]>(
              "SELECT name FROM fixture_registry_names WHERE name <= ? ORDER BY name LIMIT ?",
            )
            .all(after ?? "", size - forward.length)
        : [];
    const names = [...forward, ...wrapped].map(({ name }) => name);
    return { names, complete: names.length === this.count(), after };
  }

  advance(cursor: Cursor, after: string | null): void {
    this.db
      .query(`UPDATE fixture_registry_index SET ${cursor} = ? WHERE id = 1`)
      .run(after);
  }

  advanceCollection(after: string | null, next: string | null): void {
    this.db
      .query(
        "UPDATE fixture_registry_index SET collection_cursor = ? WHERE id = 1 AND collection_cursor IS ?",
      )
      .run(next, after);
  }

  matches(seen: string): boolean {
    return (
      this.db
        .query<{ witness: string | null }, []>(
          "SELECT witness FROM fixture_registry_index WHERE id = 1",
        )
        .get()?.witness === seen
    );
  }

  rebuild(store: string): void {
    this.db.exec("DELETE FROM fixture_registry_names");
    visitFixtureRegistryNames(store, (name) => {
      this.add(name);
      return true;
    });
  }

  record(seen: string): void {
    this.db
      .query("UPDATE fixture_registry_index SET witness = ? WHERE id = 1")
      .run(seen);
  }
}

/**
 * An interrupted update leaves the old witness in SQLite, so the next
 * transaction streams the actual directory once and repairs its index before
 * admitting work. The witness also detects earlier Jig copies or a manual
 * drain changing the flat directory outside this transaction.
 */
export function withFixtureNameIndex<T>(
  store: string,
  use: (index: FixtureNameIndex) => T,
  guard: (body: () => T) => T = (body) => body(),
  busyMs = 10_000,
): Outcome<T> {
  return attempt(
    "fixture-index",
    "Cannot update the fixture registry index",
    () => {
      // This is coordination and derived data for test scratch, not an
      // operational Jig records database. A source checkout also owns fixtures.
      const db = openIndex(store, busyMs);
      try {
        return db
          .transaction(() =>
            guard(() => {
              ensureSchema(db, store);
              const index = new FixtureNameIndex(db);
              index.count();
              const before = witness(store);
              if (!index.matches(before)) {
                index.rebuild(store);
                if (witness(store) !== before)
                  throw new JigError(
                    "fixture-index",
                    "The fixture directory changed during inventory",
                  );
                index.record(before);
              }
              return use(index);
            }),
          )
          .immediate();
      } finally {
        db.close();
      }
    },
  );
}

export function recordFixtureNameChange(
  index: FixtureNameIndex,
  store: string,
): void {
  index.record(witness(store));
}

function indexedCount(store: string): number | null {
  const file = indexPath(store);
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  const db = new Database(file, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000;");
    return db.transaction(() => {
      if (versionOf(db) !== 1) return null;
      const index = new FixtureNameIndex(db);
      const before = witness(store);
      if (!index.matches(before)) return null;
      const count = index.count();
      return witness(store) === before ? count : null;
    })();
  } finally {
    db.close();
  }
}

export function fixtureRegistryUsage(
  store = testFixtureRegistryRoot(),
): Outcome<{ count: number; limit: number }> {
  const counted = attempt(
    "fixture-index",
    "Cannot read the fixture registry size",
    () => {
      const indexed = indexedCount(store);
      if (indexed !== null) return indexed;
      const before = witness(store);
      let count = 0;
      visitFixtureRegistryNames(store, () => {
        count++;
        return true;
      });
      return witness(store) === before ? count : null;
    },
  );
  if (!counted.ok) return counted;
  return counted.value === null
    ? failed(
        "fixture-index",
        "Cannot count the fixture registry while its directory is changing",
      )
    : ok({ count: counted.value, limit: fixtureRegistryLimit() });
}

const DESCRIBE_MS = 250;
/** The size of a store other processes are writing, counted from its names without any lock. */
export function describeFixtureRegistry(
  store = testFixtureRegistryRoot(),
): string {
  let count = 0;
  const deadline = performance.now() + DESCRIBE_MS;
  const counted = attempt("fixture-index", "Cannot count the registry", () =>
    visitFixtureRegistryNames(store, () => {
      count++;
      return performance.now() < deadline;
    }),
  );
  const seen = counted.ok && !counted.value ? `at least ${count}` : count;
  return `the registry holds ${counted.ok ? seen : "an unreadable number of"} registrations against its bound of ${fixtureRegistryLimit()}`;
}

/**
 * Retired registrations move here before anything inside them is removed.
 * The rename is atomic, so a killed removal leaves either the whole
 * registration in the store or a remainder outside it that no longer counts
 * against the limit and that the next collection deletes.
 */
export function retiredFixtureRoot(store: string): string {
  return `${store}.retired`;
}

function retiredFixtureDirectory(store: string): string {
  const path = retiredFixtureRoot(store);
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false)
    throw new JigError(
      "fixture-retirement",
      "Retired fixture storage is not a directory",
    );
  return path;
}

/** Isolate the registration under a unique name outside the store, then delete it. */
export function removeFixtureRegistration(
  registry: string,
  remove = removeIsolatedRegistration,
): void {
  const retired = retiredFixtureDirectory(dirname(registry));
  mkdirSync(retired, { recursive: true, mode: 0o700 });
  const isolated = join(retired, `${basename(registry)}.${randomUUID()}`);
  try {
    renameSync(registry, isolated);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return;
    throw error;
  }
  remove(isolated);
}

function removeIsolatedRegistration(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** Delete what left the store under a lock released since; a failure leaves a remainder for collection. */
export function removeIsolatedRegistrations(paths: string[]): void {
  for (const path of paths) {
    const removed = attempt(
      "fixture-retirement",
      "Cannot remove a retired fixture registration",
      () => removeIsolatedRegistration(path),
    );
    if (!removed.ok) swallow(removed.failure.cause, removed.failure.reason);
  }
}

/**
 * Claims a pending fixture node for this process: the identity its claim
 * holds, written now or by an earlier call of this process (perhaps before
 * its start time settled); `null` when another process holds the claim.
 */
export function claimFixtureIdentity(file: string): string | null {
  const claim = file.replace(/\.json$/, ".claim");
  const identity = encodeIdentity(ownIdentity());
  try {
    writeFileSync(claim, identity, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
    const held = readFileSync(claim, "utf8");
    return isOwnIdentity(held) ? held : null;
  }
  return identity;
}

export function scopeName(root: string): string {
  return `scope-${createHash("sha256").update(resolve(root)).digest("hex")}.json`;
}

export interface FixtureScope {
  root: string;
  registry: string;
  createdAt: string;
  registeredBy: ProcessIdentity;
}

/** Whether `scope` is `root` itself or a scope nested inside it. */
export function withinFixtureRoot(root: string, scope: FixtureScope): boolean {
  const path = relative(root, scope.root);
  return (
    path === "" ||
    (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  );
}

/** After detaching scratch under exclusive admission, retire its scope record.
 * The caller may defer recursive removal of an isolated registration.
 */
export function retireFixtureScope(
  root: string,
  registry: string,
  remove?: (path: string) => void,
): Outcome<void> {
  const scope = scopeName(root);
  return attempt(
    "fixture-retirement",
    "Cannot retire fixture registration",
    () => {
      const others = readdirSync(registry).some(
        (name) => name.startsWith("scope-") && name !== scope,
      );
      if (others) rmSync(join(registry, scope), { force: true });
      else removeFixtureRegistration(registry, remove);
    },
  );
}

/** Up to `limit` remainders an interrupted removal left outside the store. */
export function retiredFixtureRemainders(
  store: string,
  limit: number,
): string[] {
  const retired = retiredFixtureDirectory(store);
  const found: string[] = [];
  visitFixtureRegistryNames(retired, (name) => {
    if (!/\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name))
      return true;
    found.push(join(retired, name));
    return found.length < limit;
  });
  return found;
}

/** Every registered root and the registrations holding it, read once for a proof batch. */
export interface FixtureEnclosureIndex {
  roots: Map<string, Set<string>>;
  /** The roots each registration holds, so retiring one touches only those. */
  held: Map<string, Set<string>>;
  /** The change time of each folder that was read long enough after it to show any later change. */
  settled: Map<string, bigint>;
  /** False when a folder could not be read as a registration, so some root is unknown. */
  complete: boolean;
}
export interface CachedFixtureEnclosure {
  index: FixtureEnclosureIndex;
  witness: StoreWitness | null;
  at: bigint;
}

export function unreadFixtureEnclosure(): FixtureEnclosureIndex {
  return {
    roots: new Map(),
    held: new Map(),
    settled: new Map(),
    complete: false,
  };
}

/** A collector's first read holds no lock; a later one reads only what changed since. */
const ENCLOSURE_MS = 120_000;

function hold(
  index: FixtureEnclosureIndex,
  registry: string,
  roots: Iterable<string>,
): void {
  const own = new Set(roots);
  if (own.size > 0) index.held.set(registry, own);
  for (const root of own) {
    const holders = index.roots.get(root) ?? new Set<string>();
    index.roots.set(root, holders.add(registry));
  }
}

/**
 * Read the roots each registration holds with `read`, which returns null for
 * a folder that is no readable registration. That, or a read past its time
 * bound, leaves the index incomplete rather than guessing. A folder whose
 * change time is the one `previous` settled on keeps what was read then.
 */
export function readFixtureEnclosure(
  store: string,
  read: (registry: string) => string[] | "vanished" | null,
  deadline = performance.now() + ENCLOSURE_MS,
  previous?: FixtureEnclosureIndex,
): FixtureEnclosureIndex {
  const index = { ...unreadFixtureEnclosure(), complete: true };
  const visit = (registry: string): void => {
    // Before the read, so a change during it shows as a later time.
    const changed = lstatSync(registry, {
      bigint: true,
      throwIfNoEntry: false,
    })?.mtimeNs;
    if (changed === undefined) return;
    if (previous?.settled.get(registry) === changed) {
      index.settled.set(registry, changed);
      hold(index, registry, previous.held.get(registry) ?? []);
      return;
    }
    const at = BigInt(currentMs()) * 1_000_000n;
    const roots = read(registry);
    if (roots === "vanished") return;
    if (roots === null) {
      index.complete = false;
      return;
    }
    hold(index, registry, roots);
    if (at - changed > RACY_NS) index.settled.set(registry, changed);
  };
  try {
    const visited = visitFixtureRegistryNames(store, (name) => {
      if (performance.now() > deadline) return false;
      visit(join(store, name));
      return true;
    });
    index.complete &&= visited;
  } catch (error) {
    log.warn("Cannot inspect fixture registration enclosure", {
      store,
      ...failureFields(error),
    });
    index.complete = false;
  }
  return index;
}

/** How long reading every registration folder's change time may take. */
const WITNESS_MS = 30_000;
/** What the store looked like when an index was read: entry count and newest registration-folder change. */
export interface StoreWitness {
  entries: number;
  newestNs: bigint;
}
export const RACY_NS = 2_000_000_000n;
/** Null when the store cannot be summarized inside its time bound. Scope files land by atomic rename, so adding one moves its folder's change time. */
export function storeWitness(store: string): StoreWitness | null {
  try {
    const deadline = performance.now() + WITNESS_MS;
    let newestNs = 0n;
    let entries = 0;
    const complete = visitFixtureRegistryNames(store, (name) => {
      if (performance.now() > deadline) return false;
      entries++;
      const stat = lstatSync(join(store, name), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (stat && stat.mtimeNs > newestNs) newestNs = stat.mtimeNs;
      return true;
    });
    return complete ? { entries, newestNs } : null;
  } catch (error) {
    swallow(
      error,
      "an unreadable store has no witness, so its index is read again",
    );
    return null;
  }
}

/**
 * Account for registrations the caller itself just removed, so the next
 * batch's witness still matches without reading the index again. Removing a
 * folder moves no other folder's change time, and the cached newest time only
 * ever bounds from above, so an external addition still shows as a newer one.
 */
export function withoutRetired(
  cached: CachedFixtureEnclosure,
  retired: string[],
): CachedFixtureEnclosure {
  const gone = new Set(retired);
  for (const registry of gone) {
    for (const root of cached.index.held.get(registry) ?? []) {
      const holders = cached.index.roots.get(root);
      holders?.delete(registry);
      if (holders?.size === 0) cached.index.roots.delete(root);
    }
    cached.index.held.delete(registry);
    cached.index.settled.delete(registry);
  }
  return {
    ...cached,
    witness: cached.witness && {
      ...cached.witness,
      entries: cached.witness.entries - gone.size,
    },
  };
}
