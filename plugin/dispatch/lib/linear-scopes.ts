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
 * The file is `linear/scopes.json` under the probe's directory, written
 * whole beside itself and renamed over it; an entry older than
 * `ENTRY_TTL_MS` is not probed, since the tick that wrote it has stopped.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { probeRoot } from "./change-probe.ts";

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

const registerPath = (dir: string) => join(dir, "scopes.json");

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
  if (
    typeof scope !== "string" ||
    typeof team !== "string" ||
    typeof instance !== "string" ||
    typeof credential !== "string" ||
    typeof slug !== "string" ||
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    identities === null ||
    keys === null
  )
    return null;
  return {
    scope,
    team,
    instance,
    credential,
    identities,
    keys,
    slug,
    issueTracker: value.issueTracker,
    at,
  };
}

/** The register under `dir`; empty when there is none. One that does not read is a failure. */
export function readLinearScopes(
  dir: string = linearProbeRoot(),
): Outcome<LinearScopes, "unreadable"> {
  let text: string;
  try {
    text = readFileSync(registerPath(dir), "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return ok({ v: 1, repositories: {} });
    return failed("unreadable", `${registerPath(dir)} does not read`, error);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return failed("unreadable", `${registerPath(dir)} is not JSON`);
  }
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.repositories))
    return failed("unreadable", `${registerPath(dir)} is not a scope register`);
  const repositories: Record<string, ScopeEntry> = {};
  for (const [path, raw] of Object.entries(value.repositories)) {
    const entry = entryOf(raw);
    if (entry !== null) repositories[path] = entry;
  }
  return ok({ v: 1, repositories });
}

/**
 * Replace the entries of the repositories at `opened` with `entries` (a
 * repository opened with no Linear scope loses its entry) and keep the
 * others'. A register that does not read is started over.
 */
export function writeLinearScopes(
  opened: readonly string[],
  entries: Readonly<Record<string, ScopeEntry>>,
  dir: string = linearProbeRoot(),
): Outcome<void, "unwritten"> {
  const kept = readLinearScopes(dir);
  const repositories = kept.ok ? { ...kept.value.repositories } : {};
  for (const path of opened) delete repositories[path];
  Object.assign(repositories, entries);
  const register: LinearScopes = { v: 1, repositories };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = `${registerPath(dir)}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(register)}\n`, { mode: 0o600 });
    renameSync(temporary, registerPath(dir));
    return ok(undefined);
  } catch (error) {
    return failed("unwritten", `${registerPath(dir)} was not written`, error);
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
  for (const path of [...dispatched].sort()) {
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
    identities: [...s.identities].sort(),
    keys: [...s.keys].sort(),
  }));
}
