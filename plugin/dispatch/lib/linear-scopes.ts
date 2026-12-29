/**
 * The Linear scopes the tick reads, kept for the Linear change probe
 * (`change-probe-linear.ts`), which runs between ticks and opens no
 * repository's configuration of its own.
 *
 * A scope is one tracker reading the tick shares (adapter, instance,
 * credential and team: `tick-trackers.ts`). Each applying tick writes, for
 * every repository it opened, the scope that repository reads and what the
 * probe needs to ask about it: the team, the one-way identity of the
 * credential (never the credential), the served people, the issues the
 * reading names, and the repository's `issue_tracker` section, from which
 * the probe opens the tracker with the credential its own environment
 * holds. A tick that opens some of the repositories replaces their entries
 * and keeps the others'. A credential the tracker cannot identify across
 * processes (the `linear` command-line client's) is never written: its
 * scope stays in the tick's memory, and its changes wait for the sweep.
 *
 * Each repository's entry is a file of its own under `linear/scopes/` in
 * the probe's directory, named by a digest of its path, written whole
 * beside itself and renamed over it, so ticks that open different
 * repositories never overwrite each other's; an entry older than
 * `ENTRY_TTL_MS` is not probed, since the tick that wrote it has stopped.
 */
import { createHash } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { probeRoot } from "./change-probe.ts";
import { readProbeFile, writeProbeFile } from "./probe-file.ts";
import { releaseHolder, takeHolder } from "../../shared/wake.ts";

/** How long an entry is probed after the tick that wrote it: past it, that tick has stopped. */
export const ENTRY_TTL_MS = 24 * 3_600_000;

/** One repository's scope, as the tick that opened it wrote it. */
export interface ScopeEntry {
  /** The scope's identity: adapter, instance, team and credential, hashed. */
  scope: string;
  team: string;
  instance: string;
  /** The credential's one-way identity, which the probe's own must match. */
  credential: string;
  /** The people the scope serves. */
  identities: string[];
  /** The issues the reading names. */
  keys: string[];
  /** The repository's forge repository, for its tracker configuration's defaults. */
  slug: string;
  /** The repository's `issue_tracker` section as its default branch holds it. */
  issueTracker: unknown;
  /** When the tick wrote it, epoch milliseconds. */
  at: number;
}

/** The register: each repository's entry, by its checkout's path. */
export interface LinearScopes {
  v: 1;
  repositories: Record<string, ScopeEntry>;
}

/** The probe's Linear directory, where its register, state and job live. */
export function linearProbeRoot(root?: string): string {
  return join(root ?? probeRoot(), "linear");
}

const registerDir = (dir: string) => join(dir, "scopes");
const registerLock = (dir: string) => join(dir, "scopes-lock");

/** A scope's identity from its parts; the credential is already one-way. */
export function scopeId(parts: {
  instance: string;
  team: string;
  credential: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        adapter: "linear",
        instance: parts.instance,
        team: parts.team,
        credential: parts.credential,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : null;
}

/** One entry, or `null` for one that does not read. */
function entryOf(value: unknown): ScopeEntry | null {
  if (!isRecord(value)) return null;
  const identities = strings(value.identities);
  const keys = strings(value.keys);
  const { scope, team, instance, credential, slug, at } = value;
  const named = [scope, team, instance, credential, slug];
  if (
    !named.every((v) => typeof v === "string") ||
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    identities === null ||
    keys === null
  )
    return null;
  return {
    scope: scope as string,
    team: team as string,
    instance: instance as string,
    credential: credential as string,
    identities,
    keys,
    slug: slug as string,
    issueTracker: value.issueTracker,
    at,
  };
}

/** One repository's entry file: the repository's path, and its entry. */
interface EntryFile {
  v: 1;
  path: string;
  entry: ScopeEntry;
}

/**
 * The entry file's name for the repository at `path`, a digest of the path:
 * the name a dropped entry still carries, so a file that does not read can
 * be attributed to the checkout it was written for.
 */
export function entryName(path: string): string {
  return `${createHash("sha256").update(path).digest("hex").slice(0, 16)}.json`;
}

/** The entry file of the repository at `path`, by a digest of the path. */
function entryPath(dir: string, path: string): string {
  return join(registerDir(dir), entryName(path));
}

/**
 * The register under `dir`, each repository's entry from its own file;
 * empty when there is none. A directory that does not read is a failure;
 * a file that does not read is left out and named in `dropped`.
 */
export function readLinearScopes(
  dir: string = linearProbeRoot(),
): Outcome<LinearScopes & { dropped: string[] }, "unreadable"> {
  let names: string[];
  try {
    names = readdirSync(registerDir(dir)).filter((n) => n.endsWith(".json"));
  } catch (error) {
    if (errnoCode(error) === "ENOENT")
      return ok({ v: 1, repositories: {}, dropped: [] });
    return failed("unreadable", `${registerDir(dir)} does not read`, error);
  }
  const repositories: Record<string, ScopeEntry> = {};
  const dropped: string[] = [];
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    const read = readProbeFile(join(registerDir(dir), name));
    const value = read.ok ? read.value : null;
    const entry =
      isRecord(value) && value.v === 1 && typeof value.path === "string"
        ? entryOf(value.entry)
        : null;
    if (entry === null || !isRecord(value)) dropped.push(name);
    else repositories[value.path as string] = entry;
  }
  return ok({ v: 1, repositories, dropped });
}

