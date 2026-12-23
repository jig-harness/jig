/** GC keeps repository authority separate from machine policy and overrides. */
import { isAbsolute, resolve } from "node:path";
import {
  type ConfigLayer,
  isMapping,
  userConfigPath,
} from "../../../../plugin/shared/config-layers.ts";
import { layeredConfig } from "../../../../plugin/shared/consumer.ts";
import {
  type Configured,
  type Declaration,
  keys,
  empty,
  kindList,
  list,
  mapping,
  parseDeclaration,
  refused,
  REPOSITORY_KINDS,
} from "../shared/gc-declaration.ts";
import { DEFAULT_REGENERABLE_PATHS } from "../shared/gc-regenerable-paths.ts";
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";
import { DEFAULT_ARCHIVE_MAX_BYTES } from "./legacy-archive.ts";
import type { KindName } from "./types.ts";

export type { Declaration };

export interface RepositoryEntry {
  path: string;
  remote: string;
  remote_url: string;
  base_branch: string;
  bounds: Declaration;
}
export interface MachineConfig {
  repositories: RepositoryEntry[];
  disabled: KindName[];
  idle_days: Partial<Record<KindName, number>>;
  receipts_days: number;
  receipts: boolean;
  hour: number;
  collect_day: number;
  min_free_bytes: number;
  /** The most the one-time archive of one worktree's ignored content may hold; 0 archives nothing. */
  archive_max_bytes: number;
  /** The machine's trusted installation roots; a verifier must resolve beneath one. */
  verifier_roots: string[];
  /**
   * The days a kept worktree must be idle before its rebuildable content is
   * pruned, 7 to 365; 0 turns pruning off. Absent, the `worktrees` idle
   * guard applies.
   */
  prune_idle_days?: number;
  /**
   * Orca's command, for a run no Orca terminal started (the scheduler's),
   * and the hours a run tab must be idle before the `orca-terminals` kind
   * closes it.
   */
  orca?: { command: string; terminal_idle_hours: number };
}
function integer(
  value: unknown,
  field: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): Configured<number> {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    return refused(`${field} must be an integer from ${min} to ${max}`);
  return ok(value);
}
function repositoryEntry(item: unknown): Configured<RepositoryEntry> {
  const entry = mapping(item, "gc.repositories entry");
  if (!entry.ok) return entry;
  const known = keys(
    entry.value,
    ["path", "remote", "remote_url", "base_branch", "bounds"],
    "gc.repositories entry",
  );
  if (!known.ok) return known;
  const values = entry.value;
  for (const field of ["path", "remote", "remote_url", "base_branch"])
    if (
      typeof values[field] !== "string" ||
      !(values[field] as string).trim() ||
      (values[field] as string).startsWith("-")
    )
      return refused(
        `gc.repositories.${field} must be a nonempty value without a leading dash`,
      );
  const path = values.path as string;
  if (!isAbsolute(path))
    return refused("gc.repositories.path must be absolute");
  // Older installation records predate regenerable_paths.  A missing bound
  // grants no deletion authority; only a new repository declaration receives
  // the repository default.
  const legacyBounds = isMapping(values.bounds)
    ? {
        ...values.bounds,
        regenerable_paths: values.bounds.regenerable_paths ?? [],
      }
    : values.bounds;
  const bounds = parseDeclaration(legacyBounds, path);
  if (!bounds.ok) return bounds;
  return ok({
    path,
    remote: values.remote as string,
    remote_url: values.remote_url as string,
    base_branch: values.base_branch as string,
    bounds: bounds.value,
  });
}
function idleDays(value: unknown): Configured<MachineConfig["idle_days"]> {
  const idle = mapping(value, "gc.idle_days");
  if (!idle.ok) return idle;
  const known = keys(idle.value, [...REPOSITORY_KINDS], "gc.idle_days");
  if (!known.ok) return known;
  const idle_days: MachineConfig["idle_days"] = {};
  for (const [kind, days] of Object.entries(idle.value)) {
    const parsed = integer(days, `gc.idle_days.${kind}`, 7, 365);
    if (!parsed.ok) return parsed;
    idle_days[kind as KindName] = parsed.value;
  }
  return ok(idle_days);
}
/** `gc.repositories`: each entry valid, each path listed once. */
function repositoryEntries(value: unknown): Configured<RepositoryEntry[]> {
  if (!Array.isArray(value)) return refused("gc.repositories must be a list");
  const repositories: RepositoryEntry[] = [];
  for (const item of value) {
    const entry = repositoryEntry(item);
    if (!entry.ok) return entry;
    repositories.push(entry.value);
  }
  if (
    new Set(repositories.map((entry) => entry.path)).size !==
    repositories.length
  )
    return refused("Duplicate gc.repositories.path");
  return ok(repositories);
}
/** The machine's schedule and limits, with their defaults. */
function schedule(
  gc: Record<string, unknown>,
): Configured<
  Pick<
    MachineConfig,
    | "receipts_days"
    | "hour"
    | "collect_day"
    | "min_free_bytes"
    | "archive_max_bytes"
  >
