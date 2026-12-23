/** Durable fixture membership. An opaque launch never becomes a completion witness. */
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  type Dirent,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  exclusiveFixtureGcLock,
  retryFixtureGcAdmission,
  sharedFixtureGcLock,
} from "./gc-lock.ts";
import {
  decodeIdentity,
  encodeIdentity,
  judge,
  isAliveSync,
  ownIdentity,
  type ProcessIdentity,
} from "../../../../plugin/shared/liveness.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../plugin/shared/process-table.ts";
import { SCRATCH_OWNER_FILE } from "./scratch-owner.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { failureFields, swallow } from "../../../../plugin/shared/errors.ts";
import { log } from "../../../../plugin/shared/log.ts";
import {
  currentIso,
  currentMs,
  parseMs,
} from "../../../../plugin/shared/time.ts";
import {
  fixtureRegistryLimit,
  type FixtureNameIndex,
  recordFixtureNameChange,
  removeFixtureRegistration,
  scopeName,
  testFixtureRegistryRoot,
  visitFixtureRegistryNames,
  withFixtureNameIndex,
} from "./fixture-registry-index.ts";

export {
  retireFixtureScope,
  testFixtureRegistryRoot,
} from "./fixture-registry-index.ts";

export const FIXTURE_REGISTRY_ENV = "JIG_TEST_FIXTURE_REGISTRY";
export const FIXTURE_NODE_ENV = "JIG_TEST_FIXTURE_NODE";
export interface FixtureMembership {
  registry: string;
  node: string;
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
type NodeRecord = {
  version: 1;
  state: "registered" | "pending" | "opaque";
  parent: string | null;
  identity?: string;
  opaqueReason?: "native" | "prior-work";
};
export type FixtureProof = {
  state: "dead" | "live" | "unverified";
  reason: string;
};
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_RECORDS = 100_000;
const MAX_RECORD_BYTES = 64 * 1024;
function nodePath(membership: FixtureMembership): string {
  return join(membership.registry, "nodes", `${membership.node}.json`);
}
function publish(file: string, value: unknown): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
/** A child keeps its parent's machine store even when its fixture changes HOME. */
function fixtureLockRoot(store: string): string {
  return join(dirname(store), "gc-locks");
}
function inFixtureAdmission<T>(registry: string, action: () => T): T {
  const release = sharedFixtureGcLock(fixtureLockRoot(dirname(registry)));
  try {
    return action();
  } finally {
    release();
  }
}
function admitted<T>(registry: string, action: () => T): Outcome<T> {
  return attempt("fixture-registration", "Cannot register test fixture", () =>
    inFixtureAdmission(registry, action),
  );
}
const ADMISSION_PAGE = 128;
const ADMISSION_HEADROOM = 64;
const ADMISSION_MS = 5000;

/** Register outside disposable scratch, so a surviving child cannot erase membership by recreating its root. */
export function registerFixtureScope(
  root: string,
  inherited?: FixtureMembership,
  store = testFixtureRegistryRoot(),
): Outcome<FixtureMembership> {
  if (inherited)
    return admitted(inherited.registry, () => {
      writeFixtureScope(root, inherited, false);
      return inherited;
    });
  const membership = {
    registry: join(store, randomUUID()),
    node: randomUUID(),
  };
  const indexed = retryFixtureGcAdmission(() =>
    withFixtureNameIndex(
      store,
      (index): Outcome<FixtureMembership> => {
        const limit = fixtureRegistryLimit();
        if (index.count() === limit) makeFixtureRoom(store, limit, index);
        if (index.count() >= limit)
          return failed(
            "fixture-registry-full",
            `The fixture registry holds ${index.count()} registrations against its bound of ${limit}, with no reusable slot available; run jig gc --collect`,
          );
        writeFixtureScope(root, membership, true);
        index.add(basename(membership.registry));
        recordFixtureNameChange(index, store);
        return ok(membership);
      },
      (body) => exclusiveFixtureGcLock(fixtureLockRoot(store), body),
    ),
  );
  return indexed.ok ? indexed.value : indexed;
}

function writeFixtureScope(
  root: string,
  membership: FixtureMembership,
  fresh: boolean,
): void {
  try {
    if (fresh) {
      mkdirSync(join(membership.registry, "nodes"), {
        recursive: true,
        mode: 0o700,
      });
      publish(nodePath(membership), {
        version: 1,
        state: "registered",
        parent: null,
        identity: encodeIdentity(ownIdentity()),
      } satisfies NodeRecord);
    }
    publish(join(membership.registry, scopeName(root)), {
      version: 1,
      root: resolve(root),
      createdAt: currentIso(),
      registeredBy: encodeIdentity(ownIdentity()),
    });
  } catch (error) {
    if (fresh) deleteFixtureRegistration(membership.registry, true);
    throw error;
  }
}

function makeFixtureRoom(
  store: string,
  limit: number,
  index: FixtureNameIndex,
): void {
  const { names } = index.page("admission_cursor", ADMISSION_PAGE);
  const deadline = performance.now() + ADMISSION_MS;
  let enclosure: FixtureEnclosureIndex | undefined;
  const enclosing = () =>
    (enclosure ??= fixtureEnclosureIndex(store, deadline));
  for (const name of names) {
    if (performance.now() >= deadline) break;
    index.advance("admission_cursor", name);
    const registry = join(store, name);
    const proof = fixtureRetirementProof(
      registry,
      (identity) => isAliveSync(identity, undefined, deadline),
      enclosing,
    );
    if (proof.state !== "dead") {
      // Keep the conservative refusal, but say why a probe could not prove it.
      if (proof.state === "unverified")
        log.warn("Cannot prove a fixture registration retired", {
          registry,
          reason: proof.reason,
        });
      continue;
    }
    if (!deleteFixtureRegistration(registry, true).ok) continue;
    index.remove(name);
    if (index.count() <= Math.max(0, limit - ADMISSION_HEADROOM)) break;
  }
  if (index.count() < limit) recordFixtureNameChange(index, store);
}
/** This pending edge must land before the spawn. A missed acknowledgement keeps the whole tree unverified. */
export function beginFixtureLaunch(
  parent: FixtureMembership,
  participating: boolean,
  opaqueReason: "native" | "prior-work" = "native",
): Outcome<FixtureMembership> {
  return admitted(parent.registry, () => {
    const node = randomUUID();
    publish(nodePath({ registry: parent.registry, node }), {
      version: 1,
      state: participating ? "pending" : "opaque",
      parent: parent.node,
      ...(participating ? {} : { opaqueReason }),
    } satisfies NodeRecord);
    return { registry: parent.registry, node };
  });
}
/** A child acknowledges itself before its fixture program runs; parent exit is never an acknowledgement. */
export function acknowledgeFixtureLaunch(
  membership: FixtureMembership,
): Outcome<boolean> {
  const acknowledged = admitted(membership.registry, () => {
    const file = nodePath(membership);
    const record = nodeRecord(file);
    const identity = encodeIdentity(ownIdentity());
    if (record?.state === "opaque") return "opaque" as const;
    if (record?.state === "registered") return record.identity === identity;
    if (record?.state !== "pending") return false;
    if (!claimFixtureIdentity(file, identity)) return false;
    publish(file, {
      ...record,
      state: "registered",
      identity,
    });
    return true;
  });
  if (!acknowledged.ok) return acknowledged;
  if (acknowledged.value === "opaque") return ok(false);
  return acknowledged.value
    ? ok(true)
    : failed(
        "fixture-acknowledgement",
        "fixture acknowledgement is invalid or belongs to another process",
      );
}
function claimFixtureIdentity(file: string, identity: string): boolean {
  const claim = file.replace(/\.json$/, ".claim");
  try {
    writeFileSync(claim, identity, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readFileSync(claim, "utf8") === identity;
  }
  return true;
}
function regular(file: string): boolean {
  const stat = lstatSync(file);
  return stat.isFile() && stat.size <= MAX_RECORD_BYTES;
}
function readRecord(file: string): string | null {
  if (!regular(file)) return null;
  return readFileSync(file, "utf8");
}
function nodeState(value: unknown): value is NodeRecord["state"] {
  return value === "registered" || value === "pending" || value === "opaque";
}
function opaqueKind(value: unknown): value is NodeRecord["opaqueReason"] {
  return value === undefined || value === "native" || value === "prior-work";
}
function nodeRecord(file: string): NodeRecord | null {
  const text = readRecord(file);
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || value.version !== 1) return null;
  const { state, parent, identity, opaqueReason } = value;
  if (!nodeState(state)) return null;
  if (!(parent === null || typeof parent === "string")) return null;
  if (identity !== undefined && typeof identity !== "string") return null;
  if (!opaqueKind(opaqueReason)) return null;
  return {
    version: 1,
    state,
    parent,
    ...(typeof identity === "string" ? { identity } : {}),
    ...(opaqueReason ? { opaqueReason } : {}),
  };
}
function scopeRecord(file: string, registry: string): FixtureScope | null {
  const text = readRecord(file);
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || value.version !== 1) return null;
  const { root, createdAt } = value;
  const registeredBy = decodeIdentity(value.registeredBy);
  if (typeof root !== "string" || !isAbsolute(root)) return null;
  if (typeof createdAt !== "string" || !Number.isFinite(parseMs(createdAt)))
    return null;
  return registeredBy === null
    ? null
    : { root, registry, createdAt, registeredBy };
}
interface ScanBudget {
  deadline: number;
  count: number;
}
function within(budget: ScanBudget): boolean {
  return ++budget.count <= MAX_RECORDS && currentMs() <= budget.deadline;
}
type ScopeEntry = { kind: "skip" } | { kind: "scope"; scope: FixtureScope };
function scopeIndexEntry(registry: string, entry: Dirent): ScopeEntry | null {
  const name = entry.name;
  if (name === "nodes" || name === "startup") {
    return entry.isDirectory() ? { kind: "skip" } : null;
  }
  if (name.endsWith(".tmp") && entry.isFile()) return { kind: "skip" };
  if (!name.startsWith("scope-") || !name.endsWith(".json")) return null;
  const record = scopeRecord(join(registry, name), registry);
  if (!record || name !== scopeName(record.root)) return null;
  return { kind: "scope", scope: record };
}
function registryScopes(
  registry: string,
  budget: ScanBudget,
): FixtureScope[] | null {
  const scopes: FixtureScope[] = [];
  for (const entry of readdirSync(registry, { withFileTypes: true })) {
    if (!within(budget)) return null;
    const parsed = scopeIndexEntry(registry, entry);
    if (!parsed) return null;
    if (parsed.kind === "scope") scopes.push(parsed.scope);
  }
  return scopes;
}
/** Inventory is independent of the scratch root, which a child may have removed and recreated. */
export function fixtureScopeInventory(
  store = testFixtureRegistryRoot(),
  deadline = currentMs() + 5000,
): Outcome<FixtureScope[]> {
  const read = attempt(
    "fixture-inventory",
    "Cannot inventory fixture registrations",
    () => {
      const budget = { deadline, count: 0 };
      let entries: Dirent[];
      try {
        entries = readdirSync(store, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const scopes: FixtureScope[] = [];
      for (const entry of entries) {
        if (!within(budget)) return null;
        if (!entry.isDirectory()) return null;
        const found = registryScopes(join(store, entry.name), budget);
        if (!found) return null;
        scopes.push(...found);
      }
      return scopes;
    },
  );
  return !read.ok
    ? read
    : read.value === null
      ? failed(
          "fixture-inventory",
          "Fixture inventory is malformed or exceeded its bounded scan",
        )
      : ok(read.value);
}
/** One registry folder as a page reads it, never as the strict inventory's all-or-nothing read. */
export interface FixtureRegistration {
  registry: string;
  scopes: FixtureScope[];
}
export interface FixtureRegistryPage {
  registrations: FixtureRegistration[];
  /** Folders that are not readable registrations, each with why. */
  malformed: { registry: string; reason: string }[];
  /** True when this page read every folder the store held. */
  complete: boolean;
}
const PAGE_REGISTRIES = 10_000;
const PAGE_MS = 30_000;
type PageEntry =
  | { kind: "registration"; registration: FixtureRegistration }
  | { kind: "malformed"; reason: string }
  | { kind: "vanished" };
function pageEntry(registry: string): PageEntry {
  try {
    if (!lstatSync(registry).isDirectory())
      return { kind: "malformed", reason: "not a registration folder" };
    const budget = { deadline: currentMs() + 5000, count: 0 };
    const scopes = registryScopes(registry, budget);
    return scopes
      ? { kind: "registration", registration: { registry, scopes } }
      : {
          kind: "malformed",
          reason: "registration holds an unreadable or unexpected entry",
        };
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      lstatSync(registry, { throwIfNoEntry: false }) === undefined
    )
      return { kind: "vanished" };
    log.warn("Cannot read a fixture registration", {
      registry,
      ...failureFields(error),
    });
    return {
      kind: "malformed",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
/** One registry's scopes, refused on any unexpected entry as the strict inventory refuses it. */
export function fixtureRegistryScopes(
  registry: string,
): Outcome<FixtureScope[]> {
  const entry = pageEntry(registry);
  if (entry.kind === "registration") return ok(entry.registration.scopes);
  return failed(
    "fixture-inventory",
    entry.kind === "vanished"
      ? "fixture registration disappeared"
      : `malformed registration: ${entry.reason}`,
  );
}
/**
 * Read the next bounded page of the store. The index resumes by folder name
 * without enumerating earlier pages; report mode leaves its cursor untouched.
 */
export function nextFixtureRegistryPage(
  store = testFixtureRegistryRoot(),
  options: { limit?: number | undefined; advance?: boolean | undefined } = {},
): Outcome<FixtureRegistryPage> {
  const listed = withFixtureNameIndex(store, (index) =>
    index.page("collection_cursor", options.limit ?? PAGE_REGISTRIES),
  );
  if (!listed.ok) return listed;
  const { names, complete, after } = listed.value;
  const page: FixtureRegistryPage = {
    registrations: [],
    malformed: [],
    complete,
  };
  const deadline = currentMs() + PAGE_MS;
  let last: string | undefined;
  for (const name of names) {
    if (currentMs() > deadline) {
      page.complete = false;
      break;
    }
    last = name;
    const registry = join(store, name);
    const entry = pageEntry(registry);
    if (entry.kind === "registration")
      page.registrations.push(entry.registration);
    else if (entry.kind === "malformed")
      page.malformed.push({ registry, reason: entry.reason });
  }
  if (options.advance === false || last === undefined) return ok(page);
  return withFixtureNameIndex(store, (index: FixtureNameIndex) => {
    index.advanceCollection(after, page.complete ? null : last);
    return page;
  });
}
/** True only when the root is certainly absent; an unreadable path counts as present. */
export function fixtureRootGone(root: string): boolean {
  try {
    return lstatSync(root, { throwIfNoEntry: false }) === undefined;
  } catch (error) {
    log.debug("Cannot inspect a registered fixture root", {
      root,
      ...failureFields(error),
    });
    return false;
  }
}
/** Every registered root and the registrations holding it, read once for a proof batch. */
export interface FixtureEnclosureIndex {
  roots: Map<string, Set<string>>;
  /** The roots each registration holds, so retiring one touches only those. */
  held: Map<string, Set<string>>;
  /** False when a folder could not be read as a registration, so some root is unknown. */
  complete: boolean;
}
/**
 * Read the roots every registration holds without the strict inventory's
 * count ceiling and all-or-nothing rejection, so a store larger than one
 * strict read can still show which roots enclose which. A folder that is not
 * a readable registration, or a read past its time bound, leaves the index
 * incomplete rather than guessing.
 */
function fixtureEnclosureIndex(
  store = testFixtureRegistryRoot(),
  deadline = performance.now() + PAGE_MS,
): FixtureEnclosureIndex {
  const index: FixtureEnclosureIndex = {
    roots: new Map(),
    held: new Map(),
    complete: true,
  };
  try {
    const complete = visitFixtureRegistryNames(store, (name) => {
      if (performance.now() > deadline) return false;
      const registry = join(store, name);
      const entry = pageEntry(registry);
      if (entry.kind === "malformed") index.complete = false;
      if (entry.kind !== "registration") return true;
      for (const scope of entry.registration.scopes) {
        const root = resolve(scope.root);
        const holders = index.roots.get(root) ?? new Set<string>();
        holders.add(registry);
        index.roots.set(root, holders);
        const own = index.held.get(registry) ?? new Set<string>();
        own.add(root);
        index.held.set(registry, own);
      }
      return true;
    });
    index.complete &&= complete;
  } catch (error) {
    log.warn("Cannot inspect fixture registration enclosure", {
      store,
      ...failureFields(error),
    });
    index.complete = false;
  }
  return index;
}
/** What the store looked like when an index was read: entry count and newest registration-folder change. */
interface StoreWitness {
  entries: number;
  newestNs: bigint;
}
const RACY_NS = 2_000_000_000n;
/** Null when the store cannot be summarized inside its time bound. Scope files land by atomic rename, so adding one moves its folder's change time. */
function storeWitness(store: string): StoreWitness | null {
  try {
    const deadline = currentMs() + PAGE_MS;
    let newestNs = 0n;
    let entries = 0;
    const complete = visitFixtureRegistryNames(store, (name) => {
      if (currentMs() > deadline) return false;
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
 * An enclosure index reused across batches only while the store is provably
 * unchanged: the same entry count and no folder changed since the read, with
 * a guard against a change landing in the clock's last tick before it.
 */
export function cachedFixtureEnclosure(
  store: string,
  previous?: {
    index: FixtureEnclosureIndex;
    witness: StoreWitness | null;
    at: bigint;
  },
): { index: FixtureEnclosureIndex; witness: StoreWitness | null; at: bigint } {
  const witness = storeWitness(store);
  if (
    previous &&
    witness &&
    previous.witness &&
    witness.entries === previous.witness.entries &&
    witness.newestNs <= previous.witness.newestNs &&
    previous.at - previous.witness.newestNs > RACY_NS
  )
    return previous;
  const at = BigInt(currentMs()) * 1_000_000n;
  return { index: fixtureEnclosureIndex(store), witness, at };
}
/**
 * Account for registrations the caller itself just removed, so the next
 * batch's witness still matches without reading the index again. Removing a
 * folder moves no other folder's change time, and the cached newest time only
 * ever bounds from above, so an external addition still shows as a newer one.
 */
export function withoutRetired(
  cached: ReturnType<typeof cachedFixtureEnclosure>,
  retired: string[],
): ReturnType<typeof cachedFixtureEnclosure> {
  const gone = new Set(retired);
  for (const registry of gone) {
    for (const root of cached.index.held.get(registry) ?? []) {
      const holders = cached.index.roots.get(root);
      holders?.delete(registry);
      if (holders?.size === 0) cached.index.roots.delete(root);
    }
    cached.index.held.delete(registry);
  }
  return {
    ...cached,
    witness: cached.witness && {
      ...cached.witness,
      entries: cached.witness.entries - gone.size,
    },
  };
}
/**
 * Whether a scope that still counts this registration's unknown launches
 * encloses the root: a legacy scratch owner, or another registration's root,
 * the root itself included. Null when the registered roots cannot be read.
 */
function enclosedByCountingScope(
  roots: string[],
  registry: string,
  index: FixtureEnclosureIndex,
): boolean | null {
  const others = (directory: string): boolean =>
    [...(index.roots.get(resolve(directory)) ?? [])].some(
      (holder) => holder !== registry,
    );
  for (const root of roots) {
    for (let directory = root; ; directory = dirname(directory)) {
      if (
        others(directory) ||
        lstatSync(join(directory, SCRATCH_OWNER_FILE), {
          throwIfNoEntry: false,
        })
      )
        return true;
      if (dirname(directory) === directory) break;
    }
  }
  return index.complete ? false : null;
}
function retirementVeto(
  registry: string,
  scopes: FixtureScope[],
  nodes: NodeRecord[],
  enclosure: () => FixtureEnclosureIndex,
): FixtureProof | null {
  if (!scopes.every((scope) => fixtureRootGone(scope.root)))
    return { state: "unverified", reason: "a registered root exists again" };
  if (nodes.some((node) => node.state === "pending"))
    return {
      state: "unverified",
      reason: "fixture launch has no child acknowledgement",
    };
  if (nodes.some((node) => node.state === "opaque")) {
    const enclosed = enclosedByCountingScope(
      scopes.map((scope) => scope.root),
      registry,
      enclosure(),
    );
    if (enclosed === null)
      return {
        state: "unverified",
        reason:
          "the registered roots enclosing this registration are unreadable",
      };
    if (enclosed)
      return {
        state: "unverified",
        reason:
          "an enclosing scratch scope or registered root still exists, and this registration's opaque launches still count for it",
      };
  }
  return null;
}
/**
 * An opaque child that inherited membership registers its scopes under its own
 * identity, which no node records. Such a writer, still running, can write the
 * registration again after every root is gone.
 */
type IdentityCheck = (identity: ProcessIdentity) => ReturnType<typeof judge>;

function unrecordedWriters(
  scopes: FixtureScope[],
  nodes: NodeRecord[],
  check: IdentityCheck,
): FixtureProof | null {
  const recorded = new Set(nodes.map((node) => node.identity));
  for (const scope of scopes) {
    if (recorded.has(encodeIdentity(scope.registeredBy))) continue;
    if (!scope.registeredBy.start)
      return {
        state: "unverified",
        reason: "a scope's registering process identity is unreadable",
      };
    const alive = check(scope.registeredBy);
    if (!alive.ok) return { state: "unverified", reason: alive.failure.reason };
    if (alive.value.state === "alive")
      return {
        state: "live",
        reason: "a process that registered a scope without a node still runs",
      };
  }
  return null;
}
function registeredProcesses(
  nodes: NodeRecord[],
  check: IdentityCheck,
): FixtureProof {
  for (const node of nodes) {
    if (node.state !== "registered") continue;
    const identity =
      typeof node.identity === "string" ? decodeIdentity(node.identity) : null;
    if (!identity?.start)
      return {
        state: "unverified",
        reason: "fixture process identity is unreadable",
      };
    const alive = check(identity);
    if (!alive.ok) return { state: "unverified", reason: alive.failure.reason };
    if (alive.value.state === "alive")
      return {
        state: "live",
        reason: "a registered fixture process still runs",
      };
  }
  return {
    state: "dead",
    reason:
      "every registered root is gone and every registered fixture process has exited",
  };
}
/**
 * Whether a registration whose roots are all gone may be retired. Nothing
 * is left to remove, so only its writers matter: a registered process that
 * still runs could write to it again, and so could a process that registered
 * a scope under no node. An opaque launch that has registered nothing is not
 * visible as a writer, but still counts against a scratch scope that
 * encloses its root.
 */
export function fixtureRetirementProof(
  registry: string,
  rows: ProcessRow[] | null | IdentityCheck,
  enclosure?: () => FixtureEnclosureIndex,
): FixtureProof {
  const check: IdentityCheck =
    typeof rows === "function" ? rows : (identity) => judge(identity, rows);
  const enclosureIndex =
    enclosure ??
    ((): FixtureEnclosureIndex => fixtureEnclosureIndex(dirname(registry)));
  const read = attempt(
    "fixture-retirement",
    "Cannot read a fixture registration",
    () => {
      const budget = { deadline: currentMs() + 5000, count: 0 };
      const scopes = registryScopes(registry, budget);
      const nodes = scopes && registryNodes(registry);
      if (!scopes || !nodes)
        return {
          state: "unverified",
          reason: "fixture membership is unreadable or incomplete",
        } satisfies FixtureProof;
      return (
        retirementVeto(registry, scopes, [...nodes.values()], enclosureIndex) ??
        unrecordedWriters(scopes, [...nodes.values()], check) ??
        registeredProcesses([...nodes.values()], check)
      );
    },
  );
  if (read.ok) return read.value;
  try {
    if (!lstatSync(registry, { throwIfNoEntry: false }))
      return {
        state: "unverified",
        reason: "fixture registration disappeared",
      };
  } catch {
    // An unreadable registration is reported with the read's own cause below.
  }
  if (read.failure.cause !== undefined)
    log.warn("Cannot read a fixture registration for retirement", {
      registry,
      ...failureFields(read.failure.cause),
    });
  return { state: "unverified", reason: read.failure.reason };
}
function deleteFixtureRegistration(
  registry: string,
  reportFailure = false,
): Outcome<void> {
  const result = attempt(
    "fixture-retirement",
    "Cannot retire fixture registration",
    () => removeFixtureRegistration(registry),
  );
  if (!result.ok && reportFailure)
    log.warn(result.failure.reason, {
      registry,
      ...failureFields(result.failure.cause),
    });
  return result;
}
/** Caller holds scratch's exclusive lock and has just proved each registration retirable. */
export function retireFixtureRegistrations(
  store: string,
  registries: string[],
): Outcome<{ registry: string; result: Outcome<void> }[]> {
  return withFixtureNameIndex(store, (index) => {
    const results = registries.map((registry) => {
      const result = deleteFixtureRegistration(registry);
      if (result.ok) index.remove(basename(registry));
      return { registry, result };
    });
    if (results.some(({ result }) => result.ok))
      recordFixtureNameChange(index, store);
    return results;
  });
}
function linkedParents(
  nodes: Map<string, NodeRecord>,
  deadline: number,
): boolean {
  if ([...nodes.values()].filter((node) => node.parent === null).length !== 1)
    return false;
  for (const node of nodes.values()) {
    const seen = new Set<NodeRecord>();
    let ancestor = node;
    while (ancestor.parent !== null) {
      if (seen.has(ancestor) || currentMs() > deadline) return false;
      seen.add(ancestor);
      const parent = nodes.get(ancestor.parent);
      if (!parent) return false;
      ancestor = parent;
    }
  }
  return true;
}
type ParsedEntry =
  | { kind: "skip" }
  | { kind: "node"; id: string; node: NodeRecord };
function validClaim(registry: string, entry: Dirent): boolean {
  const id = entry.name.slice(0, -6);
  if (!UUID.test(id) || !entry.isFile()) return false;
  const node = nodeRecord(join(registry, `${id}.json`));
  const identity = readRecord(join(registry, entry.name));
  if (identity === null) return false;
  if (!node || !decodeIdentity(identity)) return false;
  return node.state !== "registered" || node.identity === identity;
}
function registryEntry(registry: string, entry: Dirent): ParsedEntry | null {
  const file = join(registry, entry.name);
  if (entry.name.endsWith(".claim"))
    return validClaim(registry, entry) ? { kind: "skip" } : null;
  if (entry.name.endsWith(".tmp"))
    return entry.isFile() ? { kind: "skip" } : null;
  const id = entry.name.slice(0, -5);
  if (!entry.name.endsWith(".json") || !UUID.test(id)) return null;
  const node = nodeRecord(file);
  return node ? { kind: "node", id, node } : null;
}
function registryNodes(
  registry: string,
  deadline = currentMs() + 5000,
): Map<string, NodeRecord> | null {
  const budget = { deadline, count: 0 };
  if (!registryScopes(registry, budget)) return null;
  const directory = join(registry, "nodes");
  if (!lstatSync(directory).isDirectory()) return null;
  const nodes = new Map<string, NodeRecord>();
  const claims = new Set<string>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!within(budget)) return null;
    const parsed = registryEntry(directory, entry);
    if (!parsed) return null;
    if (parsed.kind === "node") nodes.set(parsed.id, parsed.node);
    else if (entry.name.endsWith(".claim")) claims.add(entry.name.slice(0, -6));
  }
  if (
    [...nodes].some(
      ([id, node]) =>
        node.parent !== null && node.state === "registered" && !claims.has(id),
    )
  )
    return null;
  return linkedParents(nodes, budget.deadline) ? nodes : null;
}
/** One validated closed graph, shared by the proof and the registered-child reaper. */
export function readClosedFixtureMembership(
  root: string,
  registry: string,
  deadline?: number,
): Outcome<{ owner: ProcessIdentity; children: ProcessIdentity[] }> {
  const loaded = attempt(
    "fixture-proof",
    "Cannot read fixture registrations",
    () => {
      if (!lstatSync(registry).isDirectory()) return null;
      const scope = scopeRecord(join(registry, scopeName(root)), registry);
      if (!scope || resolve(scope.root) !== resolve(root)) return null;
      return registryNodes(registry, deadline);
    },
  );
  if (!loaded.ok) return loaded;
  if (loaded.value === null)
    return failed(
      "fixture-proof",
      "fixture membership is unreadable or incomplete",
    );
  const nodes = [...loaded.value.values()];
  const opaque = nodes.filter((node) => node.state === "opaque");
  if (opaque.some((node) => node.opaqueReason === "prior-work"))
    return failed(
      "fixture-proof",
      "fixture interception started after the program; earlier child membership is unknown",
    );
  if (opaque.length > 0)
    return failed(
      "fixture-proof",
      "fixture tree contains an opaque native launch or an unverified startup launch; descendant membership is unknown",
    );
  if (nodes.some((node) => node.state === "pending"))
    return failed(
      "fixture-proof",
      "fixture launch has no child acknowledgement",
    );
  let owner: ProcessIdentity | undefined;
  const children: ProcessIdentity[] = [];
  for (const node of nodes) {
    const identity =
      typeof node.identity === "string" ? decodeIdentity(node.identity) : null;
    if (!identity?.start)
      return failed("fixture-proof", "fixture process identity is unreadable");
    if (node.parent === null) owner = identity;
    else children.push(identity);
  }
  return owner
    ? ok({ owner, children })
    : failed("fixture-proof", "fixture owner is missing");
}
/** Caller holds scratch's exclusive lock, preventing new launches between proof and removal. */
export async function proveFixtureScope(
  root: string,
  registry: string,
  deadline?: number,
  snapshot = processTable,
): Promise<FixtureProof> {
  const membership = readClosedFixtureMembership(root, registry, deadline);
  if (!membership.ok) {
    if (membership.failure.cause !== undefined)
      log.warn("Cannot read fixture membership proof", {
        root,
        registry,
        ...failureFields(membership.failure.cause),
      });
    return { state: "unverified", reason: membership.failure.reason };
  }
  const remaining = deadline === undefined ? 5000 : deadline - currentMs();
  const rows = remaining > 0 ? await snapshot(remaining / 1000) : null;
  for (const identity of [
    membership.value.owner,
    ...membership.value.children,
  ]) {
    if (deadline !== undefined && currentMs() >= deadline)
      return {
        state: "unverified",
        reason: "fixture proof exceeded its deadline",
      };
    const alive = judge(identity, rows);
    if (!alive.ok) return { state: "unverified", reason: alive.failure.reason };
    if (alive.value.state === "alive")
      return {
        state: "live",
        reason: "a registered fixture process still runs",
      };
  }
  return {
    state: "dead",
    reason: "every process in the closed fixture membership has exited",
  };
}