/**
 * Replace the entries of the repositories at `opened` with `entries`: a
 * repository opened with no Linear scope loses its entry, and the others'
 * stay as they are. Each repository's entry is a file of its own, so two
 * ticks that open different repositories never overwrite each other's.
 */
export function writeLinearScopes(
  opened: readonly string[],
  entries: Readonly<Record<string, ScopeEntry>>,
  dir: string = linearProbeRoot(),
): Outcome<void, "unwritten"> {
  if (!takeHolder(registerLock(dir)))
    return failed("unwritten", "the Linear scopes register is busy");
  try {
    return writeLinearScopesUnlocked(opened, entries, dir);
  } finally {
    releaseHolder(registerLock(dir));
  }
}

function writeLinearScopesUnlocked(
  opened: readonly string[],
  entries: Readonly<Record<string, ScopeEntry>>,
  dir: string,
): Outcome<void, "unwritten"> {
  const unwritten: string[] = [];
  for (const path of new Set([...opened, ...Object.keys(entries)])) {
    const file = entryPath(dir, path);
    const entry = entries[path];
    if (entry !== undefined) {
      const written = writeProbeFile(file, {
        v: 1,
        path,
        entry,
      } satisfies EntryFile);
      if (!written.ok) unwritten.push(written.failure.reason);
      continue;
    }
    try {
      rmSync(file, { force: true });
    } catch (error) {
      unwritten.push(
        `${file} was not removed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return unwritten.length === 0
    ? ok(undefined)
    : failed("unwritten", unwritten.join("; "));
}

/** Remove entries no current dispatcher can use, under the register's writer lock. */
export function retireLinearScopes(
  dispatched: readonly string[],
  now: number,
  dir: string = linearProbeRoot(),
): Outcome<string[], "unreadable"> {
  if (!takeHolder(registerLock(dir)))
    return failed("unreadable", "the Linear scopes register is busy");
  try {
    const read = readLinearScopes(dir);
    if (!read.ok) return read;
    const active = new Set(dispatched);
    const retired: string[] = [];
    for (const [path, entry] of Object.entries(read.value.repositories)) {
      if (active.has(path) && now - entry.at <= ENTRY_TTL_MS) continue;
      try {
        rmSync(entryPath(dir, path), { force: true });
        retired.push(path);
      } catch (error) {
        return failed(
          "unreadable",
          `${entryPath(dir, path)} was not removed: ${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }
    }
    return ok(retired.sort((left, right) => left.localeCompare(right)));
  } finally {
    releaseHolder(registerLock(dir));
  }
}

/** One scope as the probe asks about it: every live entry's people, issues and repositories together. */
export interface ProbeScope {
  scope: string;
  team: string;
  instance: string;
  credential: string;
  identities: string[];
  keys: string[];
  /** Each repository of the scope that the machine file dispatches. */
  paths: string[];
  /** The entry the probe opens the tracker from. */
  first: ScopeEntry & { path: string };
}

/**
 * The register's scopes for the repositories in `dispatched`, each entry
 * younger than `ENTRY_TTL_MS` at `now`, in a stable order.
 */
export function probeScopes(
  register: LinearScopes,
  dispatched: readonly string[],
  now: number,
): ProbeScope[] {
  const scopes = new Map<string, ProbeScope>();
  for (const path of [...dispatched].sort((left, right) =>
    left.localeCompare(right),
  )) {
    const entry = register.repositories[path];
    if (entry === undefined || now - entry.at > ENTRY_TTL_MS) continue;
    const held = scopes.get(entry.scope);
    if (held === undefined) {
      scopes.set(entry.scope, {
        scope: entry.scope,
        team: entry.team,
        instance: entry.instance,
        credential: entry.credential,
        identities: [...entry.identities],
        keys: [...entry.keys],
        paths: [path],
        first: { ...entry, path },
      });
      continue;
    }
    held.paths.push(path);
    held.identities = [...new Set([...held.identities, ...entry.identities])];
    held.keys = [...new Set([...held.keys, ...entry.keys])];
  }
  return [...scopes.values()].map((s) => ({
    ...s,
    identities: [...s.identities].sort((left, right) =>
      left.localeCompare(right),
    ),
    keys: [...s.keys].sort((left, right) => left.localeCompare(right)),
  }));
}