> {
  const receipts_days = integer(gc.receipts_days ?? 30, "gc.receipts_days", 1);
  if (!receipts_days.ok) return receipts_days;
  const hour = integer(gc.hour ?? 4, "gc.hour", 0, 23);
  if (!hour.ok) return hour;
  const collect_day = integer(gc.collect_day ?? 0, "gc.collect_day", 0, 6);
  if (!collect_day.ok) return collect_day;
  const min_free_bytes = integer(
    gc.min_free_bytes ?? 400 * 1024 ** 3,
    "gc.min_free_bytes",
    0,
  );
  if (!min_free_bytes.ok) return min_free_bytes;
  const archive_max_bytes = integer(
    gc.archive_max_bytes ?? DEFAULT_ARCHIVE_MAX_BYTES,
    "gc.archive_max_bytes",
    0,
  );
  if (!archive_max_bytes.ok) return archive_max_bytes;
  return ok({
    receipts_days: receipts_days.value,
    hour: hour.value,
    collect_day: collect_day.value,
    min_free_bytes: min_free_bytes.value,
    archive_max_bytes: archive_max_bytes.value,
  });
}
/** Trusted installation roots: absolute, normalized, and never the filesystem root. */
function verifierRoots(value: unknown): Configured<string[]> {
  const roots = list(value ?? [], "gc.verifier_roots");
  if (!roots.ok) return roots;
  const root = resolve("/", "..");
  if (
    roots.value.some(
      (path) => !isAbsolute(path) || resolve(path) !== path || path === root,
    )
  )
    return refused(
      "gc.verifier_roots must be normalized absolute directories below the filesystem root",
    );
  return roots;
}
/** The machine's schedule, limits and trusted roots, with their defaults. */
function collectionPolicy(
  gc: Record<string, unknown>,
): Configured<
  Pick<
    MachineConfig,
    | "receipts_days"
    | "hour"
    | "collect_day"
    | "min_free_bytes"
    | "archive_max_bytes"
    | "verifier_roots"
    | "prune_idle_days"
  >
> {
  const times = schedule(gc);
  if (!times.ok) return times;
  const roots = verifierRoots(gc.verifier_roots);
  if (!roots.ok) return roots;
  const prune = pruneIdleDays(gc.prune_idle_days);
  if (!prune.ok) return prune;
  return ok({
    ...times.value,
    verifier_roots: roots.value,
    ...(prune.value === undefined ? {} : { prune_idle_days: prune.value }),
  });
}
/** 0 turns pruning off; otherwise, like `idle_days`, the guard can only tighten the default. */
function pruneIdleDays(value: unknown): Configured<number | undefined> {
  if (value === undefined || value === 0) return ok(value);
  const days = integer(value, "gc.prune_idle_days", 7, 365);
  return days.ok
    ? days
    : refused("gc.prune_idle_days must be 0 or an integer from 7 to 365");
}
export function parseMachine(value: unknown): Configured<MachineConfig> {
  const read = value === undefined ? ok(empty()) : mapping(value, "machine gc");
  if (!read.ok) return read;
  const gc = read.value;
  const known = keys(
    gc,
    [
      "repositories",
      "disabled",
      "idle_days",
      "receipts_days",
      "receipts",
      "hour",
      "collect_day",
      "min_free_bytes",
      "archive_max_bytes",
      "verifier_roots",
      "prune_idle_days",
      "orca",
    ],
    "machine gc",
  );
  if (!known.ok) return known;
  const repositories = repositoryEntries(gc.repositories ?? []);
  if (!repositories.ok) return repositories;
  const idle_days = idleDays(gc.idle_days ?? {});
  if (!idle_days.ok) return idle_days;
  if (gc.receipts !== undefined && typeof gc.receipts !== "boolean")
    return refused("gc.receipts must be boolean");
  const orca = gc.orca === undefined ? ok(undefined) : orcaEntry(gc.orca);
  if (!orca.ok) return orca;
  const disabled = kindList(gc.disabled ?? [], true);
  if (!disabled.ok) return disabled;
  const policy = collectionPolicy(gc);
  if (!policy.ok) return policy;
  return ok({
    repositories: repositories.value,
    disabled: disabled.value,
    idle_days: idle_days.value,
    receipts: gc.receipts === true,
    ...policy.value,
    ...(orca.value === undefined ? {} : { orca: orca.value }),
  });
}
/**
 * Orca's command as an absolute path: the scheduler's `PATH` is not the
 * shell's, so a bare name could find another program or none.
 */
function orcaEntry(
  value: unknown,
): Configured<NonNullable<MachineConfig["orca"]>> {
  const orca = mapping(value, "gc.orca");
  if (!orca.ok) return orca;
  const known = keys(orca.value, ["command", "terminal_idle_hours"], "gc.orca");
  if (!known.ok) return known;
  const command = orca.value.command;
  if (typeof command !== "string" || !isAbsolute(command))
    return refused("gc.orca.command must be an absolute path");
  // The default is the shortest guard: machine policy can only lengthen it.
  const hours = integer(
    orca.value.terminal_idle_hours ?? DEFAULT_TERMINAL_IDLE_HOURS,
    "gc.orca.terminal_idle_hours",
    DEFAULT_TERMINAL_IDLE_HOURS,
    8760,
  );
  if (!hours.ok) return hours;
  return ok({ command, terminal_idle_hours: hours.value });
}
/** Hours a run tab stays idle before the `orca-terminals` kind closes it. */
const DEFAULT_TERMINAL_IDLE_HOURS = 24;
/** The configuration gc runs with: the machine's policy and the repository's declaration. */
export interface GcConfiguration {
  machine: MachineConfig;
  declaration: Declaration;
  repositoryValues: Record<string, unknown>;
  machinePath: string;
}
/**
 * Why gc's configuration cannot be used: `configuration` when a gc field is
 * refused (a run exits 2), `unreadable` when a configuration file cannot be
 * read or parsed at all (a run exits 1).
 */
export type ConfigurationCode = "configuration" | "unreadable";
export function gcConfiguration(
  root: string,
  repositoryText?: string | null,
): Outcome<GcConfiguration, ConfigurationCode> {
  let layers: ConfigLayer[];
  try {
    layers = layeredConfig(root, process.env, repositoryText).layers;
  } catch (error) {
    return failed(
      "unreadable",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  const user = layers.find((layer) => layer.name === "user")?.values ?? {};
  const repositoryValues =
    layers.find((layer) => layer.name === "repository")?.values ?? {};
  // Environment and repository fields cannot widen deletion authority or alter
  // the machine's scheduler and retention policy. Report the two sources.
  const machine = parseMachine(user.gc);
  if (!machine.ok) return machine;
  const declaration = parseDeclaration(repositoryValues.gc, root);
  if (!declaration.ok) return declaration;
  return ok({
    machine: machine.value,
    declaration: declaration.value,
    repositoryValues,
    machinePath: userConfigPath(),
  });
}
export function boundDeclaration(
  current: Declaration,
  bounds: Declaration,
): { declaration: Declaration; widened: boolean } {
  const kinds = current.kinds.filter((kind) => bounds.kinds.includes(kind));
  const worktree_roots = current.worktree_roots.filter((path) =>
    bounds.worktree_roots.includes(path),
  );
  const inactiveRoots = current.inactive_worktree_roots ?? [];
  const inactive_worktree_roots = inactiveRoots.filter(
    (path) =>
      worktree_roots.includes(path) &&
      bounds.inactive_worktree_roots?.includes(path),
  );
  const scratch_prefixes = current.scratch_prefixes.filter((path) =>
    bounds.scratch_prefixes.includes(path),
  );
  const currentPaths = current.regenerable_paths ?? DEFAULT_REGENERABLE_PATHS;
  const boundPaths = bounds.regenerable_paths ?? DEFAULT_REGENERABLE_PATHS;
  const regenerable_paths = currentPaths.filter((path) =>
    boundPaths.some((bound) => path === bound || path.startsWith(`${bound}/`)),
  );
  return {
    declaration: {
      kinds,
      worktree_roots,
      scratch_prefixes,
      regenerable_paths,
      ...(inactive_worktree_roots.length === 0
        ? {}
        : { inactive_worktree_roots }),
    },
    widened:
      regenerable_paths.length !== currentPaths.length ||
      kinds.length !== current.kinds.length ||
      worktree_roots.length !== current.worktree_roots.length ||
      inactive_worktree_roots.length !== inactiveRoots.length ||
      scratch_prefixes.length !== current.scratch_prefixes.length,
  };
}
